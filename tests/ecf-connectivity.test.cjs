"use strict";
// Pruebas de firma (A) y de comunicación entre dos negocios (B) sin la DGII.
process.env.ECF_XSD_MODE = "enforce";
process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test";
process.env.ECF_FIELD_SECRET ||= "0123456789abcdef0123456789abcdef";
process.env.ECF_RECEPTOR_ALLOW_HTTP = "true"; // solo para el servidor local de la prueba

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const forge = require("node-forge");
const { signXmlWithPem } = require("../services/ecf/signer/realSigner");
const { encryptField } = require("../services/ecf/helpers/encryptField");

function makeCert(cn, { daysValid = 30, start = new Date(Date.now() - 864e5) } = {}) {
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
    const p12 = (password) => Buffer.from(forge.asn1.toDer(
        forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: "3des" })).getBytes(), "binary");
    return { sign: (xml) => signXmlWithPem({ xml, privateKeyPem, certificatePem }), p12 };
}

const certA = makeCert("Restaurante A Test Cert");
const certB = makeCert("Restaurante B Test Cert");
const RNC_A = "40229447987";
const RNC_B = "131234567";
const KEY_A = "claveReceptorA_123456";
const KEY_B = "claveReceptorB_123456";
const profileA = { _id: "pA", tenantId: "TA", environment: "internal_sandbox",
    issuer: { rnc: RNC_A, legalName: "QA Restaurante A", taxAddress: "Calle 1" },
    certificate: { bucket: "b", path: "tenant_TA/cert.p12", passwordEncrypted: encryptField("clave-A"), fileName: "a.p12" },
    receptor: { enabled: true, publicKey: KEY_A, requireAuth: true } };
const profileB = { _id: "pB", tenantId: "TB", environment: "internal_sandbox",
    issuer: { rnc: RNC_B, legalName: "QA Restaurante B", taxAddress: "Calle 2" },
    certificate: { bucket: "b", path: "tenant_TB/cert.p12", passwordEncrypted: encryptField("clave-B"), fileName: "b.p12" },
    receptor: { enabled: true, publicKey: KEY_B, requireAuth: true } };

// Firma real con el certificado de cada negocio (reemplaza la descarga del .p12).
const signerRouter = require("../services/ecf/signer/signerRouter");
const signFor = async ({ xml, profile }) => ({ signedXml: (profile.tenantId === "TA" ? certA : certB).sign(xml) });
signerRouter.signEcfXml = signFor;

// ---- Modelos en memoria para los receptores de A y B ----
const TenantEcfProfile = require("../models/tenantEcfProfileModel");
const EcfReceptorSeed = require("../models/ecfReceptorSeedModel");
const ReceivedEcf = require("../models/receivedEcfModel");
const ReceivedCommercialApproval = require("../models/receivedCommercialApprovalModel");
const ElectronicTaxDocument = require("../models/electronicTaxDocumentModel");
const seeds = [];
const received = [];
const approvals = [];
TenantEcfProfile.findOne = async (f) => [profileA, profileB].find((p) => p.receptor.publicKey === f["receptor.publicKey"] && f["receptor.enabled"] === true) || null;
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
ReceivedEcf.updateOne = async (f, u) => { const r = received.find((x) => x._id === f._id); Object.assign(r, { acuse: { xml: u.$set["acuse.xml"] } }); };
ReceivedCommercialApproval.create = async (doc) => { approvals.push(doc); return doc; };
ElectronicTaxDocument.findOneAndUpdate = () => ({ select: () => ({ lean: async () => null }) });

const connectivity = require("../services/ecf/operations/ecfConnectivityTest");
const realClient = require("../services/ecf/operations/receptorClient");

let server;
let local;
before(async () => {
    const app = express();
    app.use("/fe", require("../routes/ecfReceptorRoute"));
    app.use((err, req, res, _next) => res.status(500).json({ error: String(err?.message || err) }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    local = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

// La URL "pública" de la prueba se dirige al servidor local.
const publicLookup = async () => [{ address: "93.184.216.34" }];
function clientTo(key) {
    const base = `${local}/fe/${key}`;
    return {
        sendEcfToReceptor: (args) => realClient.sendEcfToReceptor({ ...args, entry: { urlRecepcion: base, urlOpcional: base } }),
        sendApprovalToIssuer: (args) => realClient.sendApprovalToIssuer({ ...args, entry: { urlAceptacion: base, urlOpcional: base } }),
    };
}

test("A. Prueba de firma: descarga, abre, firma, verifica y valida XSD", async () => {
    const storage = () => ({ from: () => ({ download: async () => ({ data: certA.p12("clave-A"), error: null }) }) });
    const out = await connectivity.runSignatureTest({ profile: profileA, deps: { storage } });
    assert.equal(out.ok, true, JSON.stringify(out.steps));
    assert.deepEqual(out.steps.map((s) => s.key), ["configured", "password", "download", "open", "build", "sign", "verify", "xsd"]);
    assert.equal(out.certificate.subject, "Restaurante A Test Cert");
    assert.match(out.sampleXml, /PRUEBA DE CONEXION - SIN VALOR FISCAL/);
});

test("A. Prueba de firma: indica el paso que falla y no sigue", async () => {
    const failing = () => ({ from: () => ({ download: async () => ({ data: null, error: { message: "fetch failed" } }) }) });
    const out = await connectivity.runSignatureTest({ profile: profileA, deps: { storage: failing } });
    assert.equal(out.ok, false);
    const download = out.steps.find((s) => s.key === "download");
    assert.equal(download.ok, false);
    assert.match(download.error, /CERTIFICATE_DOWNLOAD_FAILED: fetch failed/);
    assert.ok(out.steps.filter((s) => s.skipped).length >= 4);

    const wrongPassword = () => ({ from: () => ({ download: async () => ({ data: certA.p12("otra-clave"), error: null }) }) });
    const out2 = await connectivity.runSignatureTest({ profile: profileA, deps: { storage: wrongPassword } });
    assert.equal(out2.steps.find((s) => s.key === "open").ok, false);

    const noCert = await connectivity.runSignatureTest({ profile: { ...profileA, certificate: {} } });
    assert.equal(noCert.steps[0].ok, false);
    assert.equal(noCert.steps[0].error, "ECF_CERTIFICATE_NOT_CONFIGURED");
});

test("B. Direcciones: solo HTTPS y públicas", async () => {
    await assert.rejects(connectivity.assertPublicHttpsUrl("http://ejemplo.com/fe/x", { lookup: publicLookup }), /TEST_URL_NOT_HTTPS/);
    await assert.rejects(connectivity.assertPublicHttpsUrl("https://localhost/fe/x"), /TEST_URL_NOT_PUBLIC/);
    await assert.rejects(connectivity.assertPublicHttpsUrl("https://10.0.0.5/fe/x"), /TEST_URL_NOT_PUBLIC/);
    await assert.rejects(connectivity.assertPublicHttpsUrl("https://interno.com/fe/x", { lookup: async () => [{ address: "192.168.1.4" }] }), /TEST_URL_NOT_PUBLIC/);
    assert.equal(await connectivity.assertPublicHttpsUrl("https://ecf.deleonsoftrcm.com/fe/abc/", { lookup: publicLookup }), "https://ecf.deleonsoftrcm.com/fe/abc");
    assert.equal(connectivity.isPrivateAddress("::ffff:127.0.0.1"), true);
});

test("B. A envía un e-CF firmado al receptor de B y B lo aprueba de vuelta a A", async () => {
    // A -> B: semilla, token, recepción y acuse firmado por B.
    const sent = await connectivity.runReceptorSendTest({
        profile: profileA, targetBaseUrl: `https://ecf.deleonsoftrcm.com/fe/${KEY_B}`, buyerRnc: RNC_B, buyerName: "QA Restaurante B",
        deps: { lookup: publicLookup, signEcfXml: signFor, receptorClient: clientTo(KEY_B) },
    });
    assert.equal(sent.ok, true, JSON.stringify(sent.steps));
    assert.deepEqual(sent.acuse, { estado: "0", codigo: null });
    const atB = received.find((r) => r.tenantId === "TB" && r.eNCF === sent.eNCF);
    assert.ok(atB, "B guardó el e-CF recibido");
    assert.equal(atB.status, "received");
    assert.equal(atB.rncEmisor, RNC_A);

    // B decide y envía la aprobación comercial firmada a A.
    const decided = { ...atB, commercial: { status: "approved" } };
    const approved = await connectivity.runApprovalSendTest({
        profile: profileB, received: decided, targetBaseUrl: `https://ecf.deleonsoftrcm.com/fe/${KEY_A}`,
        deps: { lookup: publicLookup, signEcfXml: signFor, receptorClient: clientTo(KEY_A) },
    });
    assert.equal(approved.ok, true, JSON.stringify(approved.steps));
    const atA = approvals.find((a) => a.tenantId === "TA" && a.eNCF === sent.eNCF);
    assert.ok(atA, "A recibió la aprobación comercial");
    assert.equal(atA.estado, "1");
    assert.equal(atA.signatureValid, true);
});

test("B. Reglas: solo sandbox/TesteCF, RNC válido y decisión previa", async () => {
    await assert.rejects(connectivity.runReceptorSendTest({ profile: { ...profileA, environment: "dgii_production" }, targetBaseUrl: "https://x.com", buyerRnc: RNC_B }), /TEST_ONLY_IN_SANDBOX_OR_TESTECF/);
    await assert.rejects(connectivity.runReceptorSendTest({ profile: profileA, targetBaseUrl: "https://x.com", buyerRnc: "123" }), /TEST_BUYER_RNC_INVALID/);
    await assert.rejects(connectivity.runApprovalSendTest({ profile: profileB, received: { status: "received", commercial: { status: "pending" } }, targetBaseUrl: "https://x.com" }), /COMMERCIAL_DECISION_REQUIRED/);

    // Si el receptor responde que no lo recibió (RNC del comprador no es el suyo), se informa el motivo.
    const wrongBuyer = await connectivity.runReceptorSendTest({
        profile: profileA, targetBaseUrl: `https://ecf.deleonsoftrcm.com/fe/${KEY_B}`, buyerRnc: "101672919",
        deps: { lookup: publicLookup, signEcfXml: signFor, receptorClient: clientTo(KEY_B) },
    });
    assert.equal(wrongBuyer.ok, false);
    assert.match(wrongBuyer.steps.find((s) => s.key === "acuse").error, /ACUSE_NO_RECIBIDO_MOTIVO_4/);
});
