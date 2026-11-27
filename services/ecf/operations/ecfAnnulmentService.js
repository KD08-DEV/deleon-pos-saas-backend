"use strict";

// Anulación de rangos de e-NCF no utilizados (ANECF, bloque 6).
// Se usa para secuencias que se saltaron, que quedaron sin usar al terminar
// un rango autorizado, o que nunca llegaron a la DGII.
// Reglas:
//  - Máximo 10 tipos por envío y 10,000 rangos por tipo (XSD ANECF).
//  - Un rango no puede contener e-CF aceptados, en proceso o firmados sin respuesta.
//  - No se puede anular dos veces la misma secuencia.
//  - Si el rango llega a la próxima secuencia del sistema, esta se mueve al final
//    del rango ANTES de enviar, para que ninguna venta tome un número anulado.
//  - Solo se permite anular desde secuencias ya pasadas o desde la próxima: no se
//    dejan huecos sin anular delante.
//  - TesteCF y producción se envían a la DGII; el sandbox interno solo simula;
//    CerteCF no tiene este servicio.
const TenantEcfProfile = require("../../../models/tenantEcfProfileModel");
const ElectronicTaxDocument = require("../../../models/electronicTaxDocumentModel");
const EcfAnnulment = require("../../../models/ecfAnnulmentModel");
const { getEcfGateway } = require("../gateways/gatewayFactory");
const { signForEnvironment } = require("../signer/signForEnvironment");
const { formatDateTimeDO } = require("../xmlBuilder");
const { buildDgiiDocument, anecfData } = require("../generic/ecfDocumentPipeline");

const ALLOWED_TYPES = ["31", "32", "33", "34", "41", "43", "44", "45", "46", "47"];
const MAX_TOTAL = 100000;
const SEQUENCE_FIELD = Object.freeze({
    internal_sandbox: "sandboxNextSequence",
    dgii_pre_certification: "preCertificationNextSequence",
    dgii_certification: "certificationNextSequence",
    dgii_production: "nextSequence",
});
const BLOCKING_STATES = ["signed", "submitted", "track_received", "accepted", "accepted_with_observation"];

function annulError(code, statusCode = 400, details) {
    const err = new Error(code);
    err.code = code;
    err.statusCode = statusCode;
    if (details) err.details = details;
    return err;
}

const toENCF = (tipo, n) => `E${tipo}${String(n).padStart(10, "0")}`;

// Acepta "E320000000015" o 15 (con el tipo aparte).
function parseSequence(value, tipo) {
    const raw = String(value ?? "").trim().toUpperCase();
    const full = raw.match(/^E(\d{2})(\d{10})$/);
    if (full) {
        if (full[1] !== tipo) throw annulError("ANNULMENT_TYPE_MISMATCH", 400, { value: raw, tipo });
        return Number(full[2]);
    }
    if (/^\d{1,10}$/.test(raw) && Number(raw) > 0) return Number(raw);
    throw annulError("ANNULMENT_SEQUENCE_INVALID", 400, { value: raw });
}

/** Normaliza y valida los rangos pedidos (sin tocar la base de datos). */
function normalizeRanges(input) {
    if (!Array.isArray(input) || !input.length) throw annulError("ANNULMENT_RANGES_REQUIRED");
    const ranges = input.map((r) => {
        const tipo = String(r?.tipo ?? "").replace(/^E/i, "").trim();
        if (!ALLOWED_TYPES.includes(tipo)) throw annulError("ANNULMENT_TYPE_NOT_ALLOWED", 400, { tipo });
        const desde = parseSequence(r?.desde, tipo);
        const hasta = parseSequence(r?.hasta ?? r?.desde, tipo);
        if (hasta < desde) throw annulError("ANNULMENT_RANGE_INVERTED", 400, { tipo, desde, hasta });
        return { tipo, desde, hasta, cantidad: hasta - desde + 1 };
    }).sort((a, b) => a.tipo.localeCompare(b.tipo) || a.desde - b.desde);

    const types = new Set(ranges.map((r) => r.tipo));
    if (types.size > 10) throw annulError("ANNULMENT_TOO_MANY_TYPES");
    for (let i = 1; i < ranges.length; i += 1) {
        const prev = ranges[i - 1];
        if (prev.tipo === ranges[i].tipo && ranges[i].desde <= prev.hasta) {
            throw annulError("ANNULMENT_RANGES_OVERLAP", 400, { tipo: prev.tipo });
        }
    }
    const total = ranges.reduce((sum, r) => sum + r.cantidad, 0);
    if (total > MAX_TOTAL) throw annulError("ANNULMENT_TOO_MANY_SEQUENCES", 400, { total, max: MAX_TOTAL });
    return { ranges, total };
}

function typeConfig(profile, tipo) {
    return profile?.documentTypes?.[`e${tipo}`] || null;
}

async function assertRangesAllowed({ profile, ranges, Docs, Annulments }) {
    const env = profile.environment;
    const field = SEQUENCE_FIELD[env];
    for (const r of ranges) {
        const cfg = typeConfig(profile, r.tipo);
        const next = Number(cfg?.[field] || 1);
        if (r.desde > next) {
            throw annulError("ANNULMENT_LEAVES_GAP", 409, { tipo: r.tipo, desde: r.desde, nextSequence: next });
        }
        if (env === "dgii_production") {
            const from = Number(cfg?.authorizedFrom || 0);
            const to = Number(cfg?.authorizedTo || 0);
            if (!from || !to || r.desde < from || r.hasta > to) {
                throw annulError("ANNULMENT_OUTSIDE_AUTHORIZED_RANGE", 409, { tipo: r.tipo, authorizedFrom: from || null, authorizedTo: to || null });
            }
        }
        const used = await Docs.findOne({
            tenantId: profile.tenantId,
            // Documentos antiguos sin ambiente guardado también bloquean (por seguridad).
            "ecf.environment": { $in: [env, null] },
            "ecf.documentType": r.tipo,
            "ecf.status": { $in: BLOCKING_STATES },
            "ecf.eNCF": { $gte: toENCF(r.tipo, r.desde), $lte: toENCF(r.tipo, r.hasta) },
        }).select({ "ecf.eNCF": 1, "ecf.status": 1 }).lean();
        if (used) {
            throw annulError("ANNULMENT_RANGE_HAS_ISSUED_DOCUMENTS", 409, { eNCF: used.ecf.eNCF, status: used.ecf.status });
        }
        const already = await Annulments.findOne({
            tenantId: profile.tenantId,
            environment: env,
            status: { $in: ["sent", "simulated"] },
            ranges: { $elemMatch: { tipo: r.tipo, desde: { $lte: toENCF(r.tipo, r.hasta) }, hasta: { $gte: toENCF(r.tipo, r.desde) } } },
        }).select({ _id: 1 }).lean();
        if (already) throw annulError("ANNULMENT_ALREADY_SENT", 409, { tipo: r.tipo, annulmentId: String(already._id) });
    }
}

/**
 * Anula rangos de e-NCF.
 * @returns {Promise<{ annulment, advanced: Array }>}
 */
async function annulSequences({ tenantId, ranges: input, userId = null, deps = {} }) {
    const Profiles = deps.TenantEcfProfile || TenantEcfProfile;
    const Docs = deps.ElectronicTaxDocument || ElectronicTaxDocument;
    const Annulments = deps.EcfAnnulment || EcfAnnulment;
    const gatewayFor = deps.getEcfGateway || getEcfGateway;
    const sign = deps.signEcfXml || signForEnvironment;
    const now = deps.now || new Date();

    const { ranges, total } = normalizeRanges(input);
    const profile = await Profiles.findOne({ tenantId });
    if (!profile) throw annulError("ECF_PROFILE_MISSING", 409);
    const env = profile.environment;
    if (!SEQUENCE_FIELD[env]) throw annulError("ECF_ENVIRONMENT_INVALID", 409);
    if (env === "dgii_certification") throw annulError("DGII_SERVICE_NOT_AVAILABLE_IN_CERTIFICATION", 409);
    const rncEmisor = String(profile.issuer?.rnc || "").replace(/\D/g, "");
    if (!rncEmisor) throw annulError("ECF_ISSUER_RNC_REQUIRED", 409);

    await assertRangesAllowed({ profile, ranges, Docs, Annulments });

    // Se arma y firma antes de tocar la secuencia: si la firma falla, nada cambia.
    const stored = ranges.map((r) => ({
        tipo: r.tipo, desde: toENCF(r.tipo, r.desde), hasta: toENCF(r.tipo, r.hasta), cantidad: r.cantidad,
    }));
    const built = await buildDgiiDocument({
        schemaKey: "ANECF",
        data: anecfData({ rncEmisor, fechaHora: formatDateTimeDO(now), rangos: stored }),
        sign: async (xml) => (await sign({ xml, profile })).signedXml,
        // La firma de prueba del sandbox no es XMLDSig real: ahí el XSD solo se reporta.
        xsdMode: env === "internal_sandbox" ? "report" : "enforce",
    });

    // Se aparta el rango: desde aquí ninguna venta puede tomar esos números.
    const field = SEQUENCE_FIELD[env];
    const advanced = [];
    for (const r of ranges) {
        const path = `documentTypes.e${r.tipo}.${field}`;
        const before = Number(typeConfig(profile, r.tipo)?.[field] || 1);
        if (r.hasta >= before) {
            await Profiles.updateOne({ tenantId, environment: env }, { $max: { [path]: r.hasta + 1 } });
            advanced.push({ tipo: r.tipo, from: before, to: r.hasta + 1 });
        }
    }
    // Segunda revisión por si una venta tomó un número justo antes de apartarlo.
    await assertRangesAllowed({ profile: await Profiles.findOne({ tenantId }), ranges, Docs, Annulments });

    let status = "simulated";
    let dgii = { ok: null, httpStatus: null, codigo: null, nombre: null, mensajes: [] };
    if (env !== "internal_sandbox") {
        try {
            const result = await gatewayFor(env).submitAnnulment({
                signedXml: built.signedXml, profile, fileName: `${rncEmisor}ANECF.xml`,
            });
            dgii = { ok: result.ok, httpStatus: result.httpStatus, codigo: result.codigo, nombre: result.nombre, mensajes: result.mensajes || [] };
        } catch (error) {
            dgii = { ok: false, httpStatus: null, codigo: null, nombre: null, mensajes: [String(error?.message || error).slice(0, 300)] };
        }
        status = dgii.ok ? "sent" : "failed";
    }

    const annulment = await Annulments.create({
        tenantId, environment: env, ranges: stored, total, status, xml: built.signedXml, dgii, createdBy: userId,
    });
    return { annulment, advanced };
}

module.exports = { annulSequences, normalizeRanges, toENCF, SEQUENCE_FIELD };
