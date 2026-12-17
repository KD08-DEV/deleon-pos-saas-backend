"use strict";
// Reloj de asistencia: entrada/salida, descansos, correcciones auditadas y reporte
// de horas con horas extra para nómina.
const router = require("express").Router();
const mongoose = require("mongoose");
const verifyToken = require("../middlewares/tokenVerification");
const { tenantMiddleware } = require("../middlewares/tenantMiddleware");
const requireRole = require("../middlewares/requireRole");
const TimeEntry = require("../models/timeEntryModel");
const Membership = require("../models/membershipModel");
const { getBranchTimezone } = require("../services/branchSettings");
const { getUtcRangeForYMDRange, getTodayYMDInTimeZone } = require("../utils/timezone");
const { summarizeHours, workedHours } = require("../services/timeClock");

router.use(verifyToken, tenantMiddleware);

const MAX_SHIFT_MS = 24 * 3600000;
const MAX_RANGE_DAYS = 62;
const fail = (res, status, code) => res.status(status).json({ success: false, code });
const me = (req) => req.user?._id;
const scope = (req) => ({ tenantId: req.tenantId, clientId: req.clientId || "default" });
const userName = (req) => String(req.user?.name || req.user?.email || "").trim();
const actorRole = (req) => req.scope?.membership?.role || req.user?.role || "";

function present(entry, now = new Date()) {
    const e = entry?.toObject ? entry.toObject() : entry;
    if (!e) return null;
    const onBreak = (e.breaks || []).some((b) => !b.endAt);
    return { ...e, onBreak, workedHours: Math.round(workedHours(e, now) * 100) / 100 };
}

async function resolveRange(req) {
    const { tenantId, clientId } = scope(req);
    const timezone = await getBranchTimezone({ tenantId, clientId });
    const today = getTodayYMDInTimeZone(timezone);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || "")) ? req.query.from : today;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || "")) ? req.query.to : today;
    if (from > to) return { error: "INVALID_RANGE" };
    const days = (Date.parse(to) - Date.parse(from)) / 86400000;
    if (days > MAX_RANGE_DAYS) return { error: "RANGE_TOO_LONG" };
    const range = getUtcRangeForYMDRange(from, to, timezone);
    return { ...range, timezone, from, to };
}

function parseDate(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

function validateTimes(clockInAt, clockOutAt, now = new Date()) {
    if (!clockInAt) return "INVALID_CLOCK_IN";
    if (clockInAt.getTime() > now.getTime() + 60000) return "CLOCK_IN_IN_FUTURE";
    if (clockOutAt) {
        if (clockOutAt <= clockInAt) return "CLOCK_OUT_BEFORE_IN";
        if (clockOutAt.getTime() > now.getTime() + 60000) return "CLOCK_OUT_IN_FUTURE";
        if (clockOutAt - clockInAt > MAX_SHIFT_MS) return "SHIFT_TOO_LONG";
    }
    return null;
}

// ---------- Empleado: su propio reloj ----------

router.get("/me", async (req, res, next) => {
    try {
        const open = await TimeEntry.findOne({ tenantId: req.tenantId, userId: me(req), open: true }).lean();
        const { tenantId, clientId } = scope(req);
        const timezone = await getBranchTimezone({ tenantId, clientId });
        const today = getTodayYMDInTimeZone(timezone);
        const r = getUtcRangeForYMDRange(today, today, timezone);
        const todays = await TimeEntry.find({ tenantId, userId: me(req), clockInAt: { $gte: r.start, $lte: r.end } }).lean();
        const todayHours = todays.reduce((s, e) => s + workedHours(e), 0);
        return res.json({ success: true, data: { open: present(open), todayHours: Math.round(todayHours * 100) / 100, otherBranch: Boolean(open && open.clientId !== clientId) } });
    } catch (e) { next(e); }
});

// La base no crea índices sola (autoIndex: false): crearlos una vez, como e-CF.
let indexesReady = null;
function ensureIndexes() {
    if (typeof TimeEntry.createIndexes !== "function") return Promise.resolve();
    indexesReady ||= TimeEntry.createIndexes().catch((error) => { indexesReady = null; throw error; });
    return indexesReady;
}

router.post("/clock-in", async (req, res, next) => {
    try {
        const { tenantId, clientId } = scope(req);
        await ensureIndexes();
        // Además del índice único, comprobar antes para dar un mensaje claro.
        if (await TimeEntry.exists({ tenantId, userId: me(req), open: true })) return fail(res, 409, "ALREADY_CLOCKED_IN");
        const entry = await TimeEntry.create({
            tenantId, clientId, userId: me(req), employeeName: userName(req), roleName: actorRole(req),
            clockInAt: new Date(), source: "clock", open: true,
        });
        return res.status(201).json({ success: true, data: present(entry) });
    } catch (e) {
        if (e?.code === 11000) return fail(res, 409, "ALREADY_CLOCKED_IN");
        next(e);
    }
});

router.post("/clock-out", async (req, res, next) => {
    try {
        const entry = await TimeEntry.findOne({ tenantId: req.tenantId, userId: me(req), open: true });
        if (!entry) return fail(res, 409, "NOT_CLOCKED_IN");
        const now = new Date();
        for (const b of entry.breaks) if (!b.endAt) b.endAt = now;
        entry.clockOutAt = now;
        entry.open = false;
        await entry.save();
        return res.json({ success: true, data: present(entry, now) });
    } catch (e) { next(e); }
});

async function toggleBreak(req, res, next) {
    try {
        const entry = await TimeEntry.findOne({ tenantId: req.tenantId, userId: me(req), open: true });
        if (!entry) return fail(res, 409, "NOT_CLOCKED_IN");
        const openBreak = entry.breaks.find((b) => !b.endAt);
        if (req.breakAction === "start") {
            if (openBreak) return fail(res, 409, "ALREADY_ON_BREAK");
            entry.breaks.push({ startAt: new Date() });
        } else {
            if (!openBreak) return fail(res, 409, "NOT_ON_BREAK");
            openBreak.endAt = new Date();
        }
        await entry.save();
        return res.json({ success: true, data: present(entry) });
    } catch (e) { next(e); }
}
router.post("/break/start", (req, res, next) => { req.breakAction = "start"; return toggleBreak(req, res, next); });
router.post("/break/end", (req, res, next) => { req.breakAction = "end"; return toggleBreak(req, res, next); });

// ---------- Administración ----------

const admin = requireRole("Owner", "Admin");

router.get("/employees", admin, async (req, res, next) => {
    try {
        const rows = await Membership.find({ tenantId: req.tenantId, status: "active" })
            .select("user role hourlyRate clientIds").populate("user", "name email").lean();
        const data = rows.filter((m) => m.user).map((m) => ({
            userId: String(m.user._id), name: m.user.name || m.user.email || "", role: m.role,
            hourlyRate: m.hourlyRate ?? null, clientIds: m.clientIds || [],
        })).sort((a, b) => a.name.localeCompare(b.name));
        return res.json({ success: true, data });
    } catch (e) { next(e); }
});

router.patch("/rates/:userId", admin, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.userId)) return fail(res, 400, "INVALID_USER");
        const raw = req.body?.hourlyRate;
        const rate = raw === null || raw === "" ? null : Number(raw);
        if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 10000)) return fail(res, 400, "INVALID_RATE");
        const m = await Membership.findOneAndUpdate({ tenantId: req.tenantId, user: req.params.userId }, { $set: { hourlyRate: rate } }, { new: true });
        if (!m) return fail(res, 404, "EMPLOYEE_NOT_FOUND");
        return res.json({ success: true, data: { userId: req.params.userId, hourlyRate: m.hourlyRate } });
    } catch (e) { next(e); }
});

router.get("/entries", admin, async (req, res, next) => {
    try {
        const range = await resolveRange(req);
        if (range.error) return fail(res, 400, range.error);
        const filter = { ...scope(req), clockInAt: { $gte: range.start, $lte: range.end } };
        if (req.query.userId && mongoose.isValidObjectId(req.query.userId)) filter.userId = req.query.userId;
        const now = new Date();
        const rows = await TimeEntry.find(filter).sort({ clockInAt: -1 }).limit(2000).lean();
        return res.json({ success: true, data: rows.map((r) => present(r, now)), range: { from: range.from, to: range.to, timezone: range.timezone } });
    } catch (e) { next(e); }
});

router.get("/summary", admin, async (req, res, next) => {
    try {
        const range = await resolveRange(req);
        if (range.error) return fail(res, 400, range.error);
        const rows = await TimeEntry.find({ ...scope(req), clockInAt: { $gte: range.start, $lte: range.end } }).lean();
        const members = await Membership.find({ tenantId: req.tenantId }).select("user hourlyRate").lean();
        const rates = Object.fromEntries(members.map((m) => [String(m.user), m.hourlyRate ?? null]));
        const daily = Number(req.query.dailyOvertimeHours);
        const data = summarizeHours(rows, {
            timezone: range.timezone,
            dailyOvertimeHours: Number.isFinite(daily) && daily > 0 ? daily : null,
            rates,
        });
        return res.json({ success: true, data, range: { from: range.from, to: range.to, timezone: range.timezone } });
    } catch (e) { next(e); }
});

// Registro manual (olvidó marcar) por un administrador.
router.post("/entries", admin, async (req, res, next) => {
    try {
        const { userId, reason } = req.body || {};
        if (!mongoose.isValidObjectId(userId)) return fail(res, 400, "INVALID_USER");
        if (String(reason || "").trim().length < 5) return fail(res, 400, "REASON_REQUIRED");
        const clockInAt = parseDate(req.body.clockInAt);
        const clockOutAt = parseDate(req.body.clockOutAt);
        const invalid = validateTimes(clockInAt, clockOutAt);
        if (invalid) return fail(res, 400, invalid);
        if (!clockOutAt) return fail(res, 400, "CLOCK_OUT_REQUIRED");
        const member = await Membership.findOne({ tenantId: req.tenantId, user: userId }).populate("user", "name email").lean();
        if (!member) return fail(res, 404, "EMPLOYEE_NOT_FOUND");
        const breakMin = Math.max(0, Math.min(600, Number(req.body.breakMinutes) || 0));
        const entry = await TimeEntry.create({
            ...scope(req), userId, employeeName: member.user?.name || member.user?.email || "", roleName: member.role,
            clockInAt, clockOutAt, open: false, manualBreakMinutes: breakMin, source: "manual",
            note: String(req.body.note || "").slice(0, 300),
            edits: [{ by: me(req), byName: userName(req), reason: String(reason).trim().slice(0, 300) }],
        });
        return res.status(201).json({ success: true, data: present(entry) });
    } catch (e) { next(e); }
});

// Corrección auditada de una entrada (horas, descanso o cerrar una olvidada).
router.patch("/entries/:id", admin, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, "INVALID_ENTRY");
        const reason = String(req.body?.reason || "").trim();
        if (reason.length < 5) return fail(res, 400, "REASON_REQUIRED");
        const entry = await TimeEntry.findOne({ _id: req.params.id, ...scope(req) });
        if (!entry) return fail(res, 404, "ENTRY_NOT_FOUND");
        const before = { clockInAt: entry.clockInAt, clockOutAt: entry.clockOutAt, breakMinutes: entry.manualBreakMinutes };
        const clockInAt = req.body.clockInAt !== undefined ? parseDate(req.body.clockInAt) : entry.clockInAt;
        const clockOutAt = req.body.clockOutAt !== undefined ? parseDate(req.body.clockOutAt) : entry.clockOutAt;
        const invalid = validateTimes(clockInAt, clockOutAt);
        if (invalid) return fail(res, 400, invalid);
        entry.clockInAt = clockInAt;
        if (clockOutAt) {
            for (const b of entry.breaks) if (!b.endAt) b.endAt = clockOutAt;
            entry.clockOutAt = clockOutAt;
            entry.open = false;
        }
        if (req.body.breakMinutes !== undefined) {
            entry.manualBreakMinutes = Math.max(0, Math.min(600, Number(req.body.breakMinutes) || 0));
        }
        entry.edits.push({ by: me(req), byName: userName(req), reason: reason.slice(0, 300), before });
        await entry.save();
        return res.json({ success: true, data: present(entry) });
    } catch (e) { next(e); }
});

module.exports = router;
