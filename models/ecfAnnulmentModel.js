"use strict";
// Anulaciones de rangos de e-NCF no utilizados (formato ANECF) enviadas a la DGII.
const mongoose = require("mongoose");

const ecfAnnulmentSchema = new mongoose.Schema({
    tenantId: { type: String, required: true, index: true },
    environment: { type: String, required: true },
    ranges: [{
        tipo: { type: String, required: true },
        desde: { type: String, required: true },
        hasta: { type: String, required: true },
        cantidad: { type: Number, required: true },
    }],
    total: { type: Number, required: true },
    status: { type: String, enum: ["sent", "failed", "simulated"], required: true },
    xml: { type: String, default: null },
    dgii: {
        ok: { type: Boolean, default: null },
        httpStatus: { type: Number, default: null },
        codigo: { type: String, default: null },
        nombre: { type: String, default: null },
        mensajes: { type: [String], default: [] },
    },
    createdBy: { type: String, default: null },
}, { timestamps: true });

ecfAnnulmentSchema.index({ tenantId: 1, createdAt: -1 });

module.exports = mongoose.model("EcfAnnulment", ecfAnnulmentSchema);
