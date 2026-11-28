"use strict";
// Bloque 7: precios con ITBIS incluido, propina legal sin ITBIS, forma de pago
// "otras" y conservación de e-CF al borrar una empresa.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { calculateOrderTaxes } = require("../services/tax/taxEngine");
const { calculateServiceCharges } = require("../services/charges/serviceChargeEngine");
const { generateEcfXml, getFiscalSnapshot } = require("../services/ecf/xmlBuilder");
const { serializeEcfXml } = require("../services/ecf/generic/ecfXmlSerializer");
const { checkEcfBusinessRules } = require("../services/ecf/generic/ecfBusinessRules");
const { validateAgainstSchema } = require("../services/ecf/ecfXsdValidator");
const { buildFullAmountAdjustment } = require("../services/ecf/ecfAdjustmentTotals");

const r2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

function tenant({ included = true } = {}) {
    return {
        taxConfig: {
            enabled: true, defaultTaxId: "itbis",
            taxes: [{ id: "itbis", name: "ITBIS 18%", code: "ITBIS", ratePercent: 18, includedInPrice: included, active: true, appliesToDeliveryFee: true }],
        },
        features: { serviceCharges: { enabled: true, charges: [
            { id: "lt", name: "Propina legal", code: "LEGAL_TIP", ratePercent: 10, active: true, calculationBase: "NET", addToTotal: true },
        ] } },
    };
}

// Reproduce el cálculo que hace orderController al guardar la orden.
function buildOrder({ items, included = true, discount = 0, deliveryFee = 0, paymentMethod = "Efectivo", overrides = {} }) {
    const t = tenant({ included });
    const priced = items.map((it, i) => ({ ...it, price: r2(it.unitPrice * it.quantity), ...(overrides[i] || {}) }));
    const taxResult = calculateOrderTaxes({ tenant: t, items: priced, discountAmount: discount, deliveryFee });
    const charges = calculateServiceCharges({ tenant: t, taxResult });
    return {
        taxResult, charges,
        order: {
            _id: "o1", invoicedAt: new Date("2026-11-27T15:00:00Z"), paymentMethod,
            items: taxResult.items,
            bills: {
                subtotal: taxResult.subtotal, discount: taxResult.discount, tax: taxResult.taxTotal,
                deliveryFee: taxResult.deliveryFee, deliveryTaxAmount: taxResult.deliveryTaxAmount,
                serviceChargeTotal: charges.addedTotal, serviceChargeBreakdown: charges.breakdown,
                totalWithTax: r2(taxResult.totalBeforeTip + charges.addedTotal),
            },
            customerDetails: {},
        },
    };
}

const profile = {
    documentTypes: { e32: { validUntil: "2027-12-31" }, e31: { validUntil: "2027-12-31" }, e34: { validUntil: "2027-12-31" } },
    issuer: { rnc: "131234567", legalName: "Prueba SRL", taxAddress: "Calle 1", commercialName: "Prueba" },
};

function xmlToData(xml) {
    const { DOMParser } = require("@xmldom/xmldom");
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const toValue = (el) => {
        const kids = Array.from(el.childNodes).filter((n) => n.nodeType === 1);
        if (!kids.length) return el.textContent;
        const obj = {};
        for (const kid of kids) {
            const value = toValue(kid);
            if (obj[kid.nodeName] === undefined) obj[kid.nodeName] = value;
            else obj[kid.nodeName] = [].concat(obj[kid.nodeName], value);
        }
        return obj;
    };
    return toValue(doc.documentElement);
}

async function assertValidEcf(type, xml) {
    const xsd = await validateAgainstSchema({ xml, format: type, stage: "preflight" });
    assert.equal(xsd.valid, true, `XSD ${type}: ${JSON.stringify(xsd.errors)}`);
    const data = xmlToData(xml);
    const rules = checkEcfBusinessRules(type, data);
    assert.deepEqual(rules.errors, [], `reglas ${type}: ${JSON.stringify(rules.errors)}`);
    assert.deepEqual(rules.warnings, [], `cuadre ${type}: ${JSON.stringify(rules.warnings)}`);
    const out = serializeEcfXml(type, data);
    assert.deepEqual(out.errors, [], `estructura ${type}: ${JSON.stringify(out.errors)}`);
}

test("Propina legal: con precios que incluyen ITBIS se calcula sobre el consumo sin ITBIS", () => {
    const items = [{ name: "Plato", quantity: 2, unitPrice: 295 }, { name: "Refresco", quantity: 1, unitPrice: 118 }];
    const inc = buildOrder({ items, included: true });
    assert.equal(inc.taxResult.subtotal, 708);
    assert.equal(inc.taxResult.taxTotal, 108);
    assert.equal(inc.charges.addedTotal, 60, "10% de 600 (sin ITBIS), no de 708");
    assert.equal(inc.order.bills.totalWithTax, 768);

    // Con ITBIS agregado al precio nada cambia: 10% del subtotal.
    const exc = buildOrder({ items, included: false });
    assert.equal(exc.charges.addedTotal, 70.8);
    assert.equal(exc.order.bills.totalWithTax, r2(708 + 127.44 + 70.8));
});

test("e-CF con precios con ITBIS incluido: IndicadorMontoGravado 1, cuadra y valida XSD", async () => {
    const { order } = buildOrder({ items: [{ name: "Plato", quantity: 2, unitPrice: 295 }, { name: "Refresco", quantity: 1, unitPrice: 118 }] });
    const fiscal = getFiscalSnapshot(order);
    assert.equal(fiscal.taxIncluded, true);
    assert.equal(fiscal.taxable18, 600);
    assert.equal(fiscal.itbis18, 108);
    assert.equal(fiscal.tip, 60);

    const xml = generateEcfXml({ profile, order, documentType: "32", sequenceNumber: 1, eNCF: "E320000000001" });
    assert.match(xml, /<IndicadorMontoGravado>1<\/IndicadorMontoGravado>/);
    assert.match(xml, /<PrecioUnitarioItem>295\.00<\/PrecioUnitarioItem>/);
    assert.match(xml, /<MontoItem>590\.00<\/MontoItem>/);
    assert.match(xml, /<MontoGravadoI1>600\.00<\/MontoGravadoI1>/);
    assert.match(xml, /<TotalITBIS1>108\.00<\/TotalITBIS1>/);
    assert.match(xml, /<MontoTotal>768\.00<\/MontoTotal>/);
    await assertValidEcf("32", xml);
});

test("ITBIS incluido con montos que no dan exacto, descuento y envío", async () => {
    const { order } = buildOrder({
        items: [{ name: "Pasta", quantity: 3, unitPrice: 349 }, { name: "Postre", quantity: 1, unitPrice: 199.99 }],
        discount: 100, deliveryFee: 150,
    });
    const fiscal = getFiscalSnapshot(order);
    assert.equal(fiscal.taxIncluded, true);
    const delivery = fiscal.lines.find((l) => l.delivery);
    assert.equal(delivery.taxIncluded, true);
    assert.equal(r2(delivery.base + delivery.tax), 150);
    assert.equal(r2(fiscal.taxable18 + fiscal.exempt + fiscal.tax + fiscal.tip), fiscal.total);
    const xml = generateEcfXml({ profile, order: { ...order, customerDetails: { rnc: "101672919", name: "Cliente SRL" } },
        documentType: "31", sequenceNumber: 1, eNCF: "E310000000001" });
    assert.match(xml, /<IndicadorMontoGravado>1<\/IndicadorMontoGravado>/);
    await assertValidEcf("31", xml);
});

test("Precios con ITBIS agregado siguen igual (IndicadorMontoGravado 0)", async () => {
    const { order } = buildOrder({ items: [{ name: "Plato", quantity: 1, unitPrice: 500 }], included: false });
    const xml = generateEcfXml({ profile, order, documentType: "32", sequenceNumber: 1, eNCF: "E320000000002" });
    assert.match(xml, /<IndicadorMontoGravado>0<\/IndicadorMontoGravado>/);
    assert.match(xml, /<MontoGravadoI1>500\.00<\/MontoGravadoI1>/);
    await assertValidEcf("32", xml);
});

test("No se mezclan en un e-CF productos con ITBIS incluido y agregado", () => {
    const { order } = buildOrder({
        items: [{ name: "A", quantity: 1, unitPrice: 118 }, { name: "B", quantity: 1, unitPrice: 100 }],
        overrides: { 1: { taxIncludedOverride: false } },
    });
    assert.throws(() => getFiscalSnapshot(order), /ECF_MIXED_TAX_INCLUSION/);
});

test("Nota de crédito total de una factura con ITBIS incluido", async () => {
    const { order } = buildOrder({ items: [{ name: "Plato", quantity: 2, unitPrice: 295 }] });
    const note = buildFullAmountAdjustment({ originalOrder: order, documentType: "34", reason: "Devolución", signedAt: new Date("2026-11-28T15:00:00Z") });
    const xml = generateEcfXml({ profile, order: note, documentType: "34", sequenceNumber: 1, eNCF: "E340000000001",
        reference: { modifiedENCF: "E320000000001", modifiedDate: "27-11-2026", modificationCode: "1", reason: "Devolución" } });
    assert.match(xml, /<IndicadorMontoGravado>1<\/IndicadorMontoGravado>/);
    assert.match(xml, /<MontoGravadoI1>500\.00<\/MontoGravadoI1>/);
    await assertValidEcf("34", xml);
});

test("Forma de pago: Pedido Ya, Uber Eats y Otros se informan como 8 (otras formas)", () => {
    for (const method of ["Pedido Ya", "Uber Eats", "Otros"]) {
        const { order } = buildOrder({ items: [{ name: "Plato", quantity: 1, unitPrice: 118 }], paymentMethod: method });
        const xml = generateEcfXml({ profile, order, documentType: "32", sequenceNumber: 1, eNCF: "E320000000003" });
        assert.match(xml, /<FormaPago>8<\/FormaPago>/, method);
    }
    const { order } = buildOrder({ items: [{ name: "Plato", quantity: 1, unitPrice: 118 }], paymentMethod: "Tarjeta" });
    assert.match(generateEcfXml({ profile, order, documentType: "32", sequenceNumber: 1, eNCF: "E320000000004" }), /<FormaPago>3<\/FormaPago>/);
});

test("Borrado de empresa: todo modelo con tenantId se borra o se conserva (ninguno olvidado)", () => {
    const purge = require("../services/tenantPurgeService");
    const deletable = new Set(purge._test.TENANT_MODELS);
    const retained = new Set(Object.values(purge.RETAINED_MODELS));
    assert.equal(purge.RETENTION_YEARS, 10);
    for (const fiscal of ["electronicTaxDocumentModel", "receivedEcfModel", "ecfAnnulmentModel", "receivedCommercialApprovalModel"]) {
        assert.ok(retained.has(fiscal), `${fiscal} debe conservarse`);
        assert.ok(!deletable.has(fiscal), `${fiscal} no debe borrarse`);
    }
    const dir = path.join(__dirname, "..", "models");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
        const name = file.replace(/\.js$/, "");
        const model = require(path.join(dir, file));
        if (!model?.schema?.path?.("tenantId")) continue;
        assert.ok(deletable.has(name) || retained.has(name), `modelo sin clasificar en la purga: ${name}`);
    }
});

// ---- Guía de certificación y registro de certificados ----
const { buildSteps, getCertificationGuide, MANUAL_KEYS } = require("../services/ecf/certificationGuide");

const zeroCounts = { preAccepted: 0, certAccepted: 0, certRejected: 0, certTypes: [], certReceived: 0, certApprovals: 0 };

test("Guía: negocio nuevo empieza en 0% y todo pendiente", () => {
    const g = buildSteps({ environment: "internal_sandbox" }, zeroCounts, new Date("2026-11-28T12:00:00Z"));
    assert.equal(g.done, 0);
    assert.equal(g.percent, 0);
    assert.ok(g.steps.every((s) => s.status === "pending"));
    assert.deepEqual(g.steps.filter((s) => s.manual).map((s) => s.key).sort(), [...MANUAL_KEYS].sort());
});

test("Guía: pasos comprobados con datos reales y avisos", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    const profile = {
        environment: "dgii_certification",
        issuer: { rnc: "131-23456-7", legalName: "Rest SRL", taxAddress: "Calle 1" },
        certificate: { isActive: true, thumbprint: "AB", subjectName: "JUAN PEREZ", validTo: new Date("2026-12-10T00:00:00Z") },
        receptor: { enabled: true, publicKey: "k" },
        certificationChecklist: { adminUser: { doneAt: new Date("2026-11-20T00:00:00Z"), doneBy: "Kevin" } },
        documentTypes: { e32: { authorizedFrom: 1, authorizedTo: 500 } },
    };
    const g = buildSteps(profile, { ...zeroCounts, preAccepted: 3, certAccepted: 20, certRejected: 1, certTypes: ["31", "32"], certReceived: 2 }, now);
    const by = Object.fromEntries(g.steps.map((s) => [s.key, s]));
    assert.equal(by.issuer.status, "done");
    assert.equal(by.certificate.status, "warning", "vence en menos de 30 días");
    assert.match(by.certificate.detail, /renuévalo/);
    assert.equal(by.adminUser.status, "done");
    assert.equal(by.pretest.status, "done");
    assert.equal(by.receptor.status, "done");
    assert.equal(by.dataTests.status, "warning", "hay un rechazado en el set");
    assert.match(by.dataTests.detail, /E31, E32/);
    assert.equal(by.receptionTests.status, "warning", "recibió pero no aprobó");
    assert.equal(by.ncfRange.status, "done", "rango cargado");
    assert.equal(by.production.status, "pending");

    // Verificación de producción sin certificación confirmada: aviso, no "habilitado".
    const approvedOnly = buildSteps({ productionApproval: { verifiedAt: new Date() } }, zeroCounts, now);
    assert.match(approvedOnly.steps.find((s) => s.key === "production").detail, /falta confirmar la certificación/);

    // Certificado cargado antes de que se guardara la huella digital.
    const legacy = buildSteps({ certificate: { isActive: true, path: "tenant_x/cert.p12", validTo: new Date("2027-05-18") },
        security: { certificateUploaded: true } }, zeroCounts, now);
    assert.equal(legacy.steps.find((s) => s.key === "certificate").status, "done");

    const expired = buildSteps({ certificate: { isActive: true, thumbprint: "X", validTo: new Date("2026-01-01") } }, zeroCounts, now);
    assert.equal(expired.steps.find((s) => s.key === "certificate").status, "warning");
});

test("Guía: cuenta e-CF por ambiente con consultas por negocio", async () => {
    const seen = [];
    const Docs = {
        countDocuments: async (q) => { seen.push(q); return q["ecf.environment"] === "dgii_pre_certification" ? 2 : q["ecf.status"] === "rejected" ? 0 : 5; },
        distinct: async () => ["32", "31"],
    };
    const Received = { countDocuments: async () => 1 };
    const g = await getCertificationGuide({ tenantId: "t1", environment: "dgii_certification" }, { ElectronicTaxDocument: Docs, ReceivedEcf: Received });
    assert.deepEqual(g.counts, { preAccepted: 2, certAccepted: 5, certRejected: 0, certTypes: ["31", "32"], certReceived: 1, certApprovals: 1 });
    assert.ok(seen.every((q) => q.tenantId === "t1"));
});

test("Certificado: firmar registra el uso (fecha, tipo y contador) sin bloquear la firma", async () => {
    const TenantEcfProfile = require("../models/tenantEcfProfileModel");
    const { _test } = require("../services/ecf/signer/realSigner");
    const original = TenantEcfProfile.updateOne;
    const calls = [];
    try {
        TenantEcfProfile.updateOne = (filter, update) => { calls.push({ filter, update }); return Promise.resolve({}); };
        _test.recordCertificateUse({ tenantId: "t1" }, '<?xml version="1.0"?><ECF><Encabezado/></ECF>');
        _test.recordCertificateUse({ tenantId: "t1" }, "<SemillaModel><valor>x</valor></SemillaModel>");
        _test.recordCertificateUse({}, "<ECF/>"); // sin negocio: no registra
        assert.equal(calls.length, 2);
        assert.deepEqual(calls[0].filter, { tenantId: "t1" });
        assert.equal(calls[0].update.$set["certificate.lastUsedFor"], "ECF");
        assert.equal(calls[1].update.$set["certificate.lastUsedFor"], "SemillaModel");
        assert.deepEqual(calls[0].update.$inc, { "certificate.useCount": 1 });

        // Si la base de datos falla, la firma no se afecta.
        TenantEcfProfile.updateOne = () => Promise.reject(new Error("db caída"));
        assert.doesNotThrow(() => _test.recordCertificateUse({ tenantId: "t1" }, "<ECF/>"));
        await new Promise((r) => setImmediate(r));
    } finally {
        TenantEcfProfile.updateOne = original;
    }
});
