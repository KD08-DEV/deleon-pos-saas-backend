"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { summarizeHours, workedHours, weekStartYMD, breakMinutes } = require("../services/timeClock");

const at = (s) => new Date(s);
// Turno en Nueva York (UTC-5 en enero): 9:00–17:30 local = 14:00–22:30 UTC.
const shift = (day, inH, outH, extra = {}) => ({
    userId: "u1", employeeName: "Ann", roleName: "Camarero",
    clockInAt: at(`2027-01-${day}T${String(inH + 5).padStart(2, "0")}:00:00Z`),
    clockOutAt: at(`2027-01-${day}T${String(outH + 5).padStart(2, "0")}:30:00Z`),
    breaks: [], ...extra,
});

test("horas trabajadas descuentan descansos", () => {
    const e = shift("04", 9, 17, { breaks: [{ startAt: at("2027-01-04T17:00:00Z"), endAt: at("2027-01-04T17:30:00Z") }] });
    assert.equal(breakMinutes(e), 30);
    assert.equal(workedHours(e), 8);
    assert.equal(workedHours({ ...e, manualBreakMinutes: 60 }), 7);
});

test("horas extra: lo que pase de 40 por semana, pagado a 1.5x", () => {
    // Lunes 4 a sábado 9 de enero de 2027: 6 turnos de 8.5 h = 51 h → 11 extra.
    const entries = ["04", "05", "06", "07", "08", "09"].map((d) => shift(d, 9, 17));
    const [ann] = summarizeHours(entries, { timezone: "America/New_York", rates: { u1: 20 } });
    assert.equal(ann.totalHours, 51);
    assert.equal(ann.regularHours, 40);
    assert.equal(ann.overtimeHours, 11);
    assert.equal(ann.estimatedPay, 40 * 20 + 11 * 30);
    assert.equal(ann.days, 6);
});

test("semanas separadas no acumulan extra; sin tarifa no hay pago estimado", () => {
    const entries = [...["04", "05", "06", "07"], ...["11", "12", "13", "14"]].map((d) => shift(d, 9, 17));
    const [ann] = summarizeHours(entries, { timezone: "America/New_York" });
    assert.equal(ann.totalHours, 68);
    assert.equal(ann.overtimeHours, 0);
    assert.equal(ann.estimatedPay, null);
    assert.equal(ann.weeks.length, 2);
    assert.equal(weekStartYMD("2027-01-10"), "2027-01-04");
});

test("extra diaria opcional (California): sin contar doble con la semanal", () => {
    // 5 turnos de 10.5 h (52.5 h): 2.5 h diarias × 5 = 12.5 extra diaria; semanal sobre 40 h restantes = 0.
    const entries = ["04", "05", "06", "07", "08"].map((d) => shift(d, 7, 17));
    const [ann] = summarizeHours(entries, { timezone: "America/New_York", dailyOvertimeHours: 8 });
    assert.equal(ann.totalHours, 52.5);
    assert.equal(ann.overtimeHours, 12.5);
    assert.equal(ann.regularHours, 40);
});

test("turno abierto cuenta hasta ahora y se marca", () => {
    const open = { userId: "u2", employeeName: "Bob", clockInAt: at("2027-01-04T14:00:00Z"), clockOutAt: null, breaks: [] };
    const [bob] = summarizeHours([open], { timezone: "America/New_York", now: at("2027-01-04T16:00:00Z") });
    assert.equal(bob.openEntries, 1);
    assert.equal(bob.totalHours, 2);
});
