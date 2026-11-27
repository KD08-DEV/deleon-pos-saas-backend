"use strict";
// Semillas de autenticación entregadas por el servicio público del receptor.
// Duran pocos minutos y se usan una sola vez; MongoDB las borra solas (TTL).
const mongoose = require("mongoose");

const ecfReceptorSeedSchema = new mongoose.Schema({
    receptorKey: { type: String, required: true, index: true },
    valueHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
}, { timestamps: true });

ecfReceptorSeedSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600 });

module.exports = mongoose.model("EcfReceptorSeed", ecfReceptorSeedSchema);
