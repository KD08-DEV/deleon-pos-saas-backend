"use strict";
// ======================================================
// REPORTE DE PROPINAS POR EMPLEADO
// ======================================================
// GET /api/order/report/tips?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=waiter|cashier
//
// - Propina voluntaria: bills.tipAmount (o bills.tip en órdenes viejas)
// - Cargos / propina legal: bills.serviceChargeTotal
// - "waiter"  = quien creó la orden (order.user)
// - "cashier" = quien cobró (order.paidBy)
// ======================================================
const createHttpError = require("http-errors");
const { getBranchTimezone } = require("../services/branchSettings");
const Order = require("../models/orderModel");
const Tenant = require("../models/tenantModel");
const {
    getUtcRangeForYMDRange,
    getTodayYMDInTimeZone,
    getTenantTimezone,
} = require("../utils/timezone");

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function isManager(req) {
    const role = String(req.scope?.membership?.role || req.user?.role || "").trim().toLowerCase();
    return ["admin", "owner", "superadmin"].includes(role);
}

exports.getTipsReport = async (req, res, next) => {
    try {
        const tenantId = req.tenantId || req.user?.tenantId;
        if (!tenantId) return next(createHttpError(401, "TENANT_NOT_FOUND"));
        if (!isManager(req)) return next(createHttpError(403, "ONLY_ADMIN_CAN_VIEW_TIPS_REPORT"));

        const tenant = await Tenant.findOne({ tenantId }).select("localization.timezone").lean();
        const timezone = await getBranchTimezone({ tenantId, clientId: req.clientId, tenant });
        const today = getTodayYMDInTimeZone(timezone);
        const { from, to } = req.query || {};
        const range = getUtcRangeForYMDRange(from || to || today, to || from || today, timezone);
        if (!range) return next(createHttpError(400, "INVALID_DATE_RANGE"));

        const groupBy = String(req.query?.groupBy || "waiter") === "cashier" ? "cashier" : "waiter";
        const groupField = groupBy === "cashier" ? "$paidBy" : "$user";

        const rawClientId = String(req.clientId || "default").trim() || "default";
        const clientScope = rawClientId === "default"
            ? [{ clientId: "default" }, { clientId: { $exists: false } }, { clientId: null }, { clientId: "" }]
            : [{ clientId: rawClientId }];

        const rows = await Order.aggregate([
            {
                $match: {
                    tenantId,
                    $or: clientScope,
                    isDraft: { $ne: true },
                    orderStatus: { $ne: "Cancelado" },
                    paymentStatus: "Pagado",
                    paidAt: { $gte: range.start, $lte: range.end },
                },
            },
            {
                $project: {
                    employee: groupField,
                    tip: { $ifNull: ["$bills.tipAmount", { $ifNull: ["$bills.tip", 0] }] },
                    serviceCharges: { $ifNull: ["$bills.serviceChargeTotal", 0] },
                    total: { $ifNull: ["$bills.totalWithTax", { $ifNull: ["$bills.total", 0] }] },
                },
            },
            {
                $group: {
                    _id: "$employee",
                    orders: { $sum: 1 },
                    ordersWithTip: { $sum: { $cond: [{ $gt: ["$tip", 0] }, 1, 0] } },
                    tips: { $sum: "$tip" },
                    serviceCharges: { $sum: "$serviceCharges" },
                    sales: { $sum: "$total" },
                },
            },
            { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "u" } },
            { $sort: { tips: -1 } },
        ]);

        const employees = rows.map((r) => ({
            userId: r._id || null,
            name: r.u?.[0]?.name || r.u?.[0]?.email || null,
            orders: r.orders,
            ordersWithTip: r.ordersWithTip,
            tips: round2(r.tips),
            serviceCharges: round2(r.serviceCharges),
            sales: round2(r.sales),
            tipPercentOfSales: r.sales > 0 ? round2((r.tips / r.sales) * 100) : 0,
        }));

        const totals = employees.reduce((acc, e) => ({
            orders: acc.orders + e.orders,
            tips: round2(acc.tips + e.tips),
            serviceCharges: round2(acc.serviceCharges + e.serviceCharges),
            sales: round2(acc.sales + e.sales),
        }), { orders: 0, tips: 0, serviceCharges: 0, sales: 0 });

        return res.json({
            success: true,
            groupBy,
            from: from || to || today,
            to: to || from || today,
            employees,
            totals,
        });
    } catch (e) {
        next(e);
    }
};

// Reparto de propinas (tip pooling): fondo = propinas voluntarias cobradas en el
// período (opcionalmente también los cargos por servicio), repartido por horas
// trabajadas (reloj de asistencia) × peso del rol. Solo cálculo; no mueve dinero.
exports.getTipPool = async (req, res, next) => {
    try {
        const tenantId = req.tenantId || req.user?.tenantId;
        if (!tenantId) return next(createHttpError(401, "TENANT_NOT_FOUND"));
        if (!isManager(req)) return next(createHttpError(403, "ONLY_ADMIN_CAN_VIEW_TIPS_REPORT"));
        const TimeEntry = require("../models/timeEntryModel");
        const Membership = require("../models/membershipModel");
        const { workedHours } = require("../services/timeClock");
        const { distributeTipPool, sanitizeWeights } = require("../services/tipPool");

        const tenant = await Tenant.findOne({ tenantId }).select("localization.timezone").lean();
        const timezone = await getBranchTimezone({ tenantId, clientId: req.clientId, tenant });
        const today = getTodayYMDInTimeZone(timezone);
        const { from, to } = req.query || {};
        const range = getUtcRangeForYMDRange(from || to || today, to || from || today, timezone);
        if (!range) return next(createHttpError(400, "INVALID_DATE_RANGE"));
        const includeServiceCharges = String(req.query?.includeServiceCharges || "") === "1";
        const weights = sanitizeWeights(req.query?.weights);

        const rawClientId = String(req.clientId || "default").trim() || "default";
        const clientScope = rawClientId === "default"
            ? [{ clientId: "default" }, { clientId: { $exists: false } }, { clientId: null }, { clientId: "" }]
            : [{ clientId: rawClientId }];

        const [poolRow] = await Order.aggregate([
            { $match: { tenantId, $or: clientScope, isDraft: { $ne: true }, orderStatus: { $ne: "Cancelado" }, paymentStatus: "Pagado", paidAt: { $gte: range.start, $lte: range.end } } },
            { $group: { _id: null, tips: { $sum: { $ifNull: ["$bills.tipAmount", { $ifNull: ["$bills.tip", 0] }] } }, serviceCharges: { $sum: { $ifNull: ["$bills.serviceChargeTotal", 0] } } } },
        ]);
        const tips = round2(poolRow?.tips || 0);
        const serviceCharges = round2(poolRow?.serviceCharges || 0);
        const pool = round2(tips + (includeServiceCharges ? serviceCharges : 0));

        const entries = await TimeEntry.find({ tenantId, clientId: rawClientId, clockInAt: { $gte: range.start, $lte: range.end } }).lean();
        const hoursByUser = new Map();
        for (const e of entries) {
            const key = String(e.userId);
            const prev = hoursByUser.get(key) || { hours: 0, name: e.employeeName, role: e.roleName };
            prev.hours += workedHours(e);
            hoursByUser.set(key, prev);
        }
        const members = await Membership.find({ tenantId, user: { $in: [...hoursByUser.keys()] } })
            .select("user role").populate("user", "name email").lean();
        const memberById = new Map(members.map((m) => [String(m.user?._id || m.user), m]));
        const workers = [...hoursByUser.entries()].map(([userId, h]) => {
            const m = memberById.get(userId);
            return { userId, name: m?.user?.name || m?.user?.email || h.name || "", role: m?.role || h.role || "", hours: h.hours };
        });

        const result = distributeTipPool({ pool, workers, weights });
        return res.json({
            success: true,
            from: from || to || today,
            to: to || from || today,
            timezone,
            pool, tips, serviceCharges, includeServiceCharges, weights,
            ...result,
        });
    } catch (e) {
        next(e);
    }
};
