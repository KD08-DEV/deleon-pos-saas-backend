"use strict";

// Servicios públicos del receptor electrónico (Descripción Técnica DGII).
// Los llaman la DGII (durante la certificación) y otros emisores electrónicos.
// No usan la sesión de DeLeonSoft: el restaurante se identifica por la clave
// pública de su URL y la autenticación es la semilla firmada de la DGII.
const crypto = require("node:crypto");
const TenantEcfProfile = require("../models/tenantEcfProfileModel");
const ReceivedEcf = require("../models/receivedEcfModel");
const ReceivedCommercialApproval = require("../models/receivedCommercialApprovalModel");
const ElectronicTaxDocument = require("../models/electronicTaxDocumentModel");
const { issueSeed, validateSignedSeed, verifyToken, bearerFrom } = require("../services/ecf/receptor/receptorAuth");
const { verifyEnvelopedSignature, parseXml, readTag } = require("../services/ecf/receptor/xmlSignatureVerifier");
const { validateAgainstSchema } = require("../services/ecf/ecfXsdValidator");
const { buildDgiiDocument, arecfData } = require("../services/ecf/generic/ecfDocumentPipeline");
const { signEcfXml } = require("../services/ecf/signer/signerRouter");
const { formatDateTimeDO } = require("../services/ecf/xmlBuilder");

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const ECF_TYPES = new Set(["31", "32", "33", "34", "41", "43", "44", "45", "46", "47"]);
const RNC_PATTERN = /^(\d{9}|\d{11})$/;
// Motivos de "no recibido" del formato de Acuse de Recibo (ARECF).
const NOT_RECEIVED = Object.freeze({ SPEC: "1", SIGNATURE: "2", DUPLICATE: "3", BUYER_RNC: "4" });

const onlyDigits = (value) => String(value ?? "").replace(/\D/g, "");
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const toNumber = (value) => {
    const n = Number(value);
    return value !== null && value !== undefined && value !== "" && Number.isFinite(n) ? n : null;
};

function remoteIp(req) {
    return String(req.get("x-forwarded-for") || req.ip || "").split(",")[0].trim() || null;
}

// Límite simple por IP y receptor para proteger los servicios públicos.
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 240;
const rateBuckets = new Map();
function rateLimited(req) {
    const key = `${remoteIp(req)}|${req.params.receptorKey}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
        rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
        if (rateBuckets.size > 5000) {
            for (const [k, b] of rateBuckets) if (b.resetAt <= now) rateBuckets.delete(k);
        }
        return false;
    }
    bucket.count += 1;
    return bucket.count > RATE_MAX;
}

function fail(res, status, codigo, mensaje) {
    return res.status(status).json({ codigo, mensaje: [].concat(mensaje || codigo) });
}

function xmlFromUpload(req) {
    const file = (req.files || [])[0] || req.file;
    if (!file?.buffer?.length) return null;
    return file.buffer.toString("utf8").replace(/^﻿/, "");
}

async function loadReceptor(req, res) {
    if (rateLimited(req)) {
        fail(res, 429, "DEMASIADAS_SOLICITUDES", "Demasiadas solicitudes. Intente más tarde.");
        return null;
    }
    const key = String(req.params.receptorKey || "");
    if (!KEY_PATTERN.test(key)) {
        fail(res, 404, "RECEPTOR_NO_ENCONTRADO", "Receptor no encontrado.");
        return null;
    }
    const profile = await TenantEcfProfile.findOne({ "receptor.publicKey": key, "receptor.enabled": true });
    if (!profile || !RNC_PATTERN.test(onlyDigits(profile.issuer?.rnc))) {
        fail(res, 404, "RECEPTOR_NO_ENCONTRADO", "Receptor no encontrado.");
        return null;
    }
    return profile;
}

function authorized(req, res, profile) {
    if (profile.receptor?.requireAuth === false) return true;
    const payload = verifyToken(bearerFrom(req), profile.receptor.publicKey);
    if (!payload) {
        fail(res, 401, "NO_AUTORIZADO", "Token ausente, inválido o vencido.");
        return false;
    }
    return true;
}

// GET .../fe/autenticacion/api/semilla
exports.getSeed = async (req, res, next) => {
    try {
        const profile = await loadReceptor(req, res);
        if (!profile) return undefined;
        const { xml } = await issueSeed(profile.receptor.publicKey);
        res.set("Cache-Control", "no-store");
        return res.type("application/xml").send(xml);
    } catch (error) {
        return next(error);
    }
};

// POST .../fe/autenticacion/api/validacioncertificado (archivo "xml")
exports.validateCertificate = async (req, res, next) => {
    try {
        const profile = await loadReceptor(req, res);
        if (!profile) return undefined;
        const xml = xmlFromUpload(req);
        if (!xml) return fail(res, 400, "XML_REQUERIDO", "Debe enviar la semilla firmada en el campo xml.");

        let result;
        try {
            result = await validateSignedSeed(profile.receptor.publicKey, xml);
        } catch (error) {
            return fail(res, error.statusCode || 401, error.code || "SEMILLA_INVALIDA", "La semilla firmada no es válida.");
        }
        res.set("Cache-Control", "no-store");
        const accept = String(req.get("accept") || "");
        if (/xml/i.test(accept) && !/json/i.test(accept)) {
            return res.type("application/xml").send(
                `<?xml version="1.0" encoding="utf-8"?><RespuestaAutenticacion><token>${result.token}</token><expira>${result.expira}</expira><expedido>${result.expedido}</expedido></RespuestaAutenticacion>`
            );
        }
        return res.json(result);
    } catch (error) {
        return next(error);
    }
};

async function signForTenant(profile, xml) {
    const { signedXml } = await signEcfXml({ xml, profile });
    return signedXml;
}

// POST .../fe/recepcion/api/ecf (archivo "xml"): responde el acuse de recibo firmado.
exports.receiveEcf = async (req, res, next) => {
    try {
        const profile = await loadReceptor(req, res);
        if (!profile) return undefined;
        if (!authorized(req, res, profile)) return undefined;

        const xml = xmlFromUpload(req);
        if (!xml) return fail(res, 400, "XML_REQUERIDO", "Debe enviar el e-CF en el campo xml.");

        let doc;
        try {
            doc = parseXml(xml);
        } catch {
            return fail(res, 400, "XML_INVALIDO", "El archivo no es un XML válido.");
        }

        const tenantRnc = onlyDigits(profile.issuer.rnc);
        const rncEmisor = onlyDigits(readTag(doc, "RNCEmisor"));
        const eNCF = String(readTag(doc, "eNCF") || "").trim();
        if (!RNC_PATTERN.test(rncEmisor) || !/^E\d{12}$/.test(eNCF)) {
            // Sin RNC emisor ni e-NCF no se puede construir un acuse válido.
            return fail(res, 400, "XML_INVALIDO", "No se pudo leer el RNC del emisor o el e-NCF.");
        }
        const documentType = String(readTag(doc, "TipoeCF") || "").trim();
        const rncCompradorRaw = onlyDigits(readTag(doc, "RNCComprador"));

        const problems = [];
        let code = null;

        if (doc.documentElement.localName !== "ECF" || !ECF_TYPES.has(documentType)) {
            code = NOT_RECEIVED.SPEC;
            problems.push("El documento no es un e-CF con un tipo válido.");
        } else {
            const xsd = await validateAgainstSchema({ xml, format: documentType, stage: "signed" });
            if (!xsd.valid) {
                code = NOT_RECEIVED.SPEC;
                problems.push(...(xsd.errors || []).slice(0, 3).map((e) => `XSD: ${String(e).slice(0, 300)}`));
            }
        }

        const signature = verifyEnvelopedSignature(xml);
        if (!signature.valid) {
            code = code || NOT_RECEIVED.SIGNATURE;
            problems.push(`Firma: ${signature.reason}`);
        }

        if (rncCompradorRaw !== tenantRnc) {
            code = code || NOT_RECEIVED.BUYER_RNC;
            problems.push("El RNC del comprador no corresponde a este receptor.");
        }

        if (!code) {
            const duplicate = await ReceivedEcf.exists({ tenantId: profile.tenantId, rncEmisor, eNCF, status: "received" });
            if (duplicate) {
                code = NOT_RECEIVED.DUPLICATE;
                problems.push("Este e-CF ya fue recibido.");
            }
        }

        const fechaHora = formatDateTimeDO(new Date());
        const record = {
            tenantId: profile.tenantId,
            receptorKey: profile.receptor.publicKey,
            environment: profile.environment || null,
            rncEmisor,
            razonSocialEmisor: readTag(doc, "RazonSocialEmisor"),
            rncComprador: rncCompradorRaw || null,
            eNCF,
            documentType: documentType || null,
            fechaEmision: readTag(doc, "FechaEmision"),
            montoTotal: toNumber(readTag(doc, "MontoTotal")),
            totalITBIS: toNumber(readTag(doc, "TotalITBIS")),
            status: code ? "not_received" : "received",
            notReceivedCode: code,
            problems,
            signatureValid: signature.valid,
            signerSubject: signature.certificate?.subject || null,
            xml,
            xmlSha256: sha256(xml),
            remoteIp: remoteIp(req),
        };

        let saved;
        try {
            saved = await ReceivedEcf.create(record);
        } catch (error) {
            if (error?.code !== 11000) throw error;
            // Dos envíos simultáneos del mismo e-CF: el segundo es duplicado.
            code = NOT_RECEIVED.DUPLICATE;
            saved = await ReceivedEcf.create({ ...record, status: "not_received", notReceivedCode: code,
                problems: [...problems, "Este e-CF ya fue recibido."] });
        }

        const built = await buildDgiiDocument({
            schemaKey: "ARECF",
            data: arecfData({
                rncEmisor,
                rncComprador: RNC_PATTERN.test(rncCompradorRaw) ? rncCompradorRaw : tenantRnc,
                eNCF,
                recibido: !code,
                codigoMotivoNoRecibido: code || undefined,
                fechaHora,
            }),
            sign: (acuse) => signForTenant(profile, acuse),
        });

        await ReceivedEcf.updateOne({ _id: saved._id }, { $set: { "acuse.xml": built.signedXml, "acuse.fechaHora": fechaHora } });
        res.set("Cache-Control", "no-store");
        return res.type("application/xml").send(built.signedXml);
    } catch (error) {
        if (/CERTIFICATE|SIGN/i.test(String(error?.message || ""))) {
            console.error("[ecfReceptor] no se pudo firmar el acuse:", error.message);
            return fail(res, 503, "RECEPTOR_NO_DISPONIBLE", "El receptor no puede firmar el acuse en este momento.");
        }
        return next(error);
    }
};

// POST .../fe/aprobacioncomercial/api/ecf (archivo "xml" con un ACECF).
exports.receiveCommercialApproval = async (req, res, next) => {
    try {
        const profile = await loadReceptor(req, res);
        if (!profile) return undefined;
        if (!authorized(req, res, profile)) return undefined;

        const xml = xmlFromUpload(req);
        if (!xml) return fail(res, 400, "XML_REQUERIDO", "Debe enviar la aprobación comercial en el campo xml.");

        let doc;
        try {
            doc = parseXml(xml);
        } catch {
            return fail(res, 400, "XML_INVALIDO", "El archivo no es un XML válido.");
        }
        if (doc.documentElement.localName !== "ACECF") {
            return fail(res, 400, "FORMATO_INVALIDO", "Se esperaba un documento ACECF.");
        }
        const xsd = await validateAgainstSchema({ xml, format: "ACECF", stage: "signed" });
        if (!xsd.valid) return fail(res, 400, "FORMATO_INVALIDO", (xsd.errors || []).slice(0, 3));

        const signature = verifyEnvelopedSignature(xml);
        if (!signature.valid) return fail(res, 400, "FIRMA_INVALIDA", `Firma: ${signature.reason}`);

        const tenantRnc = onlyDigits(profile.issuer.rnc);
        const rncEmisor = onlyDigits(readTag(doc, "RNCEmisor"));
        if (rncEmisor !== tenantRnc) {
            return fail(res, 400, "RNC_EMISOR_NO_CORRESPONDE", "El e-CF aprobado no fue emitido por este contribuyente.");
        }

        const eNCF = String(readTag(doc, "eNCF") || "").trim();
        const estado = String(readTag(doc, "Estado") || "").trim();
        const motivoRechazo = readTag(doc, "DetalleMotivoRechazo");
        const fechaHora = readTag(doc, "FechaHoraAprobacionComercial");

        const issued = await ElectronicTaxDocument.findOneAndUpdate(
            { tenantId: profile.tenantId, "ecf.eNCF": eNCF },
            { $set: { commercialApproval: { estado, motivoRechazo: motivoRechazo || null, fechaHora, receivedAt: new Date() } } },
            { new: true, sort: { createdAt: -1 } }
        ).select("_id").lean();

        await ReceivedCommercialApproval.create({
            tenantId: profile.tenantId,
            receptorKey: profile.receptor.publicKey,
            rncEmisor,
            rncComprador: onlyDigits(readTag(doc, "RNCComprador")) || null,
            eNCF,
            fechaEmision: readTag(doc, "FechaEmision"),
            montoTotal: toNumber(readTag(doc, "MontoTotal")),
            estado,
            motivoRechazo: motivoRechazo || null,
            fechaHora,
            signatureValid: true,
            matchedDocumentId: issued?._id || null,
            xml,
            xmlSha256: sha256(xml),
            remoteIp: remoteIp(req),
        });

        res.set("Cache-Control", "no-store");
        return res.status(200).json({ codigo: "RECIBIDO", mensaje: ["Aprobación comercial recibida."] });
    } catch (error) {
        return next(error);
    }
};

exports._test = { rateBuckets, KEY_PATTERN };
