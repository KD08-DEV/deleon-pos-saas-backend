"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { getBranchTimezone, isValidTimeZone } = require("../services/branchSettings");
const { buildInvoiceText, buildTicketText, printLabels } = require("../services/networkPrintService");

const q = (doc) => ({ select: () => ({ lean: async () => doc }) });
const deps = (branch) => ({ Tenant: { findOne: () => q({ localization: { timezone: "America/New_York" } }) }, Client: { findOne: () => q(branch) } });

test("zona horaria: la sucursal usa la suya; la principal y las vacías usan la de la empresa", async () => {
    assert.equal(await getBranchTimezone({ tenantId: "T", clientId: "la" }, deps({ timezone: "America/Los_Angeles" })), "America/Los_Angeles");
    assert.equal(await getBranchTimezone({ tenantId: "T", clientId: "b2" }, deps({ timezone: "" })), "America/New_York");
    assert.equal(await getBranchTimezone({ tenantId: "T", clientId: "b3" }, deps({ timezone: "Marte/Base" })), "America/New_York");
    assert.equal(await getBranchTimezone({ tenantId: "T", clientId: "default" }, deps({ timezone: "America/Chicago" })), "America/New_York");
    assert.equal(isValidTimeZone("America/Chicago"), true);
    assert.equal(isValidTimeZone("Nowhere/City"), false);
});

const invoice = (localization, extra = {}) => buildInvoiceText({
    businessName: "Joe's Diner", rnc: "12-3456789", localization, facturaNo: "15", orderId: "A1",
    mesa: "4", mesero: "Ann", items: [{ name: "Burger", quantity: 1, price: 10 }],
    subtotal: 10, tax: 0.7, total: 10.7, totalToPay: 10.7, paymentMethod: "Cash", ...extra,
});

test("factura impresa en inglés para EE. UU.: sin términos dominicanos", () => {
    const text = invoice({ countryCode: "US", language: "en", locale: "en-US", currency: "USD" });
    for (const word of ["Customer: Walk-in customer", "Tax ID: 12-3456789", "Invoice:", "Thank you for your purchase", "Table:", "Server:"]) {
        assert.ok(text.includes(word), `falta "${word}"\n${text}`);
    }
    for (const word of ["Consumidor", "Gracias", "RNC", "Mesero", "Factura:"]) {
        assert.ok(!text.includes(word), `sobra "${word}"`);
    }
});

test("República Dominicana sigue igual (español, RNC, Consumidor Final)", () => {
    const text = invoice({ countryCode: "DO", language: "es", locale: "es-DO", currency: "DOP" });
    for (const word of ["Cliente: Consumidor Final", "RNC: 12-3456789", "Gracias por su compra", "Mesa:"]) assert.ok(text.includes(word), word);
    const ticket = buildTicketText({ businessName: "X", orderId: "1", mesa: "2", items: [], localization: { countryCode: "US", language: "en" }, title: "KITCHEN" });
    assert.ok(ticket.includes("Order:") && ticket.includes("Table:"));
    assert.equal(printLabels("retail", { language: "en" }).table, "Counter:");
    assert.equal(printLabels("restaurant").table, "Mesa:");
});
