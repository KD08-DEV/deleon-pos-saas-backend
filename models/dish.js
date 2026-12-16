const mongoose = require("mongoose");
const removableIngredientSchema = new mongoose.Schema(
    {
        ingredientDishId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "dish",
            default: null,
        },

        name: {
            type: String,
            required: true,
            trim: true,
        },

        active: {
            type: Boolean,
            default: true,
        },
    },
    {
        _id: true,
    }
);

const productExtraSchema = new mongoose.Schema(
    {
        extraDishId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "dish",
            default: null,
        },

        name: {
            type: String,
            required: true,
            trim: true,
        },

        price: {
            type: Number,
            default: 0,
            min: 0,
        },

        maxQuantity: {
            type: Number,
            default: 5,
            min: 1,
        },

        active: {
            type: Boolean,
            default: true,
        },
    },
    {
        _id: true,
    }
);
const dishSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true },

        // Para platos (menú). Para inventario lo dejaremos en 0 / "Inventario"
        price: { type: Number, required: true, min: 0 },
        category: { type: String, required: true, trim: true },
        // ======================================================
// IMPUESTO DEL PRODUCTO
// ======================================================
//
// null = utilizar impuesto predeterminado del tenant.
//
// Si tiene un ID:
// utilizar específicamente ese impuesto.
//
// Para productos exentos NO usamos un boolean especial.
// Se asigna un impuesto configurado con 0%.
// ======================================================

        taxId: {
            type: String,
            trim: true,
            default: null,
            index: true,
        },
        // ======================================================
// TRATAMIENTO DEL IMPUESTO EN EL PRECIO
// ======================================================
//
// null  = heredar del impuesto configurado
// true  = impuesto incluido en el precio
// false = impuesto se agrega encima del precio
//
// Esto permite que dos productos con el mismo impuesto
// tengan diferente tratamiento de precio.
// ======================================================

        taxIncludedOverride: {
            type: Boolean,
            default: null,
        },
        // ======================================================
// CARGOS POR SERVICIO / PROPINA LEGAL APLICABLES
// ======================================================
//
// ALL    = aplican todos los cargos activos (comportamiento anterior)
// CUSTOM = solo aplican los cargos de serviceChargeIds
//          (lista vacía = no aplica ningún cargo a este producto)
// ======================================================

        serviceChargeMode: {
            type: String,
            enum: ["ALL", "CUSTOM"],
            default: "ALL",
        },
        serviceChargeIds: {
            type: [String],
            default: [],
        },
        imageUrl: { type: String, default: "" },

        productionArea: {
            type: String,
            enum: ["kitchen", "bar", "other"],
            default: "kitchen",
            index: true,
        },

        // Inventario
        inventoryCategoryId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "InventoryCategory",
            default: null,
            index: true,
        },

        // Compatibilidad con lógica vieja.
        // Se mantiene para no romper datos actuales.
        isInventoryItem: { type: Boolean, default: false, index: true },

        // Nueva clasificación clara de inventario:
        // none       = plato normal, no descuenta inventario
        // direct     = producto vendible con stock directo
        // ingredient = ingrediente/insumo para recetas
        // recipe     = plato que descuenta ingredientes
        inventoryType: {
            type: String,
            enum: ["none", "direct", "ingredient", "recipe"],
            default: "none",
            index: true,
        },

        // Solo aplica para productos que sí manejan stock:
        // direct e ingredient.
        // Esto permite que una venta/salida deje el stock en negativo.
        allowNegativeStock: {
            type: Boolean,
            default: true,
            index: true,
        },

        // unidad del artículo
        unit: { type: String, enum: ["unidad", "lb", "kg"], default: "unidad" },

        // proveedor actual (opcional)
        supplierId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Supplier",
            default: null,
            index: true,
        },

        // soft delete
        isArchived: { type: Boolean, default: false, index: true },

        // Stock y costos
        stockCurrent: { type: Number, default: null },
        stockMin: { type: Number, default: null },
        // Vencimiento: días de vida por defecto al darle entrada (0/null = no vence)
        shelfLifeDays: { type: Number, default: null, min: 0 },
        // Avisar cuando falten estos días o menos para vencer
        expiryAlertDays: { type: Number, default: 2, min: 0 },
        lastCost: { type: Number, default: null },
        avgCost: { type: Number, default: null },

        // Ventas por peso (menú)
        sellMode: { type: String, enum: ["unit", "weight"], default: "unit" },
        weightUnit: { type: String, enum: ["lb", "kg"], default: "lb" },
        pricePerLb: { type: Number, default: null },

        // ID del plato en el catálogo maestro; el plato local mantiene su propio _id.
        menuSourceDishId: { type: mongoose.Schema.Types.ObjectId, ref: "dish", default: null, index: true },
        tenantId: { type: String, required: true, index: true },
        clientId: { type: String, required: true, index: true },

        allowCustomPrice: { type: Boolean, default: false, index: true },
        // Extras e ingredientes que el cliente puede retirar
        customization: {
            enabled: {
                type: Boolean,
                default: false,
            },

            removableIngredients: {
                type: [removableIngredientSchema],
                default: [],
            },

            extras: {
                type: [productExtraSchema],
                default: [],
            },
        },
        recipe: [
            {
                ingredientDishId: {
                    type: mongoose.Schema.Types.ObjectId,
                    ref: "dish",
                    required: true,
                },
                qty: { type: Number, required: true, min: 0.0001 },
                unit: { type: String, default: "unidad" },
            },
        ],
    },
    { timestamps: true }
);

// permitir mismo name para plato vs inventario
dishSchema.index(
    { tenantId: 1, clientId: 1, category: 1, name: 1, isInventoryItem: 1 },
    { unique: true }
);

// Una sola copia local por plato del catálogo principal y sucursal.
dishSchema.index({ tenantId: 1, clientId: 1, menuSourceDishId: 1 },
    { unique: true, partialFilterExpression: { menuSourceDishId: { $type: "objectId" } } });

module.exports = mongoose.model("dish", dishSchema);
