const mongoose = require("mongoose");

// ======================================================
// LOTE DE INVENTARIO (cada entrada / compra)
// ======================================================
// Guarda cuándo entró, cuánto entró, a qué costo y cuándo vence.
// La cantidad que queda de cada lote se calcula con FIFO sobre el
// stock actual del producto (lo más viejo se consume primero),
// para no tocar cada punto del sistema que descuenta inventario.
// ======================================================
const inventoryLotSchema = new mongoose.Schema(
    {
        tenantId: { type: String, required: true, index: true },
        clientId: { type: String, default: "default", index: true },

        itemId: { type: mongoose.Schema.Types.ObjectId, ref: "dish", required: true, index: true },
        movementId: { type: mongoose.Schema.Types.ObjectId, ref: "InventoryMovement", default: null, index: true },

        qtyIn: { type: Number, required: true, min: 0 },
        unitCost: { type: Number, default: null },

        receivedAt: { type: Date, default: Date.now, index: true },
        expiresAt: { type: Date, default: null, index: true },

        lotCode: { type: String, default: "", trim: true },
        note: { type: String, default: "", trim: true },

        // Lote descartado manualmente (ej.: vencido y botado)
        discardedAt: { type: Date, default: null },
        discardedQty: { type: Number, default: 0 },

        createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    },
    { timestamps: true }
);

inventoryLotSchema.index({ tenantId: 1, clientId: 1, itemId: 1, receivedAt: -1 });
inventoryLotSchema.index({ tenantId: 1, clientId: 1, expiresAt: 1 });

module.exports = mongoose.model("InventoryLot", inventoryLotSchema);
