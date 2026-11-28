"use strict";

// Panel de operaciones e-CF (bloque 6): anulación de secuencias (ANECF) y
// estado del seguimiento automático (consultas, contingencia, envíos a receptores).
const mongoose = require("mongoose");
const ElectronicTaxDocument = require("../models/electronicTaxDocumentModel");
const EcfAnnulment = require("../models/ecfAnnulmentModel");
const { annulSequences } = require("../services/ecf/operations/ecfAnnulmentService");
const TenantEcfProfile = require("../models/tenantEcfProfileModel");
const { getCertificationGuide, MANUAL_KEYS } = require("../services/ecf/certificationGuide");

const PAGE_SIZE = 25;
const tenantIdOf = (req) => req.scope?.tenantId || req.tenantId || null;

exports.createAnnulment = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        if (req.body?.confirm !== true) {
            return res.status(400).json({ success: false, code: "ANNULMENT_CONFIRMATION_REQUIRED" });
        }
        const { annulment, advanced } = await annulSequences({
            tenantId, ranges: req.body?.ranges, userId: String(req.user?._id || "") || null,
        });
        const ok = annulment.status !== "failed";
        return res.status(ok ? 201 : 502).json({
            success: ok,
            code: ok ? undefined : "DGII_ANNULMENT_FAILED",
            data: {
                id: String(annulment._id),
                status: annulment.status,
                environment: annulment.environment,
                ranges: annulment.ranges,
                total: annulment.total,
                dgii: annulment.dgii,
                advanced,
            },
        });
    } catch (error) {
        if (error?.code && error.statusCode && error.statusCode < 500) {
            return res.status(error.statusCode).json({ success: false, code: error.code, details: error.details });
        }
        return next(error);
    }
};

exports.listAnnulments = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const [documents, total] = await Promise.all([
            EcfAnnulment.find({ tenantId }).select("-xml").sort({ createdAt: -1 })
                .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
            EcfAnnulment.countDocuments({ tenantId }),
        ]);
        res.set("Cache-Control", "private, no-store");
        return res.json({ success: true, data: { documents, total, page, pageSize: PAGE_SIZE } });
    } catch (error) {
        return next(error);
    }
};

exports.downloadAnnulmentXml = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, code: "INVALID_ID" });
        const doc = await EcfAnnulment.findOne({ _id: req.params.id, tenantId }).select("xml createdAt").lean();
        if (!doc?.xml) return res.status(404).json({ success: false, code: "NOT_FOUND" });
        const stamp = new Date(doc.createdAt).toISOString().slice(0, 10);
        res.set("Content-Type", "application/xml; charset=utf-8");
        res.set("Content-Disposition", `attachment; filename="ANECF_${stamp}_${req.params.id}.xml"`);
        res.set("Cache-Control", "private, no-store");
        return res.send(doc.xml);
    } catch (error) {
        return next(error);
    }
};

// Resumen del seguimiento automático y lista de lo que necesita atención.
exports.getSyncOverview = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        const base = { tenantId, "ecf.environment": { $ne: "internal_sandbox" } };
        const pendingStates = ["signed", "submitted", "track_received"];
        const select = "ecf.eNCF ecf.documentType ecf.status ecf.environment customer.document dgiiSync receptorDelivery createdAt";
        const [pending, attention, deliveries] = await Promise.all([
            ElectronicTaxDocument.countDocuments({ ...base, "ecf.status": { $in: pendingStates }, "dgiiSync.gaveUpAt": null }),
            ElectronicTaxDocument.find({ ...base, "ecf.status": { $in: pendingStates }, "dgiiSync.gaveUpAt": { $ne: null } })
                .select(select).sort({ createdAt: -1 }).limit(50).lean(),
            ElectronicTaxDocument.find({ ...base, "receptorDelivery.status": { $in: ["pending", "delivered", "not_received", "failed"] } })
                .select(select).sort({ updatedAt: -1 }).limit(50).lean(),
        ]);
        const row = (d) => ({
            id: String(d._id),
            eNCF: d.ecf?.eNCF || null,
            documentType: d.ecf?.documentType || null,
            status: d.ecf?.status || null,
            environment: d.ecf?.environment || null,
            buyer: d.customer?.document || null,
            sync: {
                checks: d.dgiiSync?.checks || 0,
                lastCheckedAt: d.dgiiSync?.lastCheckedAt || null,
                lastError: d.dgiiSync?.lastError || null,
                gaveUpAt: d.dgiiSync?.gaveUpAt || null,
                resubmittedAt: d.dgiiSync?.resubmittedAt || null,
            },
            delivery: d.receptorDelivery ? {
                status: d.receptorDelivery.status || null,
                attempts: d.receptorDelivery.attempts || 0,
                receptorName: d.receptorDelivery.receptorName || null,
                acuseEstado: d.receptorDelivery.acuseEstado ?? null,
                acuseCodigo: d.receptorDelivery.acuseCodigo ?? null,
                lastError: d.receptorDelivery.lastError || null,
                deliveredAt: d.receptorDelivery.deliveredAt || null,
            } : null,
            createdAt: d.createdAt,
        });
        res.set("Cache-Control", "private, no-store");
        return res.json({
            success: true,
            data: {
                jobsEnabled: String(process.env.ECF_BACKGROUND_JOBS || "").toLowerCase() !== "off",
                pending,
                attention: attention.map(row),
                deliveries: deliveries.map(row),
            },
        });
    } catch (error) {
        return next(error);
    }
};

// Vuelve a poner un e-CF en el seguimiento automático (tras revisarlo a mano).
exports.retrySync = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, code: "INVALID_ID" });
        const kind = req.body?.kind === "delivery" ? "delivery" : "status";
        const update = kind === "delivery"
            ? { $set: { "receptorDelivery.status": "pending", "receptorDelivery.attempts": 0, "receptorDelivery.nextAttemptAt": new Date(), "receptorDelivery.lastError": null } }
            : { $set: { "dgiiSync.gaveUpAt": null, "dgiiSync.checks": 0, "dgiiSync.nextCheckAt": new Date(), "dgiiSync.lastError": null } };
        const filter = kind === "delivery"
            ? { _id: req.params.id, tenantId, "receptorDelivery.status": { $in: ["failed", "not_received"] } }
            : { _id: req.params.id, tenantId, "ecf.status": { $in: ["signed", "submitted", "track_received"] } };
        const result = await ElectronicTaxDocument.updateOne(filter, update);
        if (!result.matchedCount) return res.status(409).json({ success: false, code: "NOTHING_TO_RETRY" });
        return res.json({ success: true, data: { kind } });
    } catch (error) {
        return next(error);
    }
};

// Guía de certificación DGII del negocio (pasos comprobados + pasos marcados a mano).
exports.getCertificationGuide = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        const profile = await TenantEcfProfile.findOne({ tenantId }).lean();
        if (!profile) return res.json({ success: true, data: null });
        const guide = await getCertificationGuide(profile);
        res.set("Cache-Control", "private, no-store");
        return res.json({ success: true, data: guide });
    } catch (error) {
        return next(error);
    }
};

// Marca o desmarca un paso que se hace en el portal de la DGII.
exports.markCertificationStep = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        const key = String(req.params.key || "");
        if (!MANUAL_KEYS.includes(key)) return res.status(400).json({ success: false, code: "STEP_NOT_MANUAL" });
        const done = req.body?.done === true;
        const by = String(req.user?.name || req.user?.email || req.user?._id || "").slice(0, 120) || null;
        const result = await TenantEcfProfile.updateOne({ tenantId }, {
            $set: {
                [`certificationChecklist.${key}.doneAt`]: done ? new Date() : null,
                [`certificationChecklist.${key}.doneBy`]: done ? by : null,
            },
        });
        if (!result.matchedCount) return res.status(404).json({ success: false, code: "ECF_PROFILE_NOT_FOUND" });
        return res.json({ success: true, data: { key, done } });
    } catch (error) {
        return next(error);
    }
};

// ---- Pruebas de firma y comunicación (sin la DGII) ----
const ReceivedEcf = require("../models/receivedEcfModel");
const connectivity = require("../services/ecf/operations/ecfConnectivityTest");

// Máximo 10 pruebas por minuto por negocio (cada una firma y puede llamar a otro servidor).
const testHits = new Map();
function tooManyTests(tenantId, now = Date.now()) {
    const recent = (testHits.get(tenantId) || []).filter((t) => now - t < 60000);
    recent.push(now);
    testHits.set(tenantId, recent);
    return recent.length > 10;
}

function testFailure(res, error, next) {
    if (error?.code && error.statusCode && error.statusCode < 500) {
        return res.status(error.statusCode).json({ success: false, code: error.code, details: error.details });
    }
    return next(error);
}

exports.testSignature = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        if (tooManyTests(tenantId)) return res.status(429).json({ success: false, code: "TOO_MANY_TESTS" });
        const profile = await TenantEcfProfile.findOne({ tenantId }).lean();
        if (!profile) return res.status(404).json({ success: false, code: "ECF_PROFILE_NOT_FOUND" });
        const result = await connectivity.runSignatureTest({ profile });
        return res.json({ success: true, data: result });
    } catch (error) {
        return testFailure(res, error, next);
    }
};

exports.testSendEcf = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        if (tooManyTests(tenantId)) return res.status(429).json({ success: false, code: "TOO_MANY_TESTS" });
        const profile = await TenantEcfProfile.findOne({ tenantId }).lean();
        if (!profile) return res.status(404).json({ success: false, code: "ECF_PROFILE_NOT_FOUND" });
        const result = await connectivity.runReceptorSendTest({
            profile,
            targetBaseUrl: req.body?.targetBaseUrl,
            buyerRnc: req.body?.buyerRnc,
            buyerName: String(req.body?.buyerName || "").slice(0, 150) || null,
        });
        return res.json({ success: true, data: result });
    } catch (error) {
        return testFailure(res, error, next);
    }
};

exports.testSendApproval = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, code: "INVALID_ID" });
        if (tooManyTests(tenantId)) return res.status(429).json({ success: false, code: "TOO_MANY_TESTS" });
        const [profile, received] = await Promise.all([
            TenantEcfProfile.findOne({ tenantId }).lean(),
            ReceivedEcf.findOne({ _id: req.params.id, tenantId }).lean(),
        ]);
        if (!profile) return res.status(404).json({ success: false, code: "ECF_PROFILE_NOT_FOUND" });
        if (!received) return res.status(404).json({ success: false, code: "NOT_FOUND" });
        const result = await connectivity.runApprovalSendTest({ profile, received, targetBaseUrl: req.body?.targetBaseUrl });
        return res.json({ success: true, data: result });
    } catch (error) {
        return testFailure(res, error, next);
    }
};
