"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { withBranchTaxes, mergeBranchTaxes, sanitizeTaxOverrides } = require("../services/tax/branchTaxes");
const { calculateOrderTaxes } = require("../services/tax/taxEngine");

const usTenant = {
    tenantId: "T1",
    localization: { countryCode: "US", currency: "USD" },
    taxConfig: { enabled: true, defaultTaxId: "sales", taxes: [
        { id: "sales", name: "Sales tax", code: "SALES", ratePercent: 7, active: true },
        { id: "alcohol", name: "Liquor tax", code: "LIQ", ratePercent: 3, active: true },
    ] },
    features: { tax: { enabled: true } },
};
const fakeClient = (doc) => ({ findOne: () => ({ select: () => ({ lean: async () => doc }) }) });

test("sucursal con su propio sales tax cambia el porcentaje; sin cambios usa el de la empresa", async () => {
    const branch = { taxOverrides: [{ taxId: "sales", ratePercent: 8.875, active: true }, { taxId: "alcohol", ratePercent: null, active: false }] };
    const merged = await withBranchTaxes(usTenant, { tenantId: "T1", clientId: "nyc" }, { Client: fakeClient(branch) });
    assert.equal(merged.taxConfig.taxes[0].ratePercent, 8.875);
    assert.equal(merged.taxConfig.taxes[1].active, false);
    assert.equal(usTenant.taxConfig.taxes[0].ratePercent, 7, "no modifica el tenant original");
    const same = await withBranchTaxes(usTenant, { tenantId: "T1", clientId: "miami" }, { Client: fakeClient({ taxOverrides: [] }) });
    assert.equal(same, usTenant);
});

test("la principal y República Dominicana siempre usan los impuestos de la empresa", async () => {
    const boom = { findOne: () => { throw new Error("no debe consultar"); } };
    assert.equal(await withBranchTaxes(usTenant, { tenantId: "T1", clientId: "default" }, { Client: boom }), usTenant);
    const doTenant = { ...usTenant, localization: { countryCode: "DO" } };
    assert.equal(await withBranchTaxes(doTenant, { tenantId: "T1", clientId: "b2" }, { Client: boom }), doTenant);
    assert.equal(mergeBranchTaxes(doTenant, { taxOverrides: [{ taxId: "sales", ratePercent: 1 }] }), doTenant);
});

test("el motor de impuestos cobra el porcentaje de la sucursal", () => {
    const merged = mergeBranchTaxes(usTenant, { taxOverrides: [{ taxId: "sales", ratePercent: 8.875, active: true }] });
    const items = [{ name: "Burger", price: 100, quantity: 1, taxId: "sales" }];
    const company = calculateOrderTaxes({ tenant: usTenant, items, discountAmount: 0, deliveryFee: 0, taxesEnabled: true });
    const branch = calculateOrderTaxes({ tenant: merged, items, discountAmount: 0, deliveryFee: 0, taxesEnabled: true });
    assert.equal(company.taxAmount ?? company.totalTax ?? company.taxTotal, 7);
    assert.equal(branch.taxAmount ?? branch.totalTax ?? branch.taxTotal, 8.88);
});

test("validación: impuestos desconocidos, porcentajes inválidos y entradas sin cambios", () => {
    const taxes = usTenant.taxConfig.taxes;
    assert.throws(() => sanitizeTaxOverrides([{ taxId: "nope", ratePercent: 5 }], taxes), /UNKNOWN_TAX_ID/);
    assert.throws(() => sanitizeTaxOverrides([{ taxId: "sales", ratePercent: 120 }], taxes), /INVALID_TAX_RATE/);
    assert.throws(() => sanitizeTaxOverrides([{ taxId: "sales", ratePercent: 1 }, { taxId: "sales", ratePercent: 2 }], taxes), /DUPLICATE_TAX_ID/);
    assert.throws(() => sanitizeTaxOverrides("x", taxes), /INVALID_TAX_OVERRIDES/);
    assert.deepEqual(sanitizeTaxOverrides([{ taxId: "sales", ratePercent: "", active: true }, { taxId: "alcohol", ratePercent: "6.25" }], taxes),
        [{ taxId: "alcohol", ratePercent: 6.25, active: true }]);
});
