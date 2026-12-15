"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { groupDuplicates, suggestKeeper, mergeCustomers, findDuplicates } = require("../services/customers/customerDuplicates");

const id = () => new mongoose.Types.ObjectId();
const c = (name, extra = {}) => ({ _id: id(), name, phone: "", address: "", taxIdentity: null, isActive: true, createdAt: new Date(), ...extra });

test("agrupa por nombre sin acentos ni mayúsculas y separa personas distintas", () => {
    const list = [
        c("Juan Pérez"), c("juan perez", { phone: "809-555-1111" }), c("JUAN PEREZ "),
        c("Juan Perez", { taxIdentity: { countryCode: "DO", type: "RNC", value: "101-00000-1" } }),
        c("Juan Perez", { taxIdentity: { countryCode: "DO", type: "RNC", value: "131-99999-9" } }),
        c("María"), c("Pedro", { phone: "8095551111" }), c("Pedro", { phone: "8295552222" }),
    ];
    const groups = groupDuplicates(list);
    // Juan: los sin RNC entran con el primero que tiene RNC; el otro RNC queda aparte (solo).
    assert.equal(groups.length, 1);
    assert.equal(groups[0].length, 4);
    // Pedro con teléfonos distintos: no son duplicados.
    assert.ok(!groups.some((g) => g[0].name === "Pedro"));
});

test("sugiere conservar el que tiene historial", () => {
    const old = new Date("2025-01-01"), recent = new Date("2026-01-01");
    const keep = suggestKeeper([
        { _id: "a", orders: 0, receivables: 0, createdAt: old },
        { _id: "b", orders: 3, receivables: 0, createdAt: recent },
    ]);
    assert.equal(keep._id, "b");
    assert.equal(suggestKeeper([{ _id: "a", createdAt: recent }, { _id: "b", createdAt: old }])._id, "b");
});

// Modelos falsos en memoria.
function fakeDb(customers) {
    const docs = customers.map((d) => ({ ...d, save: async function () { this.saved = true; return this; } }));
    const q = (v) => ({ session: async () => v });
    const match = (d, f) => d.isActive !== false && (!f._id || (f._id.$in ? f._id.$in.map(String).includes(String(d._id)) : String(f._id) === String(f._id) && String(d._id) === String(f._id)));
    const moves = { order: [], ar: [] };
    const updater = (bucket) => ({
        updateMany: async (filter, update) => { bucket.push({ from: filter.customerId.$in.map(String), to: String(update.$set.customerId) }); return { modifiedCount: filter.customerId.$in.length }; },
        aggregate: async () => [],
    });
    return {
        docs, moves,
        deps: {
            Customer: {
                findOne: (f) => q(docs.find((d) => match(d, f)) || null),
                find: (f) => {
                    const r = docs.filter((d) => match(d, f));
                    return Object.assign(q(r), { lean: async () => r });
                },
            },
            Order: updater(moves.order),
            AccountReceivable: updater(moves.ar),
            startSession: async () => ({ withTransaction: async (fn) => fn(), endSession: async () => {} }),
        },
    };
}

test("unifica: mueve órdenes y cuentas por cobrar, completa datos y desactiva repetidos", async () => {
    const keeper = c("Ana Gómez");
    const dup1 = c("ana gomez", { phone: "809-555-0000", address: "Calle 1" });
    const dup2 = c("ANA GOMEZ", { taxIdentity: { countryCode: "DO", type: "CEDULA", value: "001-0000000-1" } });
    const db = fakeDb([keeper, dup1, dup2]);
    const r = await mergeCustomers({ tenantId: "t", clientId: "default", keepId: keeper._id, mergeIds: [dup1._id, dup2._id] }, db.deps);
    assert.equal(r.merged.length, 2);
    assert.equal(db.moves.order[0].to, String(keeper._id));
    assert.deepEqual(db.moves.ar[0].from.sort(), [String(dup1._id), String(dup2._id)].sort());
    const k = db.docs[0], d1 = db.docs[1], d2 = db.docs[2];
    assert.equal(k.phone, "809-555-0000");
    assert.equal(k.address, "Calle 1");
    assert.equal(k.taxIdentity.value, "001-0000000-1");
    assert.equal(d1.isActive, false);
    assert.equal(d1.phone, "");
    assert.equal(d1.mergedPhone, "809-555-0000");
    assert.equal(String(d2.mergedInto), String(keeper._id));
});

test("rechaza unificar personas distintas o pedidos inválidos", async () => {
    const a = c("Luis", { phone: "8095551111" }), b = c("Luis", { phone: "8295552222" }), x = c("Otro");
    const db = fakeDb([a, b, x]);
    await assert.rejects(mergeCustomers({ tenantId: "t", clientId: "d", keepId: a._id, mergeIds: [b._id] }, db.deps), /NOT_DUPLICATES/);
    await assert.rejects(mergeCustomers({ tenantId: "t", clientId: "d", keepId: a._id, mergeIds: [x._id] }, db.deps), /NOT_DUPLICATES/);
    await assert.rejects(mergeCustomers({ tenantId: "t", clientId: "d", keepId: a._id, mergeIds: [] }, db.deps), /INVALID_MERGE_REQUEST/);
    await assert.rejects(mergeCustomers({ tenantId: "t", clientId: "d", keepId: a._id, mergeIds: [id()] }, db.deps), /CUSTOMER_NOT_FOUND/);
    assert.equal(db.moves.order.length, 0);
});

test("findDuplicates devuelve grupos con sugerencia", async () => {
    const db = fakeDb([c("Rosa"), c("rosa"), c("Carlos")]);
    const groups = await findDuplicates({ tenantId: "t", clientId: "d" }, db.deps);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].members.length, 2);
    assert.ok(groups[0].suggestedKeepId);
});
