"use strict";

// Descarga de los XML firmados de e-CF (uno o en ZIP).
// Solo lectura: nunca firma, reenvía ni modifica documentos ni secuencias.
// El alcance (tenant y sucursal) sale SIEMPRE de requireScope, nunca del cliente.
const mongoose = require("mongoose");
const archiver = require("archiver");
const ElectronicTaxDocument = require("../models/electronicTaxDocumentModel");

const MAX_RANGE_DAYS = 92;
const MAX_ZIP_DOCUMENTS = 5000;
const ALLOWED_ENVIRONMENTS = ["internal_sandbox", "dgii_pre_certification", "dgii_certification", "dgii_production"];
const ALLOWED_TYPES = ["31", "32", "33", "34", "41", "43", "44", "45", "46", "47"];
// República Dominicana no usa horario de verano: UTC-04:00 todo el año.
const DO_OFFSET = "-04:00";

function scopeOf(req) {
    const tenantId = String(req.scope?.tenantId || req.tenantId || "").trim();
    const clientId = String(req.scope?.clientId || req.clientId || "default").trim() || "default";
    return { tenantId, clientId };
}

function branchFilter(clientId) {
    return clientId === "default"
        ? { $or: [{ clientId: "default" }, { clientId: { $exists: false } }, { clientId: null }, { clientId: "" }] }
        : { clientId };
}

function onlyDigits(value = "") {
    return String(value || "").replace(/\D/g, "");
}

function safeFilePart(value = "") {
    return String(value || "").replace(/[^A-Za-z0-9_-]/g, "");
}

// Nombre estándar DGII: RNCEmisor + e-NCF.
function standardFileName(doc) {
    const rnc = safeFilePart(onlyDigits(doc?.issuer?.rnc));
    const eNCF = safeFilePart(doc?.ecf?.eNCF);
    return `${rnc}${eNCF}.xml`;
}

function parseYmd(value, endOfDay) {
    const text = String(value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    // Rechaza fechas imposibles como 2026-02-31.
    const [year, month, day] = text.split("-").map(Number);
    const civil = new Date(Date.UTC(year, month - 1, day));
    if (civil.getUTCFullYear() !== year || civil.getUTCMonth() !== month - 1 || civil.getUTCDate() !== day) {
        return null;
    }
    const date = new Date(`${text}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}${DO_OFFSET}`);
    return Number.isNaN(date.getTime()) ? null : date;
}

function csvCell(value) {
    const text = String(value ?? "");
    return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

exports.downloadEcfXml = async (req, res, next) => {
    try {
        const { tenantId, clientId } = scopeOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });

        const { documentId } = req.params;
        if (!mongoose.isValidObjectId(documentId)) {
            return res.status(400).json({ success: false, code: "INVALID_DOCUMENT_ID" });
        }
        const kind = String(req.query.kind || "ecf").trim().toLowerCase();
        if (!["ecf", "rfce"].includes(kind)) {
            return res.status(400).json({ success: false, code: "INVALID_XML_KIND" });
        }

        const doc = await ElectronicTaxDocument.findOne({
            _id: documentId, tenantId, ...branchFilter(clientId),
        }).select("ecf.eNCF ecf.documentType issuer.rnc xml.signed xml.rfceSigned").lean();

        if (!doc) return res.status(404).json({ success: false, code: "ECF_DOCUMENT_NOT_FOUND" });

        const xml = kind === "rfce" ? doc.xml?.rfceSigned : doc.xml?.signed;
        if (!xml) {
            return res.status(404).json({
                success: false,
                code: kind === "rfce" ? "RFCE_XML_NOT_AVAILABLE" : "SIGNED_XML_NOT_AVAILABLE",
            });
        }

        const baseName = standardFileName(doc);
        const fileName = kind === "rfce" ? `RFCE_${baseName}` : baseName;
        res.set("Cache-Control", "private, no-store");
        res.set("Content-Type", "application/xml; charset=utf-8");
        res.set("Content-Disposition", `attachment; filename="${fileName}"`);
        return res.send(xml);
    } catch (error) {
        return next(error);
    }
};

exports.exportEcfXmlZip = async (req, res, next) => {
    try {
        const { tenantId, clientId } = scopeOf(req);
        if (!tenantId) return res.status(403).json({ success: false, code: "TENANT_SCOPE_REQUIRED" });

        const from = parseYmd(req.query.from, false);
        const to = parseYmd(req.query.to, true);
        if (!from || !to) return res.status(400).json({ success: false, code: "INVALID_DATE_RANGE" });
        if (from > to) return res.status(400).json({ success: false, code: "DATE_RANGE_REVERSED" });
        if ((to - from) / 86400000 > MAX_RANGE_DAYS) {
            return res.status(400).json({ success: false, code: "DATE_RANGE_TOO_LARGE", maxDays: MAX_RANGE_DAYS });
        }

        const filter = {
            tenantId,
            ...branchFilter(clientId),
            createdAt: { $gte: from, $lte: to },
            "xml.signed": { $type: "string" },
        };

        const environment = String(req.query.environment || "").trim();
        if (environment) {
            if (!ALLOWED_ENVIRONMENTS.includes(environment)) {
                return res.status(400).json({ success: false, code: "INVALID_ENVIRONMENT" });
            }
            filter["ecf.environment"] = environment;
        }
        const documentType = String(req.query.documentType || "").trim().replace(/^e/i, "");
        if (documentType) {
            if (!ALLOWED_TYPES.includes(documentType)) {
                return res.status(400).json({ success: false, code: "INVALID_DOCUMENT_TYPE" });
            }
            filter["ecf.documentType"] = documentType;
        }

        const count = await ElectronicTaxDocument.countDocuments(filter);
        if (count === 0) return res.status(404).json({ success: false, code: "NO_SIGNED_XML_IN_RANGE" });
        if (count > MAX_ZIP_DOCUMENTS) {
            return res.status(400).json({ success: false, code: "TOO_MANY_DOCUMENTS", count, max: MAX_ZIP_DOCUMENTS });
        }

        const fromText = String(req.query.from);
        const toText = String(req.query.to);
        res.set("Cache-Control", "private, no-store");
        res.set("Content-Type", "application/zip");
        res.set("Content-Disposition", `attachment; filename="e-CF_${fromText}_${toText}.zip"`);

        const archive = archiver("zip", { zlib: { level: 9 } });
        archive.on("warning", (error) => console.warn("[exportEcfXmlZip] warning:", error));
        archive.on("error", (error) => {
            console.error("[exportEcfXmlZip] error:", error);
            res.destroy(error);
        });
        archive.pipe(res);

        const manifest = [[
            "archivo", "e-NCF", "tipo", "ambiente", "estado", "trackId",
            "fechaEmision", "fechaFirma", "total", "rfce",
        ].join(",")];
        const usedNames = new Set();

        const cursor = ElectronicTaxDocument.find(filter)
            .select("ecf issuer.rnc totals.total xml.signed xml.rfceSigned createdAt")
            .sort({ createdAt: 1, _id: 1 })
            .lean()
            .cursor();

        for await (const doc of cursor) {
            let name = standardFileName(doc);
            // Sandbox y certificación pueden repetir un e-NCF de otro ambiente.
            if (usedNames.has(name)) name = `${safeFilePart(doc.ecf?.environment)}_${name}`;
            usedNames.add(name);

            archive.append(doc.xml.signed, { name: `e-CF/${name}` });
            if (doc.xml?.rfceSigned) archive.append(doc.xml.rfceSigned, { name: `RFCE/${name}` });

            manifest.push([
                name,
                doc.ecf?.eNCF,
                doc.ecf?.documentType,
                doc.ecf?.environment || "",
                doc.ecf?.status || "",
                doc.ecf?.trackId || "",
                doc.ecf?.fechaEmision || "",
                doc.ecf?.fechaHoraFirma || "",
                Number(doc.totals?.total || 0).toFixed(2),
                doc.xml?.rfceSigned ? "si" : "no",
            ].map(csvCell).join(","));
        }

        archive.append(`﻿${manifest.join("\n")}\n`, { name: "indice.csv" });
        await archive.finalize();
        return undefined;
    } catch (error) {
        if (res.headersSent) {
            console.error("[exportEcfXmlZip] failed after headers:", error);
            return res.destroy(error);
        }
        return next(error);
    }
};

exports._test = { parseYmd, standardFileName, branchFilter };
