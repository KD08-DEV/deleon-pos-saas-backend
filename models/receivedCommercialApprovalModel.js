"use strict";
// Aprobaciones o rechazos comerciales (ACECF) que los compradores envían sobre
// e-CF emitidos por el restaurante.
const mongoose = require("mongoose");

const receivedCommercialApprovalSchema = new mongoose.Schema({
    tenantId: { type: String, required: true, index: true },
    receptorKey: { type: String, required: true },
    rncEmisor: { type: String, default: null },
    rncComprador: { type: String, default: null },
    eNCF: { type: String, default: null },
    fechaEmision: { type: String, default: null },
    montoTotal: { type: Number, default: null },
    // "1" aprobado, "2" rechazado (formato ACECF).
    estado: { type: String, default: null },
    motivoRechazo: { type: String, default: null },
    fechaHora: { type: String, default: null },
    signatureValid: { type: Boolean, default: null },
    matchedDocumentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    xml: { type: String, default: null },
    xmlSha256: { type: String, default: null },
    remoteIp: { type: String, default: null },
}, { timestamps: true });

receivedCommercialApprovalSchema.index({ tenantId: 1, eNCF: 1, createdAt: -1 });

module.exports = mongoose.model("ReceivedCommercialApproval", receivedCommercialApprovalSchema);
