"use strict";
// Tipo de negocio: restaurante vs comercio (minimarket, tienda, colmado).
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { calculateOrderTaxes } = require("../services/tax/taxEngine");
const { calculateServiceCharges } = require("../services/charges/serviceChargeEngine");
const Tenant = require("../models/tenantModel");

function tenant(businessType) {
    return {
        businessType,
        taxConfig: { enabled: true, defaultTaxId: "itbis", taxes: [{ id: "itbis", name: "ITBIS", code: "ITBIS", ratePercent: 18, active: true }] },
        features: { serviceCharges: { enabled: true, charges: [
            { id: "lt", name: "Propina legal", code: "LEGAL_TIP", ratePercent: 10, active: true, calculationBase: "NET", addToTotal: true },
            { id: "sc", name: "Cargo por empaque", code: "PACKING", ratePercent: 2, active: true, calculationBase: "NET", addToTotal: true },
        ] } },
    };
}
const items = [{ name: "Arroz", quantity: 2, unitPrice: 50, price: 100 }];

test("Comercio: no cobra propina legal, pero sí los demás cargos", () => {
    const t = tenant("retail");
    const taxResult = calculateOrderTaxes({ tenant: t, items });
    const charges = calculateServiceCharges({ tenant: t, taxResult });
    assert.equal(charges.breakdown.some((c) => c.code === "LEGAL_TIP"), false);
    assert.equal(charges.breakdown.some((c) => c.code === "PACKING"), true);
    assert.equal(charges.addedTotal, 2);
});

test("Restaurante (y empresas sin tipo guardado) siguen cobrando propina legal", () => {
    for (const type of ["restaurant", undefined]) {
        const t = tenant(type);
        const taxResult = calculateOrderTaxes({ tenant: t, items });
        const charges = calculateServiceCharges({ tenant: t, taxResult });
        assert.equal(charges.breakdown.find((c) => c.code === "LEGAL_TIP")?.amount, 10, String(type));
    }
});

test("Modelo: tipo de negocio por defecto restaurante y solo valores permitidos", () => {
    const doc = new Tenant({ name: "Prueba" });
    assert.equal(doc.businessType, "restaurant");
    const bad = new Tenant({ name: "Prueba", businessType: "ferreteria" });
    assert.ok(bad.validateSync()?.errors?.businessType, "rechaza tipos desconocidos");
    assert.equal(new Tenant({ name: "Colmado", businessType: "retail" }).validateSync()?.errors?.businessType, undefined);
});

test("Tickets impresos: Comercio dice Mostrador/Vendedor; Restaurante sigue con Mesa/Mesero", () => {
    const print = require("../services/networkPrintService");
    const base = { businessName: "Colmado X", title: "PEDIDO", orderId: "1", mesa: "2", mesero: "Ana", fecha: "hoy", salaArea: "General", items: [] };
    const retail = print.buildTicketText({ ...base, businessType: "retail" });
    assert.match(retail, /Mostrador:/);
    assert.match(retail, /Vendedor:/);
    assert.doesNotMatch(retail, /Mesa:|Mesero:/);
    const resto = print.buildTicketText({ ...base, title: "COCINA" });
    assert.match(resto, /Mesa:/);
    assert.match(resto, /Mesero:/);
    const invoice = print.buildInvoiceText({ businessName: "Colmado X", mesa: "2", mesero: "Ana", items: [], total: 0, businessType: "retail" });
    assert.match(invoice, /Mostrador:/);
    assert.match(invoice, /Vendedor:/);
});
