"use strict";
// Bloque 5 e-CF: servicios públicos del receptor (semilla, validación de
// certificado, recepción con acuse firmado y aprobación comercial).
// Sin base de datos: los modelos se reemplazan por memoria y se prueba por HTTP real.
process.env.ECF_XSD_MODE = "enforce";
process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test";
process.env.ECF_FIELD_SECRET ||= "0123456789abcdef0123456789abcdef";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const forge = require("node-forge");
const { signXmlWithPem } = require("../services/ecf/signer/realSigner");

function makeCert(cn, { daysValid = 1, start = new Date() } = {}) {
    const keys = forge.pki.rsa.generateKeyPair(1024);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = String(Math.floor(Math.random() * 1e9));
    cert.validity.notBefore = start;
    cert.validity.notAfter = new Date(start.getTime() + daysValid * 864e5);
    cert.setSubject([{ name: "commonName", value: cn }]);
    cert.setIssuer([{ name: "commonName", value: cn }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    const privateKeyPem = forge.pki.privateKeyToPem(keys.privateKey);
    const certificatePem = forge.pki.certificateToPem(cert);
    return { sign: (xml) => signXmlWithPem({ xml, privateKeyPem, certificatePem }) };
}
const dgiiCert = makeCert("DGII Prueba");
const tenantCert = makeCert("Restaurante Receptor");
const expiredCert = makeCert("Vencido", { start: new Date(Date.now() - 10 * 864e5), daysValid: 1 });

// Firma del restaurante para acuses y aprobaciones (reemplaza la descarga del .p12).
const signerRouter = require("../services/ecf/signer/signerRouter");
signerRouter.signEcfXml = async ({ xml }) => ({ signedXml: tenantCert.sign(xml) });

// ---- Modelos en memoria ----
const TenantEcfProfile = require("../models/tenantEcfProfileModel");
const EcfReceptorSeed = require("../models/ecfReceptorSeedModel");
const ReceivedEcf = require("../models/receivedEcfModel");
const ReceivedCommercialApproval = require("../models/receivedCommercialApprovalModel");
const ElectronicTaxDocument = require("../models/electronicTaxDocumentModel");

const KEY = "clavePublicaDePrueba123";
const TENANT_RNC = "101672919";
const EMISOR_RNC = "131234567";
const profile = {
    _id: "p1", tenantId: "T1", environment: "internal_sandbox",
    issuer: { rnc: TENANT_RNC },
    receptor: { enabled: true, publicKey: KEY, requireAuth: true },
};
const seeds = [];
const received = [];
const approvals = [];
let issuedUpdate = null;

TenantEcfProfile.findOne = async (filter) => (filter["receptor.publicKey"] === KEY && filter["receptor.enabled"] === true ? profile : null);
EcfReceptorSeed.create = async (doc) => { seeds.push({ ...doc, usedAt: null }); return doc; };
EcfReceptorSeed.findOneAndUpdate = async (filter, update) => {
    const seed = seeds.find((s) => s.receptorKey === filter.receptorKey && s.valueHash === filter.valueHash
        && s.usedAt === null && s.expiresAt > filter.expiresAt.$gt);
    if (!seed) return null;
    seed.usedAt = update.$set.usedAt;
    return seed;
};
ReceivedEcf.exists = async (f) => received.some((r) => r.tenantId === f.tenantId && r.rncEmisor === f.rncEmisor && r.eNCF === f.eNCF && r.status === f.status);
ReceivedEcf.create = async (doc) => { const saved = { _id: `r${received.length + 1}`, ...doc }; received.push(saved); return saved; };
ReceivedEcf.updateOne = async (f, u) => { const r = received.find((x) => x._id === f._id); Object.assign(r, { acuse: { xml: u.$set["acuse.xml"], fechaHora: u.$set["acuse.fechaHora"] } }); };
ReceivedCommercialApproval.create = async (doc) => { approvals.push(doc); return doc; };
ElectronicTaxDocument.findOneAndUpdate = (filter, update) => {
    issuedUpdate = { filter, update };
    return { select: () => ({ lean: async () => ({ _id: "doc1" }) }) };
};

const { buildDgiiDocument, acecfData } = require("../services/ecf/generic/ecfDocumentPipeline");
const { verifyEnvelopedSignature } = require("../services/ecf/receptor/xmlSignatureVerifier");
const { verifyToken } = require("../services/ecf/receptor/receptorAuth");
const { validateAgainstSchema } = require("../services/ecf/ecfXsdValidator");

let server;
let base;
before(async () => {
    const app = express();
    app.use(express.json());
    app.use("/fe", require("../routes/ecfReceptorRoute"));
    app.use((err, req, res, _next) => res.status(500).json({ error: String(err?.message || err) }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}/fe/${KEY}`;
});
after(() => server?.close());

function postXml(url, xml, headers = {}, field = "xml") {
    const form = new FormData();
    form.append(field, new Blob([xml], { type: "text/xml" }), "archivo.xml");
    return fetch(url, { method: "POST", body: form, headers });
}

async function getToken() {
    const seedXml = await (await fetch(`${base}/fe/autenticacion/api/semilla`)).text();
    const res = await postXml(`${base}/fe/autenticacion/api/validacioncertificado`, dgiiCert.sign(seedXml), { accept: "application/json" });
    assert.equal(res.status, 200);
    return (await res.json()).token;
}

const FIRMA = "27-11-2026 14:30:00";
function ecf31Data({ eNCF = "E310000000001", rncComprador = TENANT_RNC } = {}) {
    return {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "31", eNCF, FechaVencimientoSecuencia: "31-12-2027", TipoIngresos: "01", TipoPago: "1" },
            Emisor: { RNCEmisor: EMISOR_RNC, RazonSocialEmisor: "Proveedor SRL", DireccionEmisor: "Calle 1", FechaEmision: "27-11-2026" },
            Comprador: { RNCComprador: rncComprador, RazonSocialComprador: "Restaurante Receptor SRL" },
            Totales: { MontoGravadoTotal: "100.00", MontoGravadoI1: "100.00", ITBIS1: "18", TotalITBIS: "18.00", TotalITBIS1: "18.00", MontoTotal: "118.00" },
        },
        DetallesItems: { Item: [{ NumeroLinea: "1", IndicadorFacturacion: "1", NombreItem: "Harina", IndicadorBienoServicio: "1",
            CantidadItem: "1", PrecioUnitarioItem: "100.00", MontoItem: "100.00" }] },
        FechaHoraFirma: FIRMA,
    };
}
async function signedEcf(opts) {
    return (await buildDgiiDocument({ schemaKey: "31", data: ecf31Data(opts), sign: async (x) => dgiiCert.sign(x) })).signedXml;
}
async function readAcuse(res) {
    assert.equal(res.status, 200, await res.clone().text());
    assert.match(res.headers.get("content-type"), /xml/);
    const xml = await res.text();
    assert.equal((await validateAgainstSchema({ xml, format: "ARECF", stage: "signed" })).valid, true, "ARECF válido contra XSD");
    assert.equal(verifyEnvelopedSignature(xml).valid, true, "acuse firmado por el restaurante");
    const estado = xml.match(/<Estado>(\d)<\/Estado>/)[1];
    const motivo = xml.match(/<CodigoMotivoNoRecibido>(\d)<\/CodigoMotivoNoRecibido>/)?.[1] || null;
    return { xml, estado, motivo };
}

test("Firma: válida, alterada, sin firma, DTD y certificado vencido", async () => {
    const signed = await signedEcf();
    assert.equal(verifyEnvelopedSignature(signed).valid, true);
    assert.equal(verifyEnvelopedSignature(signed.replace("<MontoTotal>118.00", "<MontoTotal>1.00")).reason, "SIGNATURE_INVALID");
    assert.equal(verifyEnvelopedSignature(signed.replace(/<Signature[\s\S]*<\/Signature>/, "")).reason, "SIGNATURE_MISSING");
    assert.equal(verifyEnvelopedSignature(`<!DOCTYPE x [<!ENTITY a "b">]>${signed}`).reason, "XML_DTD_NOT_ALLOWED");
    assert.equal(verifyEnvelopedSignature(expiredCert.sign("<A><B>1</B></A>")).reason, "SIGNATURE_CERTIFICATE_EXPIRED");
});

test("Semilla y token: un solo uso, ligado al receptor y con vencimiento", async () => {
    const seedRes = await fetch(`${base}/fe/autenticacion/api/semilla`);
    assert.equal(seedRes.status, 200);
    const seedXml = await seedRes.text();
    assert.match(seedXml, /<SemillaModel[^>]*><valor>[^<]+<\/valor><fecha>[^<]+-04:00<\/fecha><\/SemillaModel>/);

    const signedSeed = dgiiCert.sign(seedXml);
    const ok = await postXml(`${base}/fe/autenticacion/api/validacioncertificado`, signedSeed, { accept: "application/json" });
    assert.equal(ok.status, 200);
    const { token, expira, expedido } = await ok.json();
    assert.ok(token && expira && expedido);
    assert.ok(verifyToken(token, KEY));
    assert.equal(verifyToken(token, "otraClaveDeReceptor99"), null);
    assert.equal(verifyToken(`${token}x`, KEY), null);
    assert.equal(verifyToken(token, KEY, { now: Date.now() + 2 * 3600 * 1000 }), null);

    const again = await postXml(`${base}/fe/autenticacion/api/validacioncertificado`, signedSeed);
    assert.equal(again.status, 401, "la semilla no se puede reutilizar");

    const tampered = signedSeed.replace(/<valor>([^<]{4})/, "<valor>AAAA");
    assert.equal((await postXml(`${base}/fe/autenticacion/api/validacioncertificado`, tampered)).status, 401);

    const seedXml2 = await (await fetch(`${base}/fe/autenticacion/api/semilla`)).text();
    const xmlRes = await postXml(`${base}/fe/autenticacion/api/validacioncertificado`, dgiiCert.sign(seedXml2), { accept: "application/xml" });
    assert.match(await xmlRes.text(), /^<\?xml[^>]*\?><RespuestaAutenticacion><token>/);
});

test("Recepción: exige token y responde acuse firmado (Estado 0)", async () => {
    const xml = await signedEcf();
    assert.equal((await postXml(`${base}/fe/recepcion/api/ecf`, xml)).status, 401);
    assert.equal((await postXml(`${base}/fe/recepcion/api/ecf`, xml, { Authorization: "Bearer falso" })).status, 401);

    const token = await getToken();
    const acuse = await readAcuse(await postXml(`${base}/fe/recepcion/api/ecf`, xml, { Authorization: `Bearer ${token}` }));
    assert.equal(acuse.estado, "0");
    assert.equal(acuse.motivo, null);
    assert.ok(acuse.xml.includes(`<RNCEmisor>${EMISOR_RNC}</RNCEmisor><RNCComprador>${TENANT_RNC}</RNCComprador><eNCF>E310000000001</eNCF>`));
    const saved = received.at(-1);
    assert.equal(saved.status, "received");
    assert.equal(saved.montoTotal, 118);
    assert.equal(saved.signatureValid, true);
    assert.ok(saved.acuse.xml.includes("<ARECF>"));
});

test("Recepción: duplicado (3), firma alterada (2), RNC comprador (4), especificación (1)", async () => {
    const token = await getToken();
    const auth = { Authorization: `Bearer ${token}` };

    const dup = await readAcuse(await postXml(`${base}/fe/recepcion/api/ecf`, await signedEcf(), auth));
    assert.deepEqual([dup.estado, dup.motivo], ["1", "3"]);

    const altered = (await signedEcf({ eNCF: "E310000000002" })).replace("<MontoTotal>118.00", "<MontoTotal>18.00");
    const sig = await readAcuse(await postXml(`${base}/fe/recepcion/api/ecf`, altered, auth));
    assert.deepEqual([sig.estado, sig.motivo], ["1", "2"]);

    const otherBuyer = await readAcuse(await postXml(`${base}/fe/recepcion/api/ecf`, await signedEcf({ eNCF: "E310000000003", rncComprador: "401007551" }), auth));
    assert.deepEqual([otherBuyer.estado, otherBuyer.motivo], ["1", "4"]);

    // Firmado correctamente pero sin un campo obligatorio del XSD.
    const noSpec = dgiiCert.sign((await signedEcf({ eNCF: "E310000000004" }))
        .replace(/<Signature[\s\S]*<\/Signature>/, "").replace(/<TipoPago>1<\/TipoPago>/, ""));
    const spec = await readAcuse(await postXml(`${base}/fe/recepcion/api/ecf`, noSpec, auth));
    assert.deepEqual([spec.estado, spec.motivo], ["1", "1"]);

    assert.equal((await postXml(`${base}/fe/recepcion/api/ecf`, "no es xml", auth)).status, 400);
});

test("Rutas: mayúsculas, recepción con tilde, campo distinto a xml y receptor desconocido", async () => {
    const token = await getToken();
    const auth = { Authorization: `Bearer ${token}` };
    const upper = await readAcuse(await postXml(`${base}/FE/Recepcion/API/ECF`, await signedEcf({ eNCF: "E310000000010" }), auth));
    assert.equal(upper.estado, "0");
    const accent = await readAcuse(await postXml(`${base}/fe/recepci%C3%B3n/api/ecf`, await signedEcf({ eNCF: "E310000000011" }), auth));
    assert.equal(accent.estado, "0");
    const otherField = await readAcuse(await postXml(`${base}/fe/recepcion/api/ecf`, await signedEcf({ eNCF: "E310000000012" }), auth, "archivo"));
    assert.equal(otherField.estado, "0");
    const unknown = await fetch(base.replace(KEY, "receptorQueNoExiste1") + "/fe/autenticacion/api/semilla");
    assert.equal(unknown.status, 404);
});

test("Aprobación comercial recibida: valida XSD, firma y RNC emisor", async () => {
    const token = await getToken();
    const auth = { Authorization: `Bearer ${token}` };
    const acecf = async (rncEmisor, signer = dgiiCert) => (await buildDgiiDocument({ schemaKey: "ACECF",
        data: acecfData({ rncEmisor, eNCF: "E310000000077", fechaEmision: "27-11-2026", montoTotal: "500.00",
            rncComprador: "401007551", aprobado: false, motivoRechazo: "Precio distinto", fechaHora: FIRMA }),
        sign: async (x) => signer.sign(x) })).signedXml;

    const ok = await postXml(`${base}/fe/aprobacioncomercial/api/ecf`, await acecf(TENANT_RNC), auth);
    assert.equal(ok.status, 200);
    assert.equal(approvals.at(-1).estado, "2");
    assert.equal(approvals.at(-1).motivoRechazo, "Precio distinto");
    assert.equal(issuedUpdate.filter["ecf.eNCF"], "E310000000077");
    assert.equal(issuedUpdate.update.$set.commercialApproval.estado, "2");

    assert.equal((await postXml(`${base}/fe/aprobacioncomercial/api/ecf`, await acecf(EMISOR_RNC), auth)).status, 400);
    const unsigned = (await acecf(TENANT_RNC)).replace(/<Signature[\s\S]*<\/Signature>/, "");
    assert.equal((await postXml(`${base}/fe/aprobacioncomercial/api/ecf`, unsigned, auth)).status, 400);
    assert.equal((await postXml(`${base}/fe/aprobacioncomercial/api/ecf`, await acecf(TENANT_RNC))).status, 401);
});

test("Administración: URL para la DGII y aprobación comercial firmada", async () => {
    const admin = require("../controllers/ecfReceptorAdminController");
    const req = { get: (h) => ({ host: "api.ejemplo.do", "x-forwarded-proto": "https" })[h.toLowerCase()] };
    const view = admin._test.receptorView(req, profile);
    assert.equal(view.urls.recepcion, `https://api.ejemplo.do/fe/${KEY}/fe/recepcion/api/ecf`);
    assert.equal(view.urls.aprobacionComercial, `https://api.ejemplo.do/fe/${KEY}/fe/aprobacioncomercial/api/ecf`);
    assert.equal(view.urls.autenticacion, `https://api.ejemplo.do/fe/${KEY}/fe/autenticacion/api/semilla`);

    const doc = { _id: "r1", tenantId: "T1", status: "received", rncEmisor: EMISOR_RNC, eNCF: "E310000000001",
        fechaEmision: "27-11-2026", montoTotal: 118, commercial: { status: "pending" }, save: async function save() { this.saved = true; } };
    ReceivedEcf.findOne = async () => doc;
    TenantEcfProfile.findOne = async () => profile;
    let status = 0; let body = null;
    const res = { status(c) { status = c; return this; }, json(b) { body = b; if (!status) status = 200; return this; } };
    await admin.decideCommercial({ params: { id: "64b000000000000000000001" }, body: { approve: true }, scope: { tenantId: "T1" }, user: { _id: "u1" } }, res, (e) => { throw e; });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(doc.commercial.status, "approved");
    assert.ok(doc.saved);
    assert.equal((await validateAgainstSchema({ xml: doc.commercial.acecfXml, format: "ACECF", stage: "signed" })).valid, true);
    assert.ok(doc.commercial.acecfXml.includes(`<RNCEmisor>${EMISOR_RNC}</RNCEmisor><eNCF>E310000000001</eNCF><FechaEmision>27-11-2026</FechaEmision><MontoTotal>118.00</MontoTotal><RNCComprador>${TENANT_RNC}</RNCComprador><Estado>1</Estado>`));

    status = 0;
    await admin.decideCommercial({ params: { id: "64b000000000000000000001" }, body: { approve: false }, scope: { tenantId: "T1" } }, res, (e) => { throw e; });
    assert.equal(body.code, "REJECTION_REASON_REQUIRED");
});
