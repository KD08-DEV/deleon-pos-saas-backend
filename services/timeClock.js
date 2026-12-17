"use strict";
// Cálculo de horas trabajadas y horas extra para el reloj de asistencia.
// Horas extra: lo que pase de 40 horas en una semana laboral (regla federal de
// EE. UU., FLSA), pagado a 1.5x. Opcionalmente, horas extra diarias (ej. 8 h en
// California). La semana empieza el lunes por defecto.
const { getYMDInTimeZone } = require("../utils/timezone");

const MS_HOUR = 3600000;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Minutos de descanso de una entrada (registrados + manuales). */
function breakMinutes(entry, now = new Date()) {
    const registered = (entry?.breaks || []).reduce((sum, b) => {
        const start = new Date(b.startAt).getTime();
        const end = b.endAt ? new Date(b.endAt).getTime() : now.getTime();
        return sum + Math.max(0, end - start) / 60000;
    }, 0);
    return registered + Math.max(0, Number(entry?.manualBreakMinutes) || 0);
}

/** Horas trabajadas de una entrada (sin descansos). Abierta = hasta ahora. */
function workedHours(entry, now = new Date()) {
    const start = new Date(entry.clockInAt).getTime();
    const end = entry.clockOutAt ? new Date(entry.clockOutAt).getTime() : now.getTime();
    const gross = Math.max(0, end - start) / MS_HOUR;
    return Math.max(0, gross - breakMinutes(entry, now) / 60);
}

/** Lunes (o el día indicado) de la semana de una fecha YYYY-MM-DD. */
function weekStartYMD(ymd, weekStartsOn = 1) {
    const [y, m, d] = ymd.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    const diff = (date.getUTCDay() - weekStartsOn + 7) % 7;
    date.setUTCDate(date.getUTCDate() - diff);
    return date.toISOString().slice(0, 10);
}

/**
 * Resumen por empleado: horas regulares, extra, descansos, días y pago estimado.
 * Cada entrada cuenta en el día (zona horaria del negocio) en que empezó.
 */
function summarizeHours(entries, { timezone = "America/New_York", weekStartsOn = 1, dailyOvertimeHours = null, rates = {}, now = new Date() } = {}) {
    const byUser = new Map();
    const sorted = [...entries].sort((a, b) => new Date(a.clockInAt) - new Date(b.clockInAt));
    for (const e of sorted) {
        const key = String(e.userId);
        if (!byUser.has(key)) {
            byUser.set(key, { userId: key, employeeName: e.employeeName || "", roleName: e.roleName || "", entries: 0, open: 0, days: new Set(), weeks: new Map(), breakMinutes: 0 });
        }
        const u = byUser.get(key);
        const hours = workedHours(e, now);
        const ymd = getYMDInTimeZone(new Date(e.clockInAt), timezone);
        const week = weekStartYMD(ymd, weekStartsOn);
        u.entries += 1;
        if (!e.clockOutAt) u.open += 1;
        u.days.add(ymd);
        u.breakMinutes += breakMinutes(e, now);
        if (!u.weeks.has(week)) u.weeks.set(week, { total: 0, dailyOvertime: 0, days: new Map() });
        const w = u.weeks.get(week);
        w.total += hours;
        w.days.set(ymd, (w.days.get(ymd) || 0) + hours);
    }

    return [...byUser.values()].map((u) => {
        let regular = 0;
        let overtime = 0;
        const weeks = [];
        for (const [week, w] of [...u.weeks.entries()].sort()) {
            // Extra diaria (si se configuró): lo que pase del límite cada día.
            let daily = 0;
            if (Number(dailyOvertimeHours) > 0) {
                for (const h of w.days.values()) daily += Math.max(0, h - Number(dailyOvertimeHours));
            }
            // Extra semanal sobre las horas que no fueron ya extra diaria (sin contar doble).
            const weekly = Math.max(0, (w.total - daily) - 40);
            const ot = daily + weekly;
            regular += w.total - ot;
            overtime += ot;
            weeks.push({ weekStart: week, hours: round2(w.total), overtime: round2(ot) });
        }
        const rate = rates[u.userId];
        const hasRate = rate !== null && rate !== undefined && Number.isFinite(Number(rate));
        return {
            userId: u.userId,
            employeeName: u.employeeName,
            roleName: u.roleName,
            entries: u.entries,
            openEntries: u.open,
            days: u.days.size,
            breakMinutes: Math.round(u.breakMinutes),
            regularHours: round2(regular),
            overtimeHours: round2(overtime),
            totalHours: round2(regular + overtime),
            hourlyRate: hasRate ? Number(rate) : null,
            estimatedPay: hasRate ? round2(regular * Number(rate) + overtime * Number(rate) * 1.5) : null,
            weeks,
        };
    }).sort((a, b) => a.employeeName.localeCompare(b.employeeName));
}

module.exports = { workedHours, breakMinutes, weekStartYMD, summarizeHours };
