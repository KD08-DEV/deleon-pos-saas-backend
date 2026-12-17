"use strict";
// Reparto de propinas entre empleados (tip pooling): cada uno recibe en proporción
// a sus horas trabajadas × el peso de su rol. Dueños y administradores no participan
// (en EE. UU. la ley federal prohíbe que gerentes y dueños tomen del fondo de propinas).
const EXCLUDED_ROLES = new Set(["Owner", "Admin"]);
const DEFAULT_WEIGHTS = { Camarero: 1, Cajera: 0.5, Cocina: 0.5 };

const toCents = (n) => Math.round((Number(n) || 0) * 100);

function sanitizeWeights(input) {
    const out = { ...DEFAULT_WEIGHTS };
    let parsed = input;
    if (typeof input === "string") {
        try { parsed = JSON.parse(input); } catch { parsed = {}; }
    }
    for (const [role, w] of Object.entries(parsed || {})) {
        if (EXCLUDED_ROLES.has(role) || !(role in DEFAULT_WEIGHTS)) continue;
        const n = Number(w);
        if (Number.isFinite(n) && n >= 0 && n <= 10) out[role] = n;
    }
    return out;
}

/**
 * @param pool total a repartir
 * @param workers [{userId, name, role, hours}]
 * @returns {{rows, distributed, undistributed}} montos al centavo que suman exactamente el fondo
 */
function distributeTipPool({ pool, workers = [], weights = DEFAULT_WEIGHTS }) {
    const poolCents = Math.max(0, toCents(pool));
    const rows = workers.map((w) => {
        const excluded = EXCLUDED_ROLES.has(w.role);
        const weight = excluded ? 0 : Number(weights[w.role] ?? 0);
        const hours = Math.max(0, Number(w.hours) || 0);
        return { userId: w.userId, name: w.name || "", role: w.role || "", hours: Math.round(hours * 100) / 100, weight, points: hours * weight, excluded, share: 0, percent: 0 };
    });
    const totalPoints = rows.reduce((s, r) => s + r.points, 0);
    if (!poolCents || totalPoints <= 0) {
        return { rows, distributed: 0, undistributed: poolCents / 100 };
    }
    // Método del mayor residuo: los centavos sobrantes van a quienes tienen mayor fracción.
    const raw = rows.map((r) => (poolCents * r.points) / totalPoints);
    const cents = raw.map(Math.floor);
    let left = poolCents - cents.reduce((s, c) => s + c, 0);
    const order = raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]);
    for (let k = 0; left > 0 && k < order.length; k += 1, left -= 1) cents[order[k][1]] += 1;
    rows.forEach((r, i) => {
        r.share = cents[i] / 100;
        r.percent = Math.round((r.points / totalPoints) * 10000) / 100;
        r.points = Math.round(r.points * 100) / 100;
    });
    rows.sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));
    return { rows, distributed: poolCents / 100, undistributed: 0 };
}

module.exports = { distributeTipPool, sanitizeWeights, DEFAULT_WEIGHTS, EXCLUDED_ROLES };
