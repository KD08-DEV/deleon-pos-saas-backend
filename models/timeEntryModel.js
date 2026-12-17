const mongoose = require("mongoose");

// Registro de entrada/salida de un empleado (reloj de asistencia).
// Una sola entrada abierta por empleado y empresa (índice único parcial).
const breakSchema = new mongoose.Schema({
    startAt: { type: Date, required: true },
    endAt: { type: Date, default: null },
}, { _id: false });

const editSchema = new mongoose.Schema({
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    byName: { type: String, default: "" },
    reason: { type: String, required: true, maxlength: 300 },
    before: { clockInAt: Date, clockOutAt: Date, breakMinutes: Number },
}, { _id: false });

const timeEntrySchema = new mongoose.Schema({
    tenantId: { type: String, required: true, index: true },
    clientId: { type: String, required: true, default: "default", index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    employeeName: { type: String, default: "", trim: true },
    roleName: { type: String, default: "" },
    clockInAt: { type: Date, required: true, index: true },
    clockOutAt: { type: Date, default: null },
    // true mientras la jornada está abierta (para el índice único parcial).
    open: { type: Boolean, default: true },
    breaks: { type: [breakSchema], default: [] },
    // Descanso agregado a mano por el administrador (minutos), además de los registrados.
    manualBreakMinutes: { type: Number, default: 0, min: 0 },
    source: { type: String, enum: ["clock", "manual"], default: "clock" },
    note: { type: String, default: "", maxlength: 300 },
    edits: { type: [editSchema], default: [] },
}, { timestamps: true });

timeEntrySchema.index(
    { tenantId: 1, userId: 1 },
    { unique: true, partialFilterExpression: { open: true } }
);
timeEntrySchema.index({ tenantId: 1, clientId: 1, clockInAt: -1 });

module.exports = mongoose.model("TimeEntry", timeEntrySchema);
