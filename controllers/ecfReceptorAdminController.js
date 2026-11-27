"use strict";

// Administración del receptor electrónico: activar los servicios públicos,
// ver las URL para el portal de la DGII, consultar los e-CF recibidos y
// emitir la aprobación o el rechazo comercial. Solo dueño y administrador.
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const TenantEcfProfile = require("../models/tenantEcfProfileModel");
const ReceivedEcf = require("../models/receivedEcfModel");
const ReceivedCommercialApproval = require("../models/receivedCommercialApprovalModel");
const { buildDgiiDocument, acecfData, dgiiFileName } = require("../services/ecf/generic/ecfDocumentPipeline");
const { signForEnvironment } = require("../services/ecf/signer/signForEnvironment");
const { formatDateTimeDO } = require("../services/ecf/xmlBuilder");
// Directorio DGII disponible solo en TesteCF y producción.
const ISSUER_DELIVERY_ENVIRONMENTS = new Set(["dgii_pre_certification", "dgii_production"]);

const DGII_ENVIRONMENTS = new Set(["dgii_pre_certification", "dgii_certification", "dgii_production"]);
const PAGE_SIZE = 30;

const onlyDigits = (value) => String(value ?? "").replace(/\D/g, "");

function tenantIdOf(req) {
    return String(req.scope?.tenantId || req.tenantId || "").trim();
}

function publicBaseUrl(req) {
    const configured = String(process.env.ECF_RECEPTOR_PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
    if (configured) return configured;
    const proto = String(req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
    return `${proto}://${req.get("host")}`;
}

function receptorView(req, profile) {
    const receptor = profile?.receptor || {};
    const key = receptor.publicKey || null;
    const base = key ? `${publicBaseUrl(req)}/fe/${key}` : null;
    return {
        enabled: receptor.enabled === true && Boolean(key),
        requireAuth: receptor.requireAuth !== false,
        enabledAt: receptor.enabledAt || null,
        rotatedAt: receptor.rotatedAt || null,
        environment: profile?.environment || null,
        rnc: onlyDigits(profile?.issuer?.rnc) || null,
        certificateReady: profile?.security?.certificateUploaded === true,
        urls: base ? {
            base,
            autenticacion: `${base}/fe/autenticacion/api/semilla`,
            validacionCertificado: `${base}/fe/autenticacion/api/validacioncertificado`,
            recepcion: `${base}/fe/recepcion/api/ecf`,
            aprobacionComercial: `${base}/fe/aprobacioncomercial/api/ecf`,
        } : null,
    };
}

async function loadProfile(req, res) {
    const tenantId = tenantIdOf(req);
    if (!tenantId) {
        res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        return null;
    }
    const profile = await TenantEcfProfile.findOne({ tenantId });
    if (!profile) {
        res.status(404).json({ success: false, code: "ECF_PROFILE_NOT_FOUND" });
        return null;
    }
    return profile;
}

exports.getReceptorConfig = async (req, res, next) => {
    try {
        const profile = await loadProfile(req, res);
        if (!profile) return undefined;
        return res.json({ success: true, data: receptorView(req, profile) });
    } catch (error) {
        return next(error);
    }
};

exports.updateReceptorConfig = async (req, res, next) => {
    try {
        const profile = await loadProfile(req, res);
        if (!profile) return undefined;
        const action = String(req.body?.action || "").trim();
        const now = new Date();
        const set = {};

        if (action === "enable") {
            if (!onlyDigits(profile.issuer?.rnc)) {
                return res.status(400).json({ success: false, code: "ISSUER_RNC_REQUIRED" });
            }
            if (!profile.receptor?.publicKey) set["receptor.publicKey"] = crypto.randomBytes(18).toString("base64url");
            set["receptor.enabled"] = true;
            set["receptor.enabledAt"] = now;
        } else if (action === "disable") {
            set["receptor.enabled"] = false;
        } else if (action === "rotate") {
            // Cambia las URL: hay que actualizarlas en el portal de la DGII.
            set["receptor.publicKey"] = crypto.randomBytes(18).toString("base64url");
            set["receptor.rotatedAt"] = now;
        } else if (action === "setAuth") {
            set["receptor.requireAuth"] = req.body?.requireAuth !== false;
        } else {
            return res.status(400).json({ success: false, code: "INVALID_ACTION" });
        }

        const updated = await TenantEcfProfile.findOneAndUpdate(
            { _id: profile._id, tenantId: profile.tenantId },
            { $set: set },
            { new: true }
        );
        return res.json({ success: true, data: receptorView(req, updated) });
    } catch (error) {
        return next(error);
    }
};

function parseDay(value, endOfDay) {
    const text = String(value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    const date = new Date(`${text}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}-04:00`);
    return Number.isNaN(date.getTime()) ? null : date;
}

exports.listReceived = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        const filter = { tenantId };
        const from = parseDay(req.query.from, false);
        const to = parseDay(req.query.to, true);
        if (from || to) filter.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
        const status = String(req.query.status || "").trim();
        if (["received", "not_received"].includes(status)) filter.status = status;
        const commercial = String(req.query.commercial || "").trim();
        if (["pending", "approved", "rejected"].includes(commercial)) filter["commercial.status"] = commercial;
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);

        const [documents, total] = await Promise.all([
            ReceivedEcf.find(filter)
                .select("-xml -acuse.xml -commercial.acecfXml")
                .sort({ createdAt: -1 })
                .skip((page - 1) * PAGE_SIZE)
                .limit(PAGE_SIZE)
                .lean(),
            ReceivedEcf.countDocuments(filter),
        ]);
        res.set("Cache-Control", "private, no-store");
        return res.json({ success: true, data: { documents, total, page, pageSize: PAGE_SIZE } });
    } catch (error) {
        return next(error);
    }
};

exports.downloadReceivedXml = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, code: "INVALID_ID" });
        const kind = String(req.query.kind || "ecf").trim().toLowerCase();
        const field = { ecf: "xml", acuse: "acuse.xml", acecf: "commercial.acecfXml" }[kind];
        if (!field) return res.status(400).json({ success: false, code: "INVALID_XML_KIND" });

        const doc = await ReceivedEcf.findOne({ _id: req.params.id, tenantId })
            .select(`${field} rncEmisor rncComprador eNCF`).lean();
        if (!doc) return res.status(404).json({ success: false, code: "NOT_FOUND" });
        const xml = field.split(".").reduce((acc, part) => acc?.[part], doc);
        if (!xml) return res.status(404).json({ success: false, code: "XML_NOT_AVAILABLE" });

        const base = kind === "ecf"
            ? dgiiFileName("31", { rncEmisor: doc.rncEmisor, eNCF: doc.eNCF })
            : dgiiFileName("ARECF", { rncComprador: doc.rncComprador, eNCF: doc.eNCF });
        const fileName = kind === "ecf" ? base : `${kind.toUpperCase()}_${base}`;
        res.set("Cache-Control", "private, no-store");
        res.set("Content-Type", "application/xml; charset=utf-8");
        res.set("Content-Disposition", `attachment; filename="${fileName}"`);
        return res.send(xml);
    } catch (error) {
        return next(error);
    }
};

// Aprobación o rechazo comercial de un e-CF recibido: genera el ACECF firmado y,
// en ambientes DGII, lo envía al servicio de aprobación comercial de la DGII.
exports.decideCommercial = async (req, res, next) => {
    try {
        const profile = await loadProfile(req, res);
        if (!profile) return undefined;
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, code: "INVALID_ID" });

        const approve = req.body?.approve === true;
        const reason = String(req.body?.reason || "").trim().slice(0, 250);
        if (!approve && !reason) return res.status(400).json({ success: false, code: "REJECTION_REASON_REQUIRED" });

        const doc = await ReceivedEcf.findOne({ _id: req.params.id, tenantId: profile.tenantId });
        if (!doc) return res.status(404).json({ success: false, code: "NOT_FOUND" });
        if (doc.status !== "received") return res.status(409).json({ success: false, code: "ECF_NOT_RECEIVED" });
        if (doc.commercial?.status && doc.commercial.status !== "pending") {
            return res.status(409).json({ success: false, code: "COMMERCIAL_DECISION_ALREADY_MADE" });
        }
        if (doc.montoTotal === null || doc.montoTotal === undefined || !doc.fechaEmision) {
            return res.status(422).json({ success: false, code: "RECEIVED_ECF_DATA_INCOMPLETE" });
        }

        const built = await buildDgiiDocument({
            schemaKey: "ACECF",
            data: acecfData({
                rncEmisor: doc.rncEmisor,
                eNCF: doc.eNCF,
                fechaEmision: doc.fechaEmision,
                montoTotal: Number(doc.montoTotal).toFixed(2),
                rncComprador: onlyDigits(profile.issuer.rnc),
                aprobado: approve,
                motivoRechazo: reason || undefined,
                fechaHora: formatDateTimeDO(new Date()),
            }),
            sign: async (xml) => (await signForEnvironment({ xml, profile })).signedXml,
            xsdMode: profile.environment === "internal_sandbox" ? "report" : "enforce",
        });

        let dgii = { sentAt: null, ok: null, codigo: null, estado: null, mensajes: [] };
        if (DGII_ENVIRONMENTS.has(profile.environment)) {
            const { getEcfGateway } = require("../services/ecf/gateways/gatewayFactory");
            const gateway = getEcfGateway(profile.environment);
            try {
                const result = await gateway.submitCommercialApproval({
                    signedXml: built.signedXml,
                    profile,
                    fileName: dgiiFileName("ACECF", { rncComprador: profile.issuer.rnc, eNCF: doc.eNCF }),
                });
                dgii = { sentAt: new Date(), ok: result.ok, codigo: result.codigo, estado: result.estado, mensajes: result.mensajes };
            } catch (error) {
                dgii = { sentAt: new Date(), ok: false, codigo: null, estado: null, mensajes: [String(error?.message || error).slice(0, 300)] };
            }
        }

        // Si la DGII lo rechazó, la decisión queda pendiente para poder corregir y reenviar.
        const finalStatus = dgii.ok === false ? "pending" : (approve ? "approved" : "rejected");
        doc.commercial = {
            status: finalStatus,
            reason: approve ? null : reason,
            decidedAt: new Date(),
            decidedBy: String(req.user?._id || ""),
            acecfXml: built.signedXml,
            dgii,
            // El ACECF también se entrega al emisor (URL de su directorio DGII);
            // lo hace el proceso en segundo plano, con reintentos.
            issuerDelivery: finalStatus !== "pending" && ISSUER_DELIVERY_ENVIRONMENTS.has(profile.environment)
                ? { status: "pending", attempts: 0, nextAttemptAt: new Date() }
                : { status: finalStatus === "pending" ? null : "skipped" },
        };
        await doc.save();

        return res.status(dgii.ok === false ? 502 : 200).json({
            success: dgii.ok !== false,
            code: dgii.ok === false ? "DGII_COMMERCIAL_APPROVAL_FAILED" : undefined,
            data: {
                status: finalStatus,
                dgii,
                issuerDelivery: doc.commercial.issuerDelivery?.status || null,
            },
        });
    } catch (error) {
        return next(error);
    }
};

exports.listReceivedApprovals = async (req, res, next) => {
    try {
        const tenantId = tenantIdOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const [documents, total] = await Promise.all([
            ReceivedCommercialApproval.find({ tenantId }).select("-xml").sort({ createdAt: -1 })
                .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
            ReceivedCommercialApproval.countDocuments({ tenantId }),
        ]);
        res.set("Cache-Control", "private, no-store");
        return res.json({ success: true, data: { documents, total, page, pageSize: PAGE_SIZE } });
    } catch (error) {
        return next(error);
    }
};

exports._test = { receptorView, publicBaseUrl };
