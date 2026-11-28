"use strict";

// Archivo fiscal de empresas borradas (solo SuperAdmin): lista y descarga en ZIP
// de todos los e-CF conservados por 10 años. Solo lectura.
const archiver = require("archiver");
const FiscalRetentionArchive = require("../models/fiscalRetentionArchiveModel");
const ElectronicTaxDocument = require("../models/electronicTaxDocumentModel");
const ReceivedEcf = require("../models/receivedEcfModel");
const EcfAnnulment = require("../models/ecfAnnulmentModel");
const ReceivedCommercialApproval = require("../models/receivedCommercialApprovalModel");

const onlyDigits = (v) => String(v ?? "").replace(/\D/g, "");
const safe = (v) => String(v ?? "").replace(/[^A-Za-z0-9_-]/g, "");
const csv = (v) => {
    const t = String(v ?? "");
    return /[",\n;]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

exports.listArchives = async (req, res, next) => {
    try {
        const archives = await FiscalRetentionArchive.find({}).sort({ deletedAt: -1 }).limit(500).lean();
        res.set("Cache-Control", "private, no-store");
        return res.json({ success: true, data: archives });
    } catch (error) {
        return next(error);
    }
};

// ZIP con: e-CF emitidos (y RFCE), e-CF recibidos con su acuse, aprobaciones
// comerciales emitidas y recibidas, anulaciones ANECF e índice CSV.
exports.exportArchive = async (req, res, next) => {
    try {
        const tenantId = String(req.params.tenantId || "").trim();
        const archive = await FiscalRetentionArchive.findOne({ archivedTenantId: tenantId }).lean();
        if (!archive) return res.status(404).json({ success: false, code: "FISCAL_ARCHIVE_NOT_FOUND" });

        const stamp = new Date().toISOString().slice(0, 10);
        const label = safe(onlyDigits(archive.issuer?.rnc) || tenantId);
        res.set("Cache-Control", "private, no-store");
        res.set("Content-Type", "application/zip");
        res.set("Content-Disposition", `attachment; filename="archivo-fiscal_${label}_${stamp}.zip"`);

        const zip = archiver("zip", { zlib: { level: 9 } });
        zip.on("warning", (error) => console.warn("[exportArchive] warning:", error));
        zip.on("error", (error) => {
            console.error("[exportArchive] error:", error);
            res.destroy(error);
        });
        zip.pipe(res);

        const index = [["carpeta", "archivo", "e-NCF", "tipo", "ambiente", "estado", "rnc_otra_parte", "fecha", "total"].join(",")];
        const used = new Set();
        const unique = (folder, name) => {
            let candidate = name;
            for (let i = 2; used.has(`${folder}/${candidate}`); i += 1) candidate = name.replace(/\.xml$/, `_${i}.xml`);
            used.add(`${folder}/${candidate}`);
            return candidate;
        };
        const add = (folder, name, xml, row) => {
            if (!xml) return;
            const file = unique(folder, name);
            zip.append(xml, { name: `${folder}/${file}` });
            index.push([folder, file, ...row].map(csv).join(","));
        };

        const emitted = ElectronicTaxDocument.find({ tenantId, "xml.signed": { $type: "string" } })
            .select("ecf issuer.rnc customer.document totals.total xml.signed xml.rfceSigned createdAt")
            .sort({ createdAt: 1, _id: 1 }).lean().cursor();
        for await (const d of emitted) {
            const env = safe(d.ecf?.environment || "sin_ambiente");
            const name = `${onlyDigits(d.issuer?.rnc)}${safe(d.ecf?.eNCF)}.xml`;
            const row = [d.ecf?.eNCF, d.ecf?.documentType, d.ecf?.environment, d.ecf?.status,
                d.customer?.document, d.createdAt?.toISOString?.(), Number(d.totals?.total || 0).toFixed(2)];
            add(`${env}/Emitidos`, name, d.xml.signed, row);
            add(`${env}/RFCE`, name, d.xml?.rfceSigned, row);
        }

        const received = ReceivedEcf.find({ tenantId }).sort({ createdAt: 1, _id: 1 }).lean().cursor();
        for await (const r of received) {
            const env = safe(r.environment || "sin_ambiente");
            const name = `${onlyDigits(r.rncEmisor)}${safe(r.eNCF)}.xml`;
            const row = [r.eNCF, r.documentType || "", r.environment, r.status, r.rncEmisor, r.createdAt?.toISOString?.(), r.montoTotal ?? ""];
            add(`${env}/Recibidos`, name, r.xml, row);
            add(`${env}/Recibidos_Acuses`, name, r.acuse?.xml, row);
            add(`${env}/AprobacionesComerciales_Emitidas`, name, r.commercial?.acecfXml, [...row.slice(0, 3), r.commercial?.status, ...row.slice(4)]);
        }

        const approvals = ReceivedCommercialApproval.find({ tenantId }).sort({ createdAt: 1, _id: 1 }).lean().cursor();
        for await (const a of approvals) {
            // Las aprobaciones recibidas no guardan ambiente: van en su propia carpeta.
            add("AprobacionesComerciales_Recibidas", `${onlyDigits(a.rncComprador)}${safe(a.eNCF)}.xml`, a.xml,
                [a.eNCF, "", "", a.estado === "1" ? "aprobado" : a.estado === "2" ? "rechazado" : a.estado || "",
                    a.rncComprador, a.createdAt?.toISOString?.(), a.montoTotal ?? ""]);
        }

        const annulments = EcfAnnulment.find({ tenantId }).sort({ createdAt: 1, _id: 1 }).lean().cursor();
        for await (const n of annulments) {
            const env = safe(n.environment || "sin_ambiente");
            const stampN = n.createdAt ? new Date(n.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, "-") : String(n._id);
            add(`${env}/Anulaciones`, `ANECF_${stampN}.xml`, n.xml,
                [(n.ranges || []).map((r) => `${r.desde}-${r.hasta}`).join(" "), "ANECF", n.environment, n.status, "", n.createdAt?.toISOString?.(), ""]);
        }

        const info = [
            `Empresa: ${archive.tenantName || ""}`,
            `RNC: ${archive.issuer?.rnc || ""}`,
            `Razón social: ${archive.issuer?.legalName || ""}`,
            `Borrada el: ${archive.deletedAt ? new Date(archive.deletedAt).toISOString() : ""}`,
            `Conservar hasta: ${archive.retainUntil ? new Date(archive.retainUntil).toISOString().slice(0, 10) : ""}`,
            "Los XML firmados no deben modificarse. Nombre de archivo: RNC + e-NCF (estándar DGII).",
        ].join("\n");
        zip.append(`${info}\n`, { name: "LEEME.txt" });
        zip.append(`﻿${index.join("\n")}\n`, { name: "indice.csv" });
        await zip.finalize();
        return undefined;
    } catch (error) {
        if (res.headersSent) {
            console.error("[exportArchive] failed after headers:", error);
            return res.destroy(error);
        }
        return next(error);
    }
};
