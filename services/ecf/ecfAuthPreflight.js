"use strict";
// Autenticación previa con la DGII ANTES de cobrar o de reservar un e-NCF.
//
// Si la DGII RECHAZA el certificado (por ejemplo: "El RNC ... del certificado no
// está delegado para realizar transacciones"), ninguna factura podrá salir: es
// mejor no cobrar la orden ni gastar un número e-NCF, y decirle al usuario qué
// pasa. Si la DGII simplemente NO RESPONDE (caída, red, 5xx, timeout), se sigue
// con el flujo normal de contingencia/recuperación, para no detener las ventas.
// El token obtenido queda en caché y lo reutiliza el envío del e-CF.
const { getEcfGateway } = require("./gateways/gatewayFactory");

const REJECTED_HTTP = /^DGII_VALIDATE_SEED_FAILED_HTTP_(4\d\d)\b/;

function classifyAuthError(error) {
    const message = String(error?.message || "");
    const match = message.match(REJECTED_HTTP);
    if (match && !["408", "429"].includes(match[1])) return "rejected";
    return "unavailable";
}

function dgiiReason(error) {
    const message = String(error?.message || "");
    const raw = message.includes(": ") ? message.slice(message.indexOf(": ") + 2) : message;
    try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === "string") return parsed;
        const found = [parsed?.mensaje, parsed?.message, parsed?.Message, parsed?.error, parsed?.detail]
            .find((v) => typeof v === "string" && v.trim());
        if (found) return found;
        if (Array.isArray(parsed?.mensajes) && parsed.mensajes.length) {
            return parsed.mensajes.map((m) => m?.valor || m?.mensaje || m).join(" ");
        }
        return JSON.stringify(parsed).slice(0, 300);
    } catch {
        return raw.slice(0, 300);
    }
}

function friendlyMessage(reason) {
    const base = `La DGII rechazó la autenticación del certificado: ${reason}`;
    if (/delegad/i.test(reason)) {
        return `${base} El titular del certificado debe estar registrado en la Oficina Virtual de la DGII como Usuario Administrador (o delegado) de e-CF de esta empresa.`;
    }
    return base;
}

/**
 * @returns {Promise<{ok: true, skipped?: boolean, unavailable?: boolean} | {ok: false, code: string, message: string, reason: string}>}
 */
async function preflightDgiiAuth(profile, deps = {}) {
    if (!profile || profile.enabled !== true || !profile.environment || profile.environment === "internal_sandbox") {
        return { ok: true, skipped: true };
    }
    let gateway;
    try {
        gateway = (deps.getEcfGateway || getEcfGateway)(profile.environment);
    } catch {
        return { ok: true, skipped: true };
    }
    if (typeof gateway?.getToken !== "function") return { ok: true, skipped: true };
    try {
        await gateway.getToken(profile);
        return { ok: true };
    } catch (error) {
        if (classifyAuthError(error) === "unavailable") {
            return { ok: true, unavailable: true };
        }
        const reason = dgiiReason(error);
        return { ok: false, code: "ECF_DGII_AUTH_REJECTED", reason, message: friendlyMessage(reason) };
    }
}

/** Igual que preflightDgiiAuth, pero lanza un error HTTP 424 si la DGII rechaza. */
async function assertDgiiAuth(profile, deps = {}) {
    const result = await preflightDgiiAuth(profile, deps);
    if (result.ok) return result;
    const err = new Error(result.code);
    err.statusCode = 424;
    err.code = result.code;
    err.details = { message: result.message, reason: result.reason, sequenceUsed: false };
    err.errors = [result.message];
    throw err;
}

module.exports = { preflightDgiiAuth, assertDgiiAuth, classifyAuthError, dgiiReason };
