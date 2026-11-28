"use strict";

// Pruebas de firma y de comunicación SIN la DGII (sirven con certificados de prueba):
//  A. runSignatureTest: descarga el certificado, lo abre, firma un e-CF de muestra,
//     verifica la firma y la valida contra el XSD de la DGII. Reporta cada paso.
//  B. runReceptorSendTest: firma un e-CF de muestra y lo envía a las URL de un
//     receptor electrónico (semilla -> token -> recepción -> acuse ARECF firmado).
//     runApprovalSendTest: envía una aprobación/rechazo comercial (ACECF) firmada
//     a las URL de aprobación del emisor.
// Los documentos de muestra dicen "PRUEBA DE CONEXION - SIN VALOR FISCAL" y no se
// guardan como e-CF del negocio ni usan secuencias reales.
const dns = require("node:dns").promises;
const net = require("node:net");

const { generateEcfXml } = require("../xmlBuilder");
const { formatDateTimeDO } = require("../xmlBuilder");
const { buildDgiiDocument, acecfData } = require("../generic/ecfDocumentPipeline");
const { validateAgainstSchema } = require("../ecfXsdValidator");
const { verifyEnvelopedSignature } = require("../receptor/xmlSignatureVerifier");
const receptorClient = require("./receptorClient");

// Solo con certificados de práctica: nunca enviar documentos de muestra firmados
// con el certificado de certificación o de producción a terceros.
const SEND_TEST_ENVIRONMENTS = new Set(["internal_sandbox", "dgii_pre_certification"]);
const SAMPLE_ITEM = "PRUEBA DE CONEXION - SIN VALOR FISCAL";
const onlyDigits = (v) => String(v ?? "").replace(/\D/g, "");

function testError(code, statusCode = 400, details) {
    const err = new Error(code);
    err.code = code;
    err.statusCode = statusCode;
    if (details) err.details = details;
    return err;
}

// Ejecuta un paso y registra el resultado; si falla, los siguientes no se ejecutan.
function createRunner() {
    const steps = [];
    let failed = false;
    async function step(key, label, fn) {
        if (failed) {
            steps.push({ key, label, ok: null, skipped: true });
            return undefined;
        }
        const started = Date.now();
        try {
            const out = await fn();
            steps.push({ key, label, ok: true, ms: Date.now() - started, detail: out?.detail || null });
            return out?.value;
        } catch (error) {
            failed = true;
            steps.push({
                key, label, ok: false, ms: Date.now() - started,
                error: String(error?.code || error?.message || error).slice(0, 300),
                httpStatus: error?.httpStatus || null,
            });
            return undefined;
        }
    }
    return { steps, step, failed: () => failed };
}

// e-CF de muestra (E31 con comprador o E32), con secuencia que no es del negocio.
function buildSampleEcf({ profile, buyerRnc = null, buyerName = null, now = new Date() }) {
    const type = buyerRnc ? "31" : "32";
    const tail = String(now.getTime()).slice(-9);
    const eNCF = `E${type}9${tail}`;
    const nextYear = now.getUTCFullYear() + 1;
    const sampleProfile = {
        environment: profile.environment,
        issuer: profile.issuer,
        documentTypes: { e31: { validUntil: `${nextYear}-12-31` }, e32: { validUntil: `${nextYear}-12-31` } },
    };
    const order = {
        _id: "sample",
        invoicedAt: now,
        paymentMethod: "Efectivo",
        items: [{
            name: SAMPLE_ITEM, quantity: 1, unitPrice: 100, price: 100, taxAmount: 18,
            taxSnapshot: { code: "ITBIS", name: "ITBIS 18%", ratePercent: 18, includedInPrice: false, taxableBase: 100, amount: 18 },
        }],
        bills: { subtotal: 100, discount: 0, tax: 18, deliveryFee: 0, deliveryTaxAmount: 0, serviceChargeTotal: 0, totalWithTax: 118 },
        customerDetails: buyerRnc ? { rnc: buyerRnc, name: buyerName || "Comprador de prueba" } : {},
    };
    const xml = generateEcfXml({ profile: sampleProfile, order, documentType: type, sequenceNumber: 1, eNCF });
    return { type, eNCF, xml };
}

// Solo HTTPS y direcciones públicas (evita que el servidor llame a su red interna).
async function assertPublicHttpsUrl(raw, { lookup = dns.lookup } = {}) {
    let url;
    try {
        url = new URL(String(raw || "").trim());
    } catch {
        throw testError("TEST_URL_INVALID");
    }
    if (url.protocol !== "https:") throw testError("TEST_URL_NOT_HTTPS");
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
        throw testError("TEST_URL_NOT_PUBLIC");
    }
    const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => {
        throw testError("TEST_URL_DNS_FAILED");
    });
    for (const { address } of addresses) {
        if (isPrivateAddress(address)) throw testError("TEST_URL_NOT_PUBLIC");
    }
    return url.toString().replace(/\/+$/, "");
}

function isPrivateAddress(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split(".").map(Number);
        return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    const v6 = ip.toLowerCase();
    if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
    return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

function requireCertificate(profile) {
    const c = profile?.certificate || {};
    if (!c.bucket || !c.path || !c.passwordEncrypted) throw testError("ECF_CERTIFICATE_NOT_CONFIGURED", 409);
}

/** A. Prueba de firma paso a paso con el certificado del negocio. */
async function runSignatureTest({ profile, deps = {} }) {
    const signer = deps.signer || require("../signer/realSigner");
    const { decryptField } = deps.crypto || require("../helpers/encryptField");
    const storage = deps.storage || (() => require("../../../config/supabaseClient").supabase.storage);
    const validateXsd = deps.validateAgainstSchema || validateAgainstSchema;
    const now = deps.now || new Date();
    const { steps, step } = createRunner();
    let certificate = null;

    await step("configured", "Certificado configurado", async () => {
        requireCertificate(profile);
        return { detail: profile.certificate.fileName || null };
    });
    const password = await step("password", "Contraseña del certificado", async () => {
        const value = decryptField(profile.certificate.passwordEncrypted);
        if (!value) throw testError("ECF_CERTIFICATE_PASSWORD_DECRYPT_FAILED");
        return { value };
    });
    const p12Buffer = await step("download", "Descarga del certificado", async () => {
        const { data, error } = await storage().from(profile.certificate.bucket).download(profile.certificate.path);
        if (error) throw testError(`CERTIFICATE_DOWNLOAD_FAILED: ${error.message || error}`);
        const buffer = await signer.bufferFromSupabaseDownload(data);
        return { value: buffer, detail: `${buffer.length} bytes` };
    });
    const keys = await step("open", "Abrir el certificado con su contraseña", async () => {
        const out = signer.extractPrivateKeyAndCertificateFromP12({ p12Buffer, password });
        const info = out.certificateInfo || {};
        const validTo = info.validTo ? new Date(info.validTo) : null;
        certificate = {
            subject: info.subject?.commonName || info.subject?.CN || null,
            issuer: info.issuer?.commonName || info.issuer?.CN || null,
            validTo,
        };
        if (validTo && validTo < now) throw testError("ECF_CERTIFICATE_EXPIRED");
        return { value: out, detail: [certificate.subject, validTo ? `vence ${validTo.toISOString().slice(0, 10)}` : null].filter(Boolean).join(" · ") };
    });
    const sample = await step("build", "Armar e-CF de muestra", async () => {
        const out = buildSampleEcf({ profile, now });
        return { value: out, detail: `${out.eNCF} (muestra, sin valor fiscal)` };
    });
    const signedXml = await step("sign", "Firmar el e-CF", async () => {
        const xml = signer.signXmlWithPem({ xml: sample.xml, privateKeyPem: keys.privateKeyPem, certificatePem: keys.certificatePem });
        const code = (String(xml).match(/<SignatureValue>([^<]{6})/) || [])[1] || null;
        return { value: xml, detail: code ? `Código de seguridad ${code}` : null };
    });
    await step("verify", "Verificar la firma digital", async () => {
        const result = verifyEnvelopedSignature(signedXml, { now });
        if (!result.valid) throw testError(result.reason || "SIGNATURE_INVALID");
        return { detail: "Firma válida (RSA-SHA256, documento completo)" };
    });
    await step("xsd", "Validar contra el formato oficial DGII (XSD)", async () => {
        const result = await validateXsd({ xml: signedXml, format: sample.type, stage: "signed" });
        if (!result.valid) throw testError("ECF_XSD_VALIDATION_FAILED", 422, result.errors);
        return { detail: `Formato e-CF ${sample.type} correcto` };
    });

    const ok = steps.every((s) => s.ok === true);
    return { ok, steps, certificate, sampleXml: ok ? signedXml : null };
}

/** B1. Envía un e-CF de muestra firmado al receptor de otro negocio. */
async function runReceptorSendTest({ profile, targetBaseUrl, buyerRnc, buyerName, deps = {} }) {
    if (!SEND_TEST_ENVIRONMENTS.has(profile?.environment)) throw testError("TEST_ONLY_IN_SANDBOX_OR_TESTECF", 409);
    const rnc = onlyDigits(buyerRnc);
    if (!/^(\d{9}|\d{11})$/.test(rnc)) throw testError("TEST_BUYER_RNC_INVALID");
    const sign = deps.signEcfXml || require("../signer/signerRouter").signEcfXml;
    const client = deps.receptorClient || receptorClient;
    const validateXsd = deps.validateAgainstSchema || validateAgainstSchema;
    const now = deps.now || new Date();
    const { steps, step } = createRunner();
    let acuse = null;

    const base = await step("url", "Dirección del receptor", async () => {
        const value = await assertPublicHttpsUrl(targetBaseUrl, deps);
        return { value, detail: value };
    });
    const sample = await step("build", "Armar e-CF de muestra (E31)", async () => {
        requireCertificate(profile);
        const out = buildSampleEcf({ profile, buyerRnc: rnc, buyerName, now });
        return { value: out, detail: `${out.eNCF} para RNC ${rnc}` };
    });
    const signedXml = await step("sign", "Firmar con el certificado del negocio", async () => {
        const { signedXml: value } = await sign({ xml: sample.xml, profile });
        const result = await validateXsd({ xml: value, format: "31", stage: "signed" });
        if (!result.valid) throw testError("ECF_XSD_VALIDATION_FAILED", 422, result.errors);
        return { value };
    });
    await step("send", "Autenticarse y enviar al receptor (semilla, token y recepción)", async () => {
        const fileName = `${onlyDigits(profile.issuer?.rnc)}${sample.eNCF}.xml`;
        acuse = await client.sendEcfToReceptor({ entry: { urlRecepcion: base, urlOpcional: base }, profile, signedXml, fileName });
        return { detail: `HTTP ${acuse.httpStatus}` };
    });
    await step("acuse", "Acuse de recibo (ARECF) firmado por el receptor", async () => {
        const signature = verifyEnvelopedSignature(acuse.acuseXml, { now });
        if (!signature.valid) throw testError(`ACUSE_${signature.reason || "SIGNATURE_INVALID"}`);
        const recibido = acuse.estado === "0";
        if (!recibido) throw testError(`ACUSE_NO_RECIBIDO_MOTIVO_${acuse.codigo || "?"}`);
        return { detail: `Recibido (Estado 0) · firmado por ${signature.certificate?.subject?.split("\n").find((l) => l.startsWith("CN="))?.slice(3) || "el receptor"}` };
    });

    const ok = steps.every((s) => s.ok === true);
    return { ok, steps, eNCF: sample?.eNCF || null, acuse: acuse ? { estado: acuse.estado, codigo: acuse.codigo } : null };
}

/** B2. Envía la aprobación o rechazo comercial (ACECF) de un e-CF recibido a su emisor. */
async function runApprovalSendTest({ profile, received, targetBaseUrl, deps = {} }) {
    if (!SEND_TEST_ENVIRONMENTS.has(profile?.environment)) throw testError("TEST_ONLY_IN_SANDBOX_OR_TESTECF", 409);
    if (received?.status !== "received") throw testError("ECF_NOT_RECEIVED", 409);
    const decision = received.commercial?.status;
    if (decision !== "approved" && decision !== "rejected") throw testError("COMMERCIAL_DECISION_REQUIRED", 409);
    const sign = deps.signEcfXml || require("../signer/signerRouter").signEcfXml;
    const client = deps.receptorClient || receptorClient;
    const build = deps.buildDgiiDocument || buildDgiiDocument;
    const now = deps.now || new Date();
    const { steps, step } = createRunner();

    const base = await step("url", "Dirección de aprobación comercial del emisor", async () => {
        const value = await assertPublicHttpsUrl(targetBaseUrl, deps);
        return { value, detail: value };
    });
    const signedXml = await step("sign", "Firmar la aprobación comercial (ACECF)", async () => {
        requireCertificate(profile);
        const built = await build({
            schemaKey: "ACECF",
            data: acecfData({
                rncEmisor: received.rncEmisor,
                eNCF: received.eNCF,
                fechaEmision: received.fechaEmision,
                montoTotal: Number(received.montoTotal || 0).toFixed(2),
                rncComprador: onlyDigits(profile.issuer?.rnc),
                aprobado: decision === "approved",
                motivoRechazo: decision === "rejected" ? (received.commercial.reason || "Rechazo de prueba") : undefined,
                fechaHora: formatDateTimeDO(now),
            }),
            sign: async (xml) => (await sign({ xml, profile })).signedXml,
        });
        return { value: built.signedXml, detail: decision === "approved" ? "Aprobado" : "Rechazado" };
    });
    await step("send", "Autenticarse y enviar al emisor", async () => {
        const res = await client.sendApprovalToIssuer({
            entry: { urlAceptacion: base, urlOpcional: base }, profile, signedXml,
            fileName: `${onlyDigits(profile.issuer?.rnc)}${received.eNCF}.xml`,
        });
        return { detail: `HTTP ${res.httpStatus}: el emisor la recibió` };
    });

    const ok = steps.every((s) => s.ok === true);
    return { ok, steps, eNCF: received.eNCF, decision };
}

module.exports = {
    runSignatureTest, runReceptorSendTest, runApprovalSendTest,
    buildSampleEcf, assertPublicHttpsUrl, isPrivateAddress, SAMPLE_ITEM,
};
