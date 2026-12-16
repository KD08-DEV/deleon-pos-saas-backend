"use strict";
// ======================================================
// LOTES Y FECHAS DE VENCIMIENTO
// ======================================================
const InventoryLot = require("../../models/inventoryLotModel");

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXPIRY_ALERT_DAYS = 2;

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

function parseDateInput(value) {
    if (value === undefined || value === null || value === "") return null;
    // "YYYY-MM-DD" => fin del día local del servidor no es fiable; usamos mediodía UTC
    const raw = String(value).trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T12:00:00.000Z`) : new Date(raw);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

function resolveExpiresAt({ expiresAt, shelfLifeDays, receivedAt }) {
    const explicit = parseDateInput(expiresAt);
    if (explicit === undefined) {
        const err = new Error("INVALID_EXPIRES_AT");
        err.status = 400; err.statusCode = 400;
        throw err;
    }
    if (explicit) return explicit;
    const days = num(shelfLifeDays, 0);
    if (days > 0) return new Date(new Date(receivedAt || Date.now()).getTime() + days * DAY_MS);
    return null;
}

// Crea el lote de una entrada. Siempre se registra (aunque no venza)
// para tener el historial de entradas por producto.
async function createLotForPurchase({ tenantId, clientId, dish, movement, qty, unitCost, expiresAt, lotCode, note, userId, session = null }) {
    const receivedAt = movement?.createdAt || new Date();
    const finalExpiresAt = resolveExpiresAt({ expiresAt, shelfLifeDays: dish?.shelfLifeDays, receivedAt });
    const [lot] = await InventoryLot.create(
        [{
            tenantId,
            clientId,
            itemId: dish._id,
            movementId: movement?._id || null,
            qtyIn: num(qty, 0),
            unitCost: unitCost != null && Number.isFinite(Number(unitCost)) ? Number(unitCost) : null,
            receivedAt,
            expiresAt: finalExpiresAt,
            lotCode: String(lotCode || "").trim().slice(0, 60),
            note: String(note || "").trim().slice(0, 300),
            createdBy: userId || null,
        }],
        { session }
    );
    return lot;
}

// FIFO: el stock actual pertenece a las entradas más recientes.
// Recorremos de la más nueva a la más vieja asignando stock.
function allocateRemaining(lots = [], stockCurrent = 0) {
    let remainingStock = Math.max(num(stockCurrent, 0), 0);
    const sorted = [...lots].sort((a, b) => new Date(b.receivedAt) - new Date(a.receivedAt));
    const out = new Map();
    for (const lot of sorted) {
        if (lot.discardedAt) { out.set(String(lot._id), 0); continue; }
        const take = Math.min(num(lot.qtyIn, 0), remainingStock);
        out.set(String(lot._id), Number(take.toFixed(4)));
        remainingStock -= take;
    }
    return out;
}

// Días de calendario entre hoy (en la zona del negocio) y el día de vencimiento.
// La fecha se guarda a mediodía UTC, así que su YMD en UTC es el día elegido.
function calendarDaysLeft(expiresAt, todayYMD) {
    if (!expiresAt) return null;
    const expiryYMD = new Date(expiresAt).toISOString().slice(0, 10);
    const today = todayYMD || new Date().toISOString().slice(0, 10);
    return Math.round((Date.parse(`${expiryYMD}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
}

function expiryStatus(expiresAt, alertDays, todayYMD) {
    const daysLeft = calendarDaysLeft(expiresAt, todayYMD);
    if (daysLeft === null) return "no_expiry";
    if (daysLeft < 0) return "expired";
    if (daysLeft <= alertDays) return "expiring";
    return "ok";
}

function decorateLots(lots, dish, todayYMD = null) {
    const alertDays = num(dish?.expiryAlertDays, DEFAULT_EXPIRY_ALERT_DAYS);
    const remaining = allocateRemaining(lots, dish?.stockCurrent);
    return lots.map((lot) => {
        const qtyRemaining = remaining.get(String(lot._id)) ?? 0;
        const status = qtyRemaining > 0 ? expiryStatus(lot.expiresAt, alertDays, todayYMD) : (lot.discardedAt ? "discarded" : "consumed");
        const daysLeft = calendarDaysLeft(lot.expiresAt, todayYMD);
        return { ...lot, qtyRemaining, status, daysLeft, alertDays };
    });
}

module.exports = {
    DEFAULT_EXPIRY_ALERT_DAYS,
    parseDateInput,
    resolveExpiresAt,
    createLotForPurchase,
    allocateRemaining,
    expiryStatus,
    calendarDaysLeft,
    decorateLots,
};
