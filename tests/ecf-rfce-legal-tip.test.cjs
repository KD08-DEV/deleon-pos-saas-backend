"use strict";
// Regresión: la propina legal (cargo LEGAL_TIP) debe guardarse en totals.tip del
// documento e-CF; si no, el RFCE de una E32 < RD$250,000 falla con
// RFCE_FISCAL_SUMMARY_MISMATCH porque el total no cuadra.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { getFiscalSnapshot } = require("../services/ecf/ecfFiscalSnapshot");
const { generateRfceXmlFromDocument } = require("../services/ecf/xmlBuilder");

const item = { name: "Plato", quantity: 1, unitPrice: 100, price: 100, taxAmount: 18,
    taxSnapshot: { ratePercent: 18, code: "ITBIS18", taxableBase: 100, amount: 18, includedInPrice: false } };
const order = { items: [item], paymentMethod: "Efectivo", customerDetails: {},
    bills: { subtotal: 100, discount: 0, tax: 18, tipAmount: 0, deliveryFee: 0, serviceChargeTotal: 10,
        serviceChargeBreakdown: [{ code: "LEGAL_TIP", ratePercent: 10, amount: 10 }], totalWithTax: 128 } };
const profile = { issuer: { rnc: "40229447987", legalName: "QA", taxAddress: "Calle 1" } };

function documentWithTip(snapshot, tip) {
    return { ecf: { eNCF: "E320000000001", documentType: "32" }, createdAt: new Date(),
        totals: { subtotal: 100, tax: 18, tip, discount: 0, total: snapshot.total, fiscalSummaryVersion: 1,
            taxable18: snapshot.taxable18, taxable16: snapshot.taxable16, exempt: snapshot.exempt,
            itbis18: snapshot.itbis18, itbis16: snapshot.itbis16 } };
}

test("RFCE con propina legal cuadra cuando se guarda la propina completa", () => {
    const snapshot = getFiscalSnapshot(order);
    assert.equal(snapshot.tip, 10);
    assert.throws(() => generateRfceXmlFromDocument({ profile, document: documentWithTip(snapshot, 0), securityCode: "ABC123" }),
        /RFCE_FISCAL_SUMMARY_MISMATCH/);
    const xml = generateRfceXmlFromDocument({ profile, document: documentWithTip(snapshot, snapshot.tip), securityCode: "ABC123" });
    assert.ok(xml.includes("<MontoImpuestoAdicional>10.00</MontoImpuestoAdicional>"));
    assert.ok(xml.includes("<MontoTotal>128.00</MontoTotal>"));
});

test("Los dos flujos de emisión guardan la propina del snapshot fiscal", () => {
    const src = fs.readFileSync(path.join(__dirname, "../controllers/ecfIssueController.js"), "utf8");
    assert.equal((src.match(/tip: fiscalSnapshot\.tip,/g) || []).length, 2);
});
