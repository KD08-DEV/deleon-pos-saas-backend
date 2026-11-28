"use strict";

// Registro de los comprobantes fiscales electrónicos que se CONSERVAN cuando
// se borra una empresa (tenant). Los e-CF emitidos y recibidos deben guardarse
// 10 años (Código Tributario, art. 50; Ley 32-23). Al borrar la empresa se
// eliminan sus demás datos, pero los e-CF quedan con este registro para que
// el SuperAdmin pueda entregarlos si la empresa o la DGII los solicitan.
// Esta colección es global (no lleva tenantId en el sentido de datos del
// tenant) para que la purga no la borre.
const mongoose = require("mongoose");

const fiscalRetentionArchiveSchema = new mongoose.Schema(
    {
        archivedTenantId: { type: String, required: true, unique: true, index: true },
        tenantName: { type: String, default: null },
        issuer: {
            rnc: { type: String, default: null },
            legalName: { type: String, default: null },
            commercialName: { type: String, default: null },
            lastEnvironment: { type: String, default: null },
        },
        deletedAt: { type: Date, required: true },
        retainUntil: { type: Date, required: true, index: true },
        deletedBy: { type: String, default: null },
        counts: {
            electronicTaxDocuments: { type: Number, default: 0 },
            receivedEcf: { type: Number, default: 0 },
            annulments: { type: Number, default: 0 },
            commercialApprovals: { type: Number, default: 0 },
        },
        firstDocumentAt: { type: Date, default: null },
        lastDocumentAt: { type: Date, default: null },
    },
    { timestamps: true }
);

module.exports = mongoose.models.FiscalRetentionArchive
    || mongoose.model("FiscalRetentionArchive", fiscalRetentionArchiveSchema);
