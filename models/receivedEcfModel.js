"use strict";
// e-CF recibidos de otros emisores (o de la DGII durante la certificación) en
// los servicios públicos del receptor, con su acuse de recibo y la aprobación o
// rechazo comercial que emita el restaurante.
const mongoose = require("mongoose");

const receivedEcfSchema = new mongoose.Schema({
    tenantId: { type: String, required: true, index: true },
    receptorKey: { type: String, required: true },
    environment: { type: String, default: null },

    rncEmisor: { type: String, default: null },
    razonSocialEmisor: { type: String, default: null },
    rncComprador: { type: String, default: null },
    eNCF: { type: String, default: null },
    documentType: { type: String, default: null },
    fechaEmision: { type: String, default: null },
    montoTotal: { type: Number, default: null },
    totalITBIS: { type: Number, default: null },

    // "received": acuse Estado 0. "not_received": acuse Estado 1 con motivo.
    status: { type: String, enum: ["received", "not_received"], required: true },
    // 1 especificación, 2 firma digital, 3 envío duplicado, 4 RNC comprador no corresponde.
    notReceivedCode: { type: String, default: null },
    problems: { type: [String], default: [] },
    signatureValid: { type: Boolean, default: null },
    signerSubject: { type: String, default: null },

    xml: { type: String, default: null },
    xmlSha256: { type: String, default: null },
    acuse: {
        xml: { type: String, default: null },
        fechaHora: { type: String, default: null },
    },

    commercial: {
        status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
        reason: { type: String, default: null },
        decidedAt: { type: Date, default: null },
        decidedBy: { type: String, default: null },
        acecfXml: { type: String, default: null },
        // Envío del ACECF al emisor según el directorio de la DGII.
        issuerDelivery: {
            status: { type: String, enum: [null, "pending", "delivered", "not_electronic", "failed", "skipped"], default: null },
            attempts: { type: Number, default: 0 },
            nextAttemptAt: { type: Date, default: null },
            lockedUntil: { type: Date, default: null },
            lastError: { type: String, default: null },
            deliveredAt: { type: Date, default: null },
        },
        dgii: {
            sentAt: { type: Date, default: null },
            ok: { type: Boolean, default: null },
            codigo: { type: String, default: null },
            estado: { type: String, default: null },
            mensajes: { type: [String], default: [] },
        },
    },

    remoteIp: { type: String, default: null },
}, { timestamps: true });

// Un mismo e-CF solo se acepta una vez por restaurante (los reenvíos se responden como duplicados).
receivedEcfSchema.index(
    { tenantId: 1, rncEmisor: 1, eNCF: 1 },
    { unique: true, partialFilterExpression: { status: "received" } }
);
receivedEcfSchema.index({ tenantId: 1, createdAt: -1 });

module.exports = mongoose.model("ReceivedEcf", receivedEcfSchema);
