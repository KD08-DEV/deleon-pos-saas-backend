"use strict";

// Clientes duplicados: encontrarlos y unificarlos sin perder historial.
// Son duplicados los clientes activos de la misma sucursal con el mismo nombre
// (sin importar mayúsculas ni acentos) cuyo teléfono e identificación fiscal no
// se contradicen: iguales, o vacíos en alguno de los dos. Dos "Juan Pérez" con
// RNC distintos son personas distintas y nunca se agrupan.
const mongoose = require("mongoose");
const httpError = require("http-errors");
const Customer = require("../../models/customerModel");
const Order = require("../../models/orderModel");
const AccountReceivable = require("../../models/accountReceivableModel");
const { normalizeName } = require("./customerService");

const phoneOf = (c) => Customer.normalizePhone(c?.phone) || "";
const taxOf = (c) => {
    const t = Customer.normalizeTaxIdentity(c?.taxIdentity);
    return t?.valueNormalized ? `${t.countryCode}:${t.valueNormalized}` : "";
};
const compatible = (a, b) => {
    const pa = phoneOf(a), pb = phoneOf(b), ta = taxOf(a), tb = taxOf(b);
    return (!pa || !pb || pa === pb) && (!ta || !tb || ta === tb);
};

/** Agrupa por nombre normalizado y separa a las personas que se contradicen. */
function groupDuplicates(customers) {
    const byName = new Map();
    for (const c of customers) {
        const key = normalizeName(c.name);
        if (!key) continue;
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(c);
    }
    const groups = [];
    for (const list of byName.values()) {
        if (list.length < 2) continue;
        const clusters = [];
        for (const c of list) {
            const target = clusters.find((cluster) => cluster.every((m) => compatible(m, c)));
            if (target) target.push(c);
            else clusters.push([c]);
        }
        for (const cluster of clusters) if (cluster.length > 1) groups.push(cluster);
    }
    return groups;
}

// Se sugiere conservar el que más historial tiene; luego el que tiene más datos; luego el más antiguo.
function suggestKeeper(members) {
    const score = (m) => [
        (m.orders || 0) + (m.receivables || 0) * 10,
        (phoneOf(m) ? 1 : 0) + (taxOf(m) ? 1 : 0) + (m.address ? 1 : 0),
        -new Date(m.createdAt || 0).getTime(),
    ];
    return [...members].sort((a, b) => {
        const sa = score(a), sb = score(b);
        for (let i = 0; i < sa.length; i += 1) if (sa[i] !== sb[i]) return sb[i] - sa[i];
        return 0;
    })[0];
}

async function countBy(Model, scope, ids) {
    const rows = await Model.aggregate([
        { $match: { tenantId: scope.tenantId, clientId: scope.clientId, customerId: { $in: ids } } },
        { $group: { _id: "$customerId", n: { $sum: 1 } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** Lista los grupos de duplicados con cuántas órdenes y cuentas por cobrar tiene cada uno. */
async function findDuplicates({ tenantId, clientId }, deps = {}) {
    const Customers = deps.Customer || Customer;
    const scope = { tenantId, clientId };
    const customers = await Customers.find({ ...scope, isActive: { $ne: false } }).lean();
    const groups = groupDuplicates(customers);
    if (!groups.length) return [];
    const ids = groups.flat().map((c) => c._id);
    const [orders, receivables] = await Promise.all([
        countBy(deps.Order || Order, scope, ids),
        countBy(deps.AccountReceivable || AccountReceivable, scope, ids),
    ]);
    return groups.map((members) => {
        const rows = members.map((c) => ({
            _id: String(c._id), name: c.name, phone: c.phone || "", address: c.address || "",
            taxValue: c.taxIdentity?.value || "", createdAt: c.createdAt,
            orders: orders.get(String(c._id)) || 0, receivables: receivables.get(String(c._id)) || 0,
        }));
        return { name: members[0].name, members: rows, suggestedKeepId: suggestKeeper(rows)._id };
    }).sort((a, b) => b.members.length - a.members.length || String(a.name).localeCompare(String(b.name), "es"));
}

/**
 * Unifica: pasa órdenes y cuentas por cobrar al cliente que se conserva, completa
 * sus datos vacíos con los de los repetidos y desactiva los repetidos.
 */
async function mergeCustomers({ tenantId, clientId, keepId, mergeIds }, deps = {}) {
    const ids = [...new Set((mergeIds || []).map(String))].filter((id) => id !== String(keepId));
    if (!mongoose.isValidObjectId(keepId) || !ids.length || ids.some((id) => !mongoose.isValidObjectId(id))) {
        throw httpError(400, "INVALID_MERGE_REQUEST");
    }
    if (ids.length > 200) throw httpError(400, "TOO_MANY_CUSTOMERS");
    const Customers = deps.Customer || Customer;
    const Orders = deps.Order || Order;
    const Receivables = deps.AccountReceivable || AccountReceivable;
    const scope = { tenantId, clientId };
    const session = await (deps.startSession || (() => mongoose.startSession()))();
    let result;
    try {
        await session.withTransaction(async () => {
            const keeper = await Customers.findOne({ ...scope, _id: keepId, isActive: { $ne: false } }).session(session);
            if (!keeper) throw httpError(404, "CUSTOMER_NOT_FOUND");
            const others = await Customers.find({ ...scope, _id: { $in: ids }, isActive: { $ne: false } }).session(session);
            if (others.length !== ids.length) throw httpError(404, "CUSTOMER_NOT_FOUND");
            // Solo se unifican duplicados reales (mismo nombre, sin datos que se contradigan).
            const all = [keeper, ...others];
            if (all.some((c) => normalizeName(c.name) !== normalizeName(keeper.name))
                || all.some((a) => all.some((b) => !compatible(a, b)))) {
                throw httpError(409, "NOT_DUPLICATES");
            }
            const objectIds = others.map((c) => c._id);
            const [ordersMoved, receivablesMoved] = await Promise.all([
                Orders.updateMany({ ...scope, customerId: { $in: objectIds } }, { $set: { customerId: keeper._id } }, { session }),
                Receivables.updateMany({ ...scope, customerId: { $in: objectIds } }, { $set: { customerId: keeper._id } }, { session }),
            ]);
            // Datos que le faltan al que se conserva.
            const donor = (field) => others.find((c) => String(c[field] || "").trim());
            const phoneDonor = !phoneOf(keeper) && others.find((c) => phoneOf(c));
            const addressDonor = !String(keeper.address || "").trim() && donor("address");
            const taxDonor = !taxOf(keeper) && others.find((c) => taxOf(c));
            // Los repetidos se desactivan; su teléfono se libera (es único por sucursal).
            for (const c of others) {
                c.isActive = false;
                c.mergedInto = keeper._id;
                c.mergedAt = new Date();
                c.mergedPhone = c.phone || "";
                c.phone = "";
                await c.save({ session });
            }
            if (phoneDonor) keeper.phone = phoneDonor.mergedPhone;
            if (addressDonor) keeper.address = addressDonor.address;
            if (taxDonor) keeper.taxIdentity = taxDonor.taxIdentity?.toObject?.() || taxDonor.taxIdentity;
            await keeper.save({ session });
            result = {
                keepId: String(keeper._id),
                merged: objectIds.map(String),
                ordersMoved: ordersMoved.modifiedCount || 0,
                receivablesMoved: receivablesMoved.modifiedCount || 0,
            };
        });
        return result;
    } finally {
        await session.endSession();
    }
}

module.exports = { groupDuplicates, suggestKeeper, findDuplicates, mergeCustomers, compatible };
