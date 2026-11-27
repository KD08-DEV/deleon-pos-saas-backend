"use strict";

// Seguimiento automático de e-CF con la DGII (bloque 6):
//  1. Consulta los e-CF que quedaron "En proceso" hasta tener respuesta final.
//  2. Contingencia: si un e-CF firmado no llegó a la DGII (fallo de red), primero
//     pregunta a la DGII si lo tiene (TrackIds o consulta RFCE) y solo si no
//     existe lo vuelve a enviar. En CerteCF no hay consulta de TrackIds: ahí no
//     se reenvía solo, queda para revisión manual.
//  3. Envía los e-CF aceptados al comprador cuando es receptor electrónico.
//  4. Envía las aprobaciones comerciales emitidas al emisor del e-CF.
// Todo con reintentos espaciados y un candado por documento para no duplicar.
const DGII_ENVS = ["dgii_pre_certification", "dgii_certification", "dgii_production"];
// Directorio y TrackIds solo existen en TesteCF y producción.
const DIRECTORY_ENVS = ["dgii_pre_certification", "dgii_production"];
const PENDING_STATES = ["signed", "submitted", "track_received"];
const FINAL_STATES = new Set(["accepted", "accepted_with_observation", "rejected"]);
const DELIVERY_TYPES = ["31", "33", "34", "44", "45", "46"];
const GRACE_MS = 2 * 60 * 1000;       // no tocar emisiones que siguen en curso
const LOCK_MS = 3 * 60 * 1000;
const MAX_STATUS_CHECKS = 60;
const MAX_DELIVERY_ATTEMPTS = 10;

const { securityCodeFrom } = require("../generic/ecfDocumentPipeline");

const onlyDigits = (v) => String(v ?? "").replace(/\D/g, "");

// 1, 2, 4, 8 ... minutos, máximo 60.
function backoff(attempt, now) {
    const minutes = Math.min(60, 2 ** Math.max(0, attempt - 1));
    return new Date(now.getTime() + minutes * 60 * 1000);
}

function applyDgiiResult(doc, result, now) {
    const status = result?.status;
    doc.dgiiResponse = doc.dgiiResponse || {};
    doc.dgiiResponse.code = result?.code ?? doc.dgiiResponse.code ?? null;
    doc.dgiiResponse.message = result?.message ?? doc.dgiiResponse.message ?? null;
    doc.dgiiResponse.raw = result?.raw ?? doc.dgiiResponse.raw ?? null;
    doc.dgiiResponse.receivedAt = now;
    if (FINAL_STATES.has(status)) {
        doc.ecf.status = status;
        doc.timestampsFlow = doc.timestampsFlow || {};
        if (status === "rejected") doc.timestampsFlow.rejectedAt = now;
        else doc.timestampsFlow.acceptedAt = now;
        return true;
    }
    if (status === "track_received" || status === "pending") doc.ecf.status = "track_received";
    return false;
}

const isRfce = (doc) => String(doc.ecf?.documentType) === "32" && Number(doc.totals?.total || 0) > 0
    && Number(doc.totals?.total || 0) < 250000;

/**
 * Revisa un e-CF pendiente. Devuelve una etiqueta de lo que hizo (para el registro).
 */
async function syncDocument(doc, { profile, gateway, now = new Date() }) {
    const env = doc.ecf?.environment;
    if (!env || env !== profile?.environment) {
        // No usar credenciales de otro ambiente.
        doc.dgiiSync.gaveUpAt = now;
        doc.dgiiSync.lastError = "ENVIRONMENT_CHANGED";
        return "skipped_environment";
    }

    const state = doc.ecf.status;
    if ((state === "track_received" || state === "submitted") && doc.ecf.trackId) {
        const result = await gateway.queryStatus({ trackId: doc.ecf.trackId, profile });
        return applyDgiiResult(doc, result, now) ? `final_${doc.ecf.status}` : "still_processing";
    }

    if (state === "submitted" && isRfce(doc) && doc.ecf.securityCode) {
        const result = await gateway.queryRfceStatus({ profile, rncEmisor: doc.issuer?.rnc, eNCF: doc.ecf.eNCF, securityCode: doc.ecf.securityCode });
        return applyDgiiResult(doc, result, now) ? `final_${doc.ecf.status}` : "still_processing";
    }

    if (state === "signed") {
        if (!doc.xml?.signed) {
            doc.dgiiSync.gaveUpAt = now;
            doc.dgiiSync.lastError = "SIGNED_XML_MISSING";
            return "manual_review";
        }
        if (!doc.ecf.securityCode) doc.ecf.securityCode = securityCodeFrom(doc.xml.signed) || null;
        // ¿La DGII ya lo tiene?
        if (isRfce(doc)) {
            if (doc.ecf.securityCode) {
                const known = await gateway.queryRfceStatus({ profile, rncEmisor: doc.issuer?.rnc, eNCF: doc.ecf.eNCF, securityCode: doc.ecf.securityCode });
                if (known?.status && known.status !== "not_found") {
                    doc.ecf.status = "submitted";
                    applyDgiiResult(doc, known, now);
                    return "adopted_existing";
                }
            }
        } else if (DIRECTORY_ENVS.includes(env) && typeof gateway.queryTrackIds === "function") {
            const tracks = await gateway.queryTrackIds({ profile, eNCF: doc.ecf.eNCF });
            if (tracks.length) {
                const latest = tracks[tracks.length - 1];
                doc.ecf.trackId = latest.trackId;
                doc.ecf.status = "track_received";
                const result = await gateway.queryStatus({ trackId: latest.trackId, profile });
                applyDgiiResult(doc, result, now);
                return "adopted_existing";
            }
        } else {
            // CerteCF: sin forma segura de saber si llegó; no se reenvía solo.
            doc.dgiiSync.gaveUpAt = now;
            doc.dgiiSync.lastError = "RESUBMIT_REQUIRES_MANUAL_REVIEW";
            return "manual_review";
        }

        // Contingencia: la DGII no lo tiene, se reenvía el mismo XML firmado.
        const submit = await gateway.submitDocument({ signedXml: doc.xml.signed, profile, document: doc });
        doc.dgiiSync.resubmittedAt = now;
        doc.timestampsFlow.submittedAt = now;
        if (submit?.rfceSignedXml) doc.xml.rfceSigned = submit.rfceSignedXml;
        if (submit?.raw?.usedConsumerSummary === true) {
            doc.ecf.status = "submitted";
            applyDgiiResult(doc, submit, now);
            return "resubmitted";
        }
        if (!submit?.trackId) throw new Error("DGII_TRACK_ID_REQUIRED_AFTER_SUBMIT");
        doc.ecf.trackId = submit.trackId;
        doc.ecf.status = "track_received";
        return "resubmitted";
    }
    return "nothing";
}

/** Envía un e-CF aceptado al comprador si es receptor electrónico. */
async function deliverToBuyer(doc, { profile, gateway, client, directory, now = new Date() }) {
    const rd = doc.receptorDelivery;
    const buyer = onlyDigits(doc.customer?.document);
    if (!/^(\d{9}|\d{11})$/.test(buyer) || !doc.xml?.signed) {
        rd.status = "skipped";
        return "skipped";
    }
    if (doc.ecf?.environment !== profile?.environment) {
        rd.status = "skipped";
        rd.lastError = "ENVIRONMENT_CHANGED";
        return "skipped";
    }
    rd.attempts = (rd.attempts || 0) + 1;
    rd.lastAttemptAt = now;
    try {
        const entry = await directory(buyer, () => gateway.getDirectoryByRnc({ profile, rnc: buyer }));
        if (!entry?.urlRecepcion) {
            rd.status = "not_electronic";
            return "not_electronic";
        }
        rd.receptorName = entry.nombre || null;
        rd.urlRecepcion = entry.urlRecepcion;
        const result = await client.sendEcfToReceptor({
            entry, profile, signedXml: doc.xml.signed,
            fileName: `${onlyDigits(doc.issuer?.rnc)}${doc.ecf.eNCF}.xml`,
        });
        rd.acuseEstado = result.estado;
        rd.acuseCodigo = result.codigo || null;
        rd.acuseXml = result.acuseXml;
        rd.lastError = null;
        // Estado 0 recibido; motivo 3 (duplicado) significa que ya lo tenía.
        if (result.estado === "0" || result.codigo === "3") {
            rd.status = "delivered";
            rd.deliveredAt = now;
            return "delivered";
        }
        rd.status = "not_received";
        return "not_received";
    } catch (error) {
        rd.lastError = String(error?.code || error?.message || error).slice(0, 300);
        if (rd.attempts >= MAX_DELIVERY_ATTEMPTS) {
            rd.status = "failed";
            return "failed";
        }
        rd.status = "pending";
        rd.nextAttemptAt = backoff(rd.attempts, now);
        return "retry";
    }
}

/** Envía al emisor la aprobación o el rechazo comercial emitido por el restaurante. */
async function deliverApprovalToIssuer(received, { profile, gateway, client, directory, now = new Date() }) {
    const d = received.commercial.issuerDelivery;
    d.attempts = (d.attempts || 0) + 1;
    try {
        const entry = await directory(received.rncEmisor, () => gateway.getDirectoryByRnc({ profile, rnc: received.rncEmisor }));
        if (!entry?.urlAceptacion) {
            d.status = "not_electronic";
            return "not_electronic";
        }
        await client.sendApprovalToIssuer({
            entry, profile, signedXml: received.commercial.acecfXml,
            fileName: `${onlyDigits(profile.issuer?.rnc)}${received.eNCF}.xml`,
        });
        d.status = "delivered";
        d.deliveredAt = now;
        d.lastError = null;
        return "delivered";
    } catch (error) {
        d.lastError = String(error?.code || error?.message || error).slice(0, 300);
        if (d.attempts >= MAX_DELIVERY_ATTEMPTS) {
            d.status = "failed";
            return "failed";
        }
        d.status = "pending";
        d.nextAttemptAt = backoff(d.attempts, now);
        return "retry";
    }
}

// Caché del directorio DGII por RNC (1 hora), compartida entre documentos.
function createDirectoryCache({ ttlMs = 60 * 60 * 1000 } = {}) {
    const cache = new Map();
    return async (rnc, load) => {
        const hit = cache.get(rnc);
        if (hit && hit.expiresAt > Date.now()) return hit.value;
        const value = await load();
        cache.set(rnc, { value, expiresAt: Date.now() + ttlMs });
        return value;
    };
}

module.exports = {
    syncDocument,
    deliverToBuyer,
    deliverApprovalToIssuer,
    createDirectoryCache,
    backoff,
    constants: { DGII_ENVS, DIRECTORY_ENVS, PENDING_STATES, DELIVERY_TYPES, GRACE_MS, LOCK_MS, MAX_STATUS_CHECKS, MAX_DELIVERY_ATTEMPTS },
};
