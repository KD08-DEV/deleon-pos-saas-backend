"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { distributeTipPool, sanitizeWeights } = require("../services/tipPool");

test("reparto por horas × peso del rol, al centavo exacto", () => {
    const workers = [
        { userId: "a", name: "Ann", role: "Camarero", hours: 30 },
        { userId: "b", name: "Bob", role: "Camarero", hours: 10 },
        { userId: "c", name: "Cid", role: "Cocina", hours: 40 },
    ];
    const { rows, distributed } = distributeTipPool({ pool: 1000, workers, weights: sanitizeWeights({ Cocina: 0.5 }) });
    // Puntos: Ann 30, Bob 10, Cid 20 → total 60.
    const by = Object.fromEntries(rows.map((r) => [r.userId, r.share]));
    assert.deepEqual(by, { a: 500, b: 166.67, c: 333.33 });
    assert.equal(distributed, 1000);
    assert.equal(Math.round(rows.reduce((s, r) => s + r.share, 0) * 100), 100000);
});

test("dueños y administradores no participan aunque tengan horas", () => {
    const { rows } = distributeTipPool({ pool: 90, workers: [
        { userId: "o", name: "Owner", role: "Owner", hours: 50 },
        { userId: "w", name: "Wes", role: "Camarero", hours: 5 },
    ] });
    assert.equal(rows.find((r) => r.userId === "o").share, 0);
    assert.equal(rows.find((r) => r.userId === "o").excluded, true);
    assert.equal(rows.find((r) => r.userId === "w").share, 90);
    assert.deepEqual(sanitizeWeights('{"Owner":5,"Admin":1,"Camarero":2,"Hacker":9,"Cajera":-1}'), { Camarero: 2, Cajera: 0.5, Cocina: 0.5 });
});

test("sin horas registradas el fondo queda sin repartir", () => {
    const r = distributeTipPool({ pool: 50, workers: [{ userId: "w", role: "Camarero", hours: 0 }] });
    assert.equal(r.undistributed, 50);
    assert.equal(r.distributed, 0);
});
