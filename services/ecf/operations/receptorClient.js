"use strict";

// Comunicación emisor -> receptor electrónico (Descripción Técnica DGII):
// el restaurante envía sus e-CF aceptados a compradores que son receptores
// electrónicos, y sus aprobaciones comerciales a los emisores, usando las URL
// del directorio de la DGII. La autenticación es la misma semilla firmada.
const axios = require("axios");
const FormData = require("form-data");
const { signEcfXml } = require("../signer/signerRouter");

const TIMEOUT_MS = Number(process.env.ECF_RECEPTOR_CLIENT_TIMEOUT_MS || 30000);
const PATHS = Object.freeze({
    seed: "/fe/autenticacion/api/semilla",
    validate: "/fe/autenticacion/api/validacioncertificado",
    reception: "/fe/recepcion/api/ecf",
    approval: "/fe/aprobacioncomercial/api/ecf",
});

function clientError(code, extra = {}) {
    const err = new Error(code);
    err.code = code;
    Object.assign(err, extra);
    return err;
}

// Solo HTTPS: las URL vienen del directorio de la DGII y deben ser públicas.
function serviceUrl(base, path) {
    const raw = String(base || "").trim();
    if (!raw) return null;
    let url;
    try {
        url = new URL(raw);
    } catch {
        throw clientError("RECEPTOR_URL_INVALID");
    }
    if (url.protocol !== "https:" && process.env.ECF_RECEPTOR_ALLOW_HTTP !== "true") {
        throw clientError("RECEPTOR_URL_NOT_HTTPS");
    }
    // El directorio puede traer la dirección base o la URL completa de un servicio:
    // se quita cualquier ruta estándar conocida y se agrega la que corresponde.
    let clean = raw.replace(/\/+$/, "");
    for (const known of Object.values(PATHS)) {
        if (clean.toLowerCase().endsWith(known)) {
            clean = clean.slice(0, -known.length);
            break;
        }
    }
    return `${clean}${path}`;
}

function xmlForm(xml, fileName) {
    const form = new FormData();
    form.append("xml", Buffer.from(String(xml), "utf8"), { filename: fileName || "documento.xml", contentType: "text/xml" });
    return form;
}

function readTagText(xml, tag) {
    const match = String(xml || "").match(new RegExp(`<(?:[\\w.-]+:)?${tag}[^>]*>([^<]*)<`, "i"));
    return match ? match[1].trim() : null;
}

function tokenFrom(data) {
    if (data && typeof data === "object") return data.token || data.Token || null;
    const text = String(data || "").trim();
    if (text.startsWith("{")) {
        try { return JSON.parse(text).token || null; } catch { return null; }
    }
    return readTagText(text, "token");
}

/** Obtiene un token del receptor. Devuelve null si el receptor no publica autenticación. */
async function authenticate({ authBase, profile, http = axios, sign = signEcfXml }) {
    if (!authBase) return null;
    const seedRes = await http.get(serviceUrl(authBase, PATHS.seed), {
        headers: { accept: "*/*" }, responseType: "text", timeout: TIMEOUT_MS, validateStatus: () => true,
    });
    if (seedRes.status < 200 || seedRes.status >= 300 || !seedRes.data) {
        throw clientError("RECEPTOR_SEED_FAILED", { httpStatus: seedRes.status });
    }
    const { signedXml } = await sign({ xml: String(seedRes.data), profile });
    const form = xmlForm(signedXml, "semilla_firmada.xml");
    const valRes = await http.post(serviceUrl(authBase, PATHS.validate), form, {
        headers: { accept: "application/json", ...form.getHeaders() }, timeout: TIMEOUT_MS, validateStatus: () => true,
    });
    const token = valRes.status >= 200 && valRes.status < 300 ? tokenFrom(valRes.data) : null;
    if (!token) throw clientError("RECEPTOR_AUTH_FAILED", { httpStatus: valRes.status });
    return token;
}

/**
 * Envía un e-CF firmado al receptor y devuelve su acuse de recibo.
 * @returns {{ httpStatus, acuseXml, estado, codigo }}
 */
async function sendEcfToReceptor({ entry, profile, signedXml, fileName, http = axios, sign = signEcfXml }) {
    const target = serviceUrl(entry?.urlRecepcion, PATHS.reception);
    if (!target) throw clientError("RECEPTOR_URL_MISSING");
    const token = await authenticate({ authBase: entry.urlOpcional, profile, http, sign });
    const form = xmlForm(signedXml, fileName);
    const res = await http.post(target, form, {
        headers: { accept: "*/*", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...form.getHeaders() },
        responseType: "text", timeout: TIMEOUT_MS, validateStatus: () => true,
    });
    if (res.status < 200 || res.status >= 300) {
        throw clientError("RECEPTOR_RECEPTION_FAILED", { httpStatus: res.status });
    }
    const acuseXml = String(res.data || "");
    const estado = readTagText(acuseXml, "Estado");
    if (estado === null) throw clientError("RECEPTOR_ACUSE_INVALID", { httpStatus: res.status });
    return { httpStatus: res.status, acuseXml, estado, codigo: readTagText(acuseXml, "CodigoMotivoNoRecibido") };
}

/** Envía una aprobación o rechazo comercial (ACECF) firmado al emisor del e-CF. */
async function sendApprovalToIssuer({ entry, profile, signedXml, fileName, http = axios, sign = signEcfXml }) {
    const target = serviceUrl(entry?.urlAceptacion, PATHS.approval);
    if (!target) throw clientError("ISSUER_APPROVAL_URL_MISSING");
    const token = await authenticate({ authBase: entry.urlOpcional, profile, http, sign });
    const form = xmlForm(signedXml, fileName);
    const res = await http.post(target, form, {
        headers: { accept: "*/*", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...form.getHeaders() },
        timeout: TIMEOUT_MS, validateStatus: () => true,
    });
    if (res.status < 200 || res.status >= 300) {
        throw clientError("ISSUER_APPROVAL_FAILED", { httpStatus: res.status });
    }
    return { httpStatus: res.status };
}

module.exports = { serviceUrl, authenticate, sendEcfToReceptor, sendApprovalToIssuer, PATHS };
