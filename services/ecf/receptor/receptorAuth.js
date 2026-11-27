"use strict";

// Autenticación de los servicios públicos del receptor (Descripción Técnica DGII):
//   1) GET  .../fe/autenticacion/api/semilla               -> XML SemillaModel
//   2) POST .../fe/autenticacion/api/validacioncertificado -> token (JSON o XML)
//   3) Recepción y aprobación comercial usan "Authorization: Bearer <token>".
// La semilla es de un solo uso y vence en pocos minutos. El token es firmado
// (HMAC) y no se guarda: incluye el receptor y su vencimiento.
const crypto = require("node:crypto");
const EcfReceptorSeed = require("../../../models/ecfReceptorSeedModel");
const { verifyEnvelopedSignature, parseXml, readTag } = require("./xmlSignatureVerifier");

const SEED_TTL_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = 60 * 60 * 1000;

function authError(code, statusCode = 401) {
    const err = new Error(code);
    err.code = code;
    err.statusCode = statusCode;
    return err;
}

function tokenSecret() {
    const explicit = process.env.ECF_RECEPTOR_TOKEN_SECRET;
    const base = explicit || process.env.ECF_FIELD_SECRET || process.env.JWT_SECRET;
    if (!base) throw authError("RECEPTOR_TOKEN_SECRET_NOT_CONFIGURED", 503);
    // Clave derivada: no reutiliza tal cual el secreto de otros usos.
    return crypto.createHash("sha256").update(`deleonsoft:ecf-receptor-token:v1:${base}`).digest();
}

const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const b64url = (buf) => Buffer.from(buf).toString("base64url");

// Fecha ISO con la zona de República Dominicana (-04:00), como en los ejemplos DGII.
function isoDO(date = new Date()) {
    const local = new Date(date.getTime() - 4 * 3600 * 1000);
    return `${local.toISOString().replace("Z", "")}-04:00`;
}

async function issueSeed(receptorKey, { now = new Date() } = {}) {
    const valor = crypto.randomBytes(48).toString("base64");
    await EcfReceptorSeed.create({
        receptorKey,
        valueHash: sha256(valor),
        expiresAt: new Date(now.getTime() + SEED_TTL_MS),
    });
    const fecha = isoDO(now);
    const xml = `<?xml version="1.0" encoding="utf-8"?><SemillaModel xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><valor>${valor}</valor><fecha>${fecha}</fecha></SemillaModel>`;
    return { xml, valor, fecha };
}

function signToken(payload) {
    const body = b64url(JSON.stringify(payload));
    const sig = b64url(crypto.createHmac("sha256", tokenSecret()).update(`v1.${body}`).digest());
    return `v1.${body}.${sig}`;
}

function verifyToken(token, receptorKey, { now = Date.now() } = {}) {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return null;
    const expected = crypto.createHmac("sha256", tokenSecret()).update(`v1.${parts[1]}`).digest();
    const given = Buffer.from(parts[2], "base64url");
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    let payload;
    try {
        payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
        return null;
    }
    if (payload?.k !== receptorKey || !Number.isFinite(payload?.exp) || payload.exp <= now) return null;
    return payload;
}

/**
 * Valida la semilla firmada y entrega un token.
 * @returns {{ token, expira, expedido }}
 */
async function validateSignedSeed(receptorKey, signedXml, { now = new Date() } = {}) {
    const doc = parseXml(signedXml);
    if (doc.documentElement.localName.toLowerCase() !== "semillamodel") throw authError("SEED_FORMAT_INVALID", 400);

    const signature = verifyEnvelopedSignature(signedXml, { now });
    if (!signature.valid) throw authError(signature.reason || "SEED_SIGNATURE_INVALID");

    const valor = readTag(doc, "valor");
    if (!valor) throw authError("SEED_VALUE_MISSING", 400);

    // Un solo uso: se marca como usada en la misma operación que la encuentra.
    const seed = await EcfReceptorSeed.findOneAndUpdate(
        { receptorKey, valueHash: sha256(valor), usedAt: null, expiresAt: { $gt: now } },
        { $set: { usedAt: now } },
        { new: true }
    );
    if (!seed) throw authError("SEED_NOT_FOUND_OR_EXPIRED");

    const expedido = now;
    const expira = new Date(now.getTime() + TOKEN_TTL_MS);
    const token = signToken({
        k: receptorKey,
        iat: expedido.getTime(),
        exp: expira.getTime(),
        sub: signature.certificate?.subject || null,
        jti: crypto.randomBytes(8).toString("hex"),
    });
    return { token, expira: expira.toISOString(), expedido: expedido.toISOString() };
}

function bearerFrom(req) {
    const header = String(req.get?.("authorization") || req.headers?.authorization || "");
    const match = header.match(/^bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
}

module.exports = {
    issueSeed,
    validateSignedSeed,
    verifyToken,
    bearerFrom,
    isoDO,
    SEED_TTL_MS,
    TOKEN_TTL_MS,
};
