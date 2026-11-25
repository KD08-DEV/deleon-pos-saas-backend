"use strict";
// Bloque 1 e-CF: XML compacto, firma C14N, TesteCF, descarga de XML y datos
// de la representación impresa. Usa un certificado autofirmado de prueba.
process.env.ECF_XSD_MODE = "enforce";
process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test";
process.env.ECF_FIELD_SECRET ||= "0123456789abcdef0123456789abcdef";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const forge = require("node-forge");
const { SignedXml } = require("xml-crypto");
const { compactXml, readXmlTag } = require("../services/ecf/helpers/compactXml");
const { generateEcfXml, generateRfceXmlFromDocument } = require("../services/ecf/xmlBuilder");
const { signXmlWithPem, getSecurityCodeFromSignedXml } = require("../services/ecf/signer/realSigner");
const { checkEcfXsd } = require("../services/ecf/ecfXsdValidator");
let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log("OK  ", name); } catch (e) { fail++; console.log("FAIL", name, "->", e.message); } }

// Certificado de prueba autofirmado (solo para esta prueba local).
const keys = forge.pki.rsa.generateKeyPair(2048);
const cert = forge.pki.createCertificate();
cert.publicKey = keys.publicKey; cert.serialNumber = "01";
cert.validity.notBefore = new Date(); cert.validity.notAfter = new Date(Date.now() + 864e5);
const attrs = [{ name: "commonName", value: "Prueba" }, { type: "2.5.4.5", value: "00100000001" }];
cert.setSubject(attrs); cert.setIssuer(attrs); cert.sign(keys.privateKey, forge.md.sha256.create());
const privateKeyPem = forge.pki.privateKeyToPem(keys.privateKey);
const certificatePem = forge.pki.certificateToPem(cert);
const sign = (xml) => signXmlWithPem({ xml, privateKeyPem, certificatePem });
function verify(xml) {
  const doc = new (require("@xmldom/xmldom").DOMParser)().parseFromString(xml, "text/xml");
  const sigNode = require("xpath").select("//*[local-name(.)='Signature' and namespace-uri(.)='http://www.w3.org/2000/09/xmldsig#']", doc)[0];
  const v = new SignedXml({ publicCert: certificatePem });
  v.loadSignature(sigNode);
  return v.checkSignature(xml);
}

const item = (n, p) => ({ name: n, quantity: 1, unitPrice: p, price: p, taxAmount: p * .18,
  taxSnapshot: { ratePercent: 18, code: "ITBIS18", taxableBase: p, amount: p * .18, includedInPrice: false } });
const baseOrder = () => ({ _id: "x", invoicedAt: new Date(), paymentMethod: "Efectivo",
  items: [item("Jugo  de limón & menta", 100), item("Dedos de queso ®", 500)],
  bills: { subtotal: 600, discount: 0, tax: 108, tipAmount: 0, deliveryFee: 0, serviceChargeTotal: 60,
    serviceChargeBreakdown: [{ code: "LEGAL_TIP", ratePercent: 10, amount: 60 }], totalWithTax: 768 }, customerDetails: {} });
const profile = { environment: "dgii_pre_certification", documentTypes: { e31: { validUntil: "2027-12-31" }, e33: { validUntil: "2027-12-31" } },
  issuer: { rnc: "131234567", legalName: "Prueba SRL", taxAddress: "Calle 1, Santo Domingo", commercialName: "Prueba" } };

test("Bloque 1 e-CF", { timeout: 120000 }, async () => {
  await t("compactXml quita espacios entre etiquetas y conserva el texto", () => {
    const out = compactXml(`<?xml version="1.0"?>\n<A>\n  <B> hola  mundo </B>\n  <C>\n  </C>\n</A>\n`);
    assert.equal(out, `<?xml version="1.0"?><A><B> hola  mundo </B><C></C></A>`);
    assert.equal(readXmlTag(out, "B"), "hola  mundo");
    assert.equal(readXmlTag(out, "Z"), null);
  });

  const xml32 = generateEcfXml({ profile, order: baseOrder(), documentType: "32", sequenceNumber: 1, eNCF: "E320000000001" });
  const o31 = baseOrder(); o31.customerDetails = { rnc: "131234567", name: "Cliente SRL" };
  const xml31 = generateEcfXml({ profile, order: o31, documentType: "31", sequenceNumber: 1, eNCF: "E310000000001" });

  await t("XML E31/E32 generados ya vienen compactos", () => {
    for (const x of [xml31, xml32]) assert.ok(!/>\s+</.test(x), "hay espacios entre etiquetas");
    assert.ok(xml32.includes("<NombreItem>Jugo  de limón &amp; menta</NombreItem>"), "texto del item alterado");
    assert.ok(xml32.includes("Dedos de queso &#174;"), "no escapó ®");
  });
  await t("FechaVencimientoSecuencia presente en E31 y ausente en E32", () => {
    assert.equal(readXmlTag(xml31, "FechaVencimientoSecuencia"), "31-12-2027");
    assert.equal(readXmlTag(xml32, "FechaVencimientoSecuencia"), null);
    assert.match(readXmlTag(xml31, "FechaEmision"), /^\d{2}-\d{2}-\d{4}$/);
  });

  let s31, s32;
  await t("Firma E31/E32 válida y verificable", () => {
    s31 = sign(xml31); s32 = sign(xml32);
    assert.ok(verify(s31)); assert.ok(verify(s32));
  });
  await t("XML firmado queda compacto (igual al leerlo sin preservar espacios)", () => {
    for (const s of [s31, s32]) { assert.equal(compactXml(s), s); assert.ok(verify(compactXml(s))); }
  });
  await t("Firmar un XML con sangrías lo compacta primero", () => {
    const pretty = xml31.replace(/></g, ">\n    <");
    const s = sign(pretty);
    assert.equal(compactXml(s), s); assert.ok(verify(s));
  });
  await t("Riesgo anterior demostrado: firma sobre XML con espacios falla si se compacta", () => {
    const pretty = xml31.replace(/></g, ">\n    <");
    const sig = new SignedXml({ privateKey: privateKeyPem, publicCert: certificatePem,
      canonicalizationAlgorithm: "http://www.w3.org/TR/2001/REC-xml-c14n-20010315",
      signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256" });
    sig.addReference({ xpath: "/*", uri: "", isEmptyUri: true, transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature"], digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256" });
    sig.computeSignature(pretty, { location: { reference: "/*", action: "append" } });
    const old = sig.getSignedXml();
    assert.ok(verify(old), "la firma vieja sí valida tal cual");
    let okAfterCompact; try { okAfterCompact = verify(compactXml(old)); } catch { okAfterCompact = false; }
    assert.equal(okAfterCompact, false, "debería fallar al quitar espacios");
  });
  await t("DigestValue = SHA-256 del XML canonicalizado (etiquetas vacías expandidas)", () => {
    const crypto = require("crypto");
    for (const sx of [s31, s32]) {
      const body = sx.replace(/^<\?xml[^>]*\?>/, "").replace(/<Signature[\s\S]*<\/Signature>/, "")
        .replace(/<([A-Za-z][\w.-]*)([^<>]*)\/>/g, "<$1$2></$1>");
      const dv = sx.match(/<DigestValue>([^<]+)/)[1];
      assert.equal(crypto.createHash("sha256").update(body, "utf8").digest("base64"), dv);
    }
    assert.ok(s32.includes("<Comprador></Comprador>") || s32.includes("<Comprador/>"));
  });
  await t("La firma declara solo enveloped-signature (como los ejemplos DGII)", () => {
    const tr = s32.match(/<Transforms>([\s\S]*?)<\/Transforms>/)[1];
    assert.equal((tr.match(/<Transform /g) || []).length, 1);
    assert.ok(tr.includes("enveloped-signature"));
  });
  await t("Código de seguridad = 6 primeros caracteres de SignatureValue", () => {
    const sv = s32.match(/<SignatureValue>([^<]+)</)[1].replace(/\s+/g, "");
    assert.equal(getSecurityCodeFromSignedXml(s32), sv.slice(0, 6));
  });
  await t("XSD oficial (firmado) E31 y E32", async () => {
    for (const [fmt, x] of [["31", s31], ["32", s32]]) {
      const r = await checkEcfXsd({ xml: x, format: fmt, stage: "signed", mode: "report" });
      assert.ok(r.valid, `${fmt}: ${JSON.stringify(r.errors).slice(0, 300)}`);
    }
  });
  await t("RFCE compacto, firmado y válido contra XSD", async () => {
    const doc = { ecf: { eNCF: "E320000000001", documentType: "32", tipoPago: "1" }, createdAt: new Date(),
      totals: { subtotal: 600, discount: 0, tax: 108, tip: 60, total: 768, fiscalSummaryVersion: 1, taxable18: 600, taxable16: 0, exempt: 0, itbis18: 108, itbis16: 0 },
      customer: {} };
    const raw = generateRfceXmlFromDocument({ profile, document: doc, securityCode: getSecurityCodeFromSignedXml(s32) });
    assert.ok(!/>\s+</.test(raw));
    const sr = sign(raw); assert.ok(verify(sr));
    const r = await checkEcfXsd({ xml: sr, format: "RFCE32", stage: "signed", mode: "report" });
    assert.ok(r.valid, JSON.stringify(r.errors).slice(0, 300));
  });
  await t("E34 (nota de crédito) compacta, firmada y válida contra XSD", async () => {
    const o = baseOrder(); o.customerDetails = { rnc: "131234567", name: "Cliente SRL" };
    o.bills.serviceChargeTotal = 0; o.bills.serviceChargeBreakdown = []; o.bills.totalWithTax = 708;
    const fmt = (d) => d.toLocaleDateString("es-DO", { timeZone: "America/Santo_Domingo", day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-");
    const x = generateEcfXml({ profile, order: o, documentType: "34", sequenceNumber: 1, eNCF: "E340000000001",
      reference: { modifiedENCF: "E310000000001", modifiedDate: fmt(new Date()), modificationCode: "1", reason: "Devolución" } });
    const s = sign(x); assert.ok(verify(s));
    const r = await checkEcfXsd({ xml: s, format: "34", stage: "signed", mode: "report" });
    assert.ok(r.valid, JSON.stringify(r.errors).slice(0, 300));
  });

  // ===== TesteCF =====
  await t("gatewayFactory: pre-certificación usa el gateway DGII", () => {
    const { getEcfGateway } = require("../services/ecf/gateways/gatewayFactory");
    assert.equal(getEcfGateway("dgii_pre_certification"), require("../services/ecf/gateways/dgiiGateway"));
    assert.throws(() => getEcfGateway("otro"));
  });
  await t("Gateway apunta a TesteCF en pre-certificación", async () => {
    const axios = require("axios"); const orig = axios.get; let url;
    axios.get = async (u) => { url = u; return { data: "<SemillaModel/>" }; };
    try { await require("../services/ecf/gateways/dgiiGateway").requestSeed({ environment: "dgii_pre_certification" }); }
    finally { axios.get = orig; }
    assert.equal(url, "https://ecf.dgii.gov.do/testecf/autenticacion/api/autenticacion/semilla");
  });
  await t("Modelos aceptan dgii_pre_certification", () => {
    const P = require("../models/tenantEcfProfileModel"), D = require("../models/electronicTaxDocumentModel"), A = require("../models/ecfEmissionAttemptModel");
    const p = new P({ tenantId: "t1", environment: "dgii_pre_certification" });
    assert.equal(p.validateSync(), undefined);
    assert.equal(p.documentTypes.e32.preCertificationNextSequence, 1);
    const d = new D({ tenantId: "t1", ecf: { documentType: "32", environment: "dgii_pre_certification", fechaEmision: "25-11-2026" }, xml: { rfceSigned: "<RFCE/>" } });
    assert.equal(d.validateSync(), undefined);
    assert.equal(d.xml.rfceSigned, "<RFCE/>");
    const a = new A({ tenantId: "t1", environment: "dgii_pre_certification" });
    assert.ok(!a.validateSync()?.errors?.environment);
    assert.ok(new P({ tenantId: "t1", environment: "otro" }).validateSync()?.errors?.environment);
  });
  await t("validateEcfProfile exige certificado en pre-certificación", () => {
    const { validateEcfProfile } = require("../services/ecf/helpers/validateEcfProfile");
    const r = validateEcfProfile({ enabled: true, environment: "dgii_pre_certification", issuer: profile.issuer,
      documentTypes: { e32: { enabled: true, preCertificationNextSequence: 7 } }, certificate: {}, security: {} });
    assert.equal(r.certificateRequired, true);
    assert.equal(r.ok, false);
    assert.equal(r.documentTypes?.e32?.nextSequence, 7);
  });
  await t("QR de pre-certificación usa TesteCF", () => {
    const { buildEcfQrUrl } = require("../services/ecf/xmlBuilder");
    assert.match(buildEcfQrUrl({ environment: "dgii_pre_certification", documentType: "31", rncEmisor: "131234567", eNCF: "E310000000001", total: 1000, fechaEmision: "25-11-2026", fechaFirma: "25-11-2026 10:00:00", securityCode: "abc123" }), /^https:\/\/ecf\.dgii\.gov\.do\/testecf\/consultatimbre\?/);
    assert.match(buildEcfQrUrl({ environment: "dgii_pre_certification", documentType: "32", rncEmisor: "131234567", eNCF: "E320000000001", total: 1000, securityCode: "abc123" }), /^https:\/\/fc\.dgii\.gov\.do\/testecf\/consultatimbrefc\?/);
  });

  // ===== Representación impresa =====
  await t("Vista de factura devuelve fecha de emisión, vencimiento y tipo en palabras", () => {
    const { mapEcfForInvoice } = require("../services/ecf/orderInvoiceEcfView");
    const v = mapEcfForInvoice({ ecf: { status: "accepted", eNCF: "E310000000001", documentType: "31" }, xml: { raw: xml31 } });
    assert.equal(v.fechaVencimientoSecuencia, "31-12-2027");
    assert.equal(v.fechaEmision, readXmlTag(xml31, "FechaEmision"));
    assert.equal(v.documentTypeLabel, "Factura de Crédito Fiscal Electrónica");
    const v2 = mapEcfForInvoice({ ecf: { status: "accepted", eNCF: "E320000000001", documentType: "32", fechaEmision: "01-01-2026" } });
    assert.equal(v2.fechaEmision, "01-01-2026"); assert.equal(v2.fechaVencimientoSecuencia, "");
  });

  // ===== Descarga XML =====
  const ctrl = require("../controllers/ecfXmlExportController");
  await t("Rango de fechas: valida días reales y zona horaria RD", () => {
    const { parseYmd } = ctrl._test;
    assert.equal(parseYmd("2026-02-31", false), null);
    assert.equal(parseYmd("2026-13-01", false), null);
    assert.equal(parseYmd("2026-11-25", false).toISOString(), "2026-11-25T04:00:00.000Z");
    assert.equal(parseYmd("2026-11-25", true).toISOString(), "2026-11-26T03:59:59.999Z");
  });
  await t("Nombre estándar RNCEmisor+e-NCF", () => {
    assert.equal(ctrl._test.standardFileName({ issuer: { rnc: "131-23456-7" }, ecf: { eNCF: "E310000000001" } }), "131234567E310000000001.xml");
  });

  const D = require("../models/electronicTaxDocumentModel");
  const mkRes = () => {
    const { PassThrough } = require("node:stream");
    const res = new PassThrough(); const chunks = []; res.on("data", (c) => chunks.push(c));
    res.headers = {}; res.statusCode = 200; res.headersSent = false;
    res.set = (k, v) => { res.headers[k] = v; return res; };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; }; res.send = (b) => { res.body = b; return res; };
    res.buffer = () => Buffer.concat(chunks);
    return res;
  };
  await t("Descarga de un XML: e-CF y RFCE, con alcance del tenant", async () => {
    let lastFilter;
    const origFindOne = D.findOne;
    D.findOne = (f) => { lastFilter = f; return { select: () => ({ lean: async () => ({ issuer: { rnc: "131234567" }, ecf: { eNCF: "E320000000001" }, xml: { signed: s32, rfceSigned: "<RFCE/>" } }) }) }; };
    try {
      const id = "64b000000000000000000001";
      let res = mkRes(); await ctrl.downloadEcfXml({ scope: { tenantId: "t1", clientId: "default" }, params: { documentId: id }, query: {} }, res, (e) => { throw e; });
      assert.equal(res.body, s32); assert.match(res.headers["Content-Disposition"], /131234567E320000000001\.xml/);
      assert.equal(lastFilter.tenantId, "t1"); assert.ok(lastFilter.$or);
      res = mkRes(); await ctrl.downloadEcfXml({ scope: { tenantId: "t1", clientId: "b2" }, params: { documentId: id }, query: { kind: "rfce" } }, res, (e) => { throw e; });
      assert.equal(res.body, "<RFCE/>"); assert.match(res.headers["Content-Disposition"], /RFCE_131234567E320000000001\.xml/);
      assert.equal(lastFilter.clientId, "b2");
      res = mkRes(); await ctrl.downloadEcfXml({ scope: { tenantId: "t1" }, params: { documentId: "malo" }, query: {} }, res, (e) => { throw e; });
      assert.equal(res.statusCode, 400);
      res = mkRes(); await ctrl.downloadEcfXml({ scope: {}, params: { documentId: id }, query: {} }, res, (e) => { throw e; });
      assert.equal(res.statusCode, 403);
    } finally { D.findOne = origFindOne; }
  });
  await t("Exportar ZIP con carpetas e-CF, RFCE e índice", async () => {
    const docs = [
      { issuer: { rnc: "131234567" }, ecf: { eNCF: "E310000000001", documentType: "31", environment: "dgii_pre_certification", status: "accepted" }, totals: { total: 708 }, xml: { signed: s31 } },
      { issuer: { rnc: "131234567" }, ecf: { eNCF: "E320000000001", documentType: "32", environment: "dgii_pre_certification", status: "accepted" }, totals: { total: 768 }, xml: { signed: s32, rfceSigned: "<RFCE/>" } },
    ];
    const oc = D.countDocuments, of = D.find; let filter;
    D.countDocuments = async (f) => { filter = f; return docs.length; };
    D.find = () => ({ select: () => ({ sort: () => ({ lean: () => ({ cursor: () => (async function* () { yield* docs; })() }) }) }) });
    try {
      const res = mkRes();
      const done = new Promise((r) => res.on("end", r));
      await ctrl.exportEcfXmlZip({ scope: { tenantId: "t1", clientId: "default" }, query: { from: "2026-11-01", to: "2026-11-25", environment: "dgii_pre_certification" } }, res, (e) => { throw e; });
      await done;
      const zip = res.buffer().toString("latin1");
      assert.ok(zip.startsWith("PK"));
      for (const n of ["e-CF/131234567E310000000001.xml", "e-CF/131234567E320000000001.xml", "RFCE/131234567E320000000001.xml", "indice.csv"]) assert.ok(zip.includes(n), n);
      assert.equal(filter["ecf.environment"], "dgii_pre_certification");
      assert.equal(filter.tenantId, "t1");
      let r2 = mkRes(); await ctrl.exportEcfXmlZip({ scope: { tenantId: "t1" }, query: { from: "2026-11-25", to: "2026-11-01" } }, r2, (e) => { throw e; });
      assert.equal(r2.body.code, "DATE_RANGE_REVERSED");
      r2 = mkRes(); await ctrl.exportEcfXmlZip({ scope: { tenantId: "t1" }, query: { from: "2026-01-01", to: "2026-11-01" } }, r2, (e) => { throw e; });
      assert.equal(r2.body.code, "DATE_RANGE_TOO_LARGE");
      r2 = mkRes(); await ctrl.exportEcfXmlZip({ scope: { tenantId: "t1" }, query: { from: "2026-11-01", to: "2026-11-02", environment: "x" } }, r2, (e) => { throw e; });
      assert.equal(r2.body.code, "INVALID_ENVIRONMENT");
    } finally { D.countDocuments = oc; D.find = of; }
  });

  console.log(`\n${pass} OK, ${fail} FALLAS`);
  assert.equal(fail, 0, `${fail} comprobaciones fallaron`);
});
