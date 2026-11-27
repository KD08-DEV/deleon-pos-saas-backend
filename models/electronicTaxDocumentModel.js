const mongoose = require("mongoose");

const electronicTaxDocumentSchema = new mongoose.Schema(
    {
        tenantId: { type: String, required: true, index: true },
        clientId: { type: String, required: true, default: "default", index: true },

        orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null, index: true },
        invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice", default: null, index: true },

        sourceDocumentType: {
            type: String,
            enum: ["ORDER", "INVOICE", "ECF_ADJUSTMENT"],
            default: "ORDER",
        },

        ecf: {
            documentType: {
                type: String,
                enum: ["31", "32", "33", "34", "41", "43", "44", "45", "46", "47"],
                required: true,
            },
            // Entorno inmóvil capturado al EMITIR, no el entorno actual del tenant.
            // Antiguos documentos conservan null y requieren revisión antes de reconciliar.
            environment: { type: String, enum: ["internal_sandbox", "dgii_pre_certification", "dgii_certification", "dgii_production"], default: undefined },
            sequenceNumber: { type: Number, default: null },
            eNCF: { type: String, default: null },
            status: {
                type: String,
                enum: [
                    "draft",
                    "xml_generated",
                    "signed",
                    "submitted",
                    "track_received",
                    "accepted",
                    "accepted_with_observation",
                    "rejected",
                    "cancelled",
                ],
                default: "draft",
            },
            trackId: { type: String, default: null },
            securityCode: { type: String, default: null },
            qrUrl: { type: String, default: null },
            fechaHoraFirma: { type: String, default: null },
            // Copiados del XML al emitir (dd-MM-AAAA) para la representación impresa.
            fechaEmision: { type: String, default: null },
            fechaVencimientoSecuencia: { type: String, default: null },
        },

        reference: {
            modifiedDocumentId: {
                type: mongoose.Schema.Types.ObjectId,
                ref: "ElectronicTaxDocument",
                default: null,
                index: true,
            },
            modifiedOrderId: {
                type: mongoose.Schema.Types.ObjectId,
                ref: "Order",
                default: null,
                index: true,
            },
            modifiedENCF: { type: String, default: null },
            modifiedDate: { type: String, default: null },
            modificationCode: { type: String, default: null },
            reason: { type: String, default: null },
        },
        issuer: {
            rnc: { type: String, default: null },
            legalName: { type: String, default: null },
            commercialName: { type: String, default: null },
        },

        customer: {
            name: { type: String, default: null },
            document: { type: String, default: null },
            documentType: {
                type: String,
                enum: ["RNC", "CEDULA", "NONE", null],
                default: null,
            },
        },

        totals: {
            subtotal: { type: Number, default: 0 },
            tax: { type: Number, default: 0 },
            tip: { type: Number, default: 0 },
            tipRate: { type: Number, default: null },
            discount: { type: Number, default: 0 },
            total: { type: Number, default: 0 },
            // Snapshot fiscal para nuevos documentos, sin modificar los antiguos.
            fiscalSummaryVersion: { type: Number, default: null },
            taxable18: { type: Number, default: null },
            taxable16: { type: Number, default: null },
            exempt: { type: Number, default: null },
            itbis18: { type: Number, default: null },
            itbis16: { type: Number, default: null },
            deliveryFee: { type: Number, default: null },
        },


        // Seguimiento automático con la DGII (consulta de estado y contingencia).
        dgiiSync: {
            checks: { type: Number, default: 0 },
            lastCheckedAt: { type: Date, default: null },
            nextCheckAt: { type: Date, default: null },
            lockedUntil: { type: Date, default: null },
            lastError: { type: String, default: null },
            resubmittedAt: { type: Date, default: null },
            gaveUpAt: { type: Date, default: null },
        },

        // Envío del e-CF aceptado al comprador cuando es receptor electrónico
        // (directorio DGII), con el acuse de recibo que devuelve.
        receptorDelivery: {
            status: {
                type: String,
                enum: [null, "pending", "delivered", "not_received", "not_electronic", "failed", "skipped"],
                default: null,
            },
            attempts: { type: Number, default: 0 },
            nextAttemptAt: { type: Date, default: null },
            lockedUntil: { type: Date, default: null },
            lastAttemptAt: { type: Date, default: null },
            lastError: { type: String, default: null },
            receptorName: { type: String, default: null },
            urlRecepcion: { type: String, default: null },
            acuseEstado: { type: String, default: null },
            acuseCodigo: { type: String, default: null },
            acuseXml: { type: String, default: null },
            deliveredAt: { type: Date, default: null },
        },

        // Última aprobación o rechazo comercial recibido del comprador (ACECF).
        commercialApproval: {
            estado: { type: String, default: null },
            motivoRechazo: { type: String, default: null },
            fechaHora: { type: String, default: null },
            receivedAt: { type: Date, default: null },
        },

        xml: {
            raw: { type: String, default: null },
            signed: { type: String, default: null },
            // Resumen de Factura de Consumo firmado que se envió a la DGII (E32 < 250 mil).
            rfceSigned: { type: String, default: null },
            hash: { type: String, default: null },
        },


        dgiiResponse: {
            raw: { type: mongoose.Schema.Types.Mixed, default: null },
            code: { type: String, default: null },
            message: { type: String, default: null },
            receivedAt: { type: Date, default: null },
        },

        timestampsFlow: {
            generatedAt: { type: Date, default: null },
            signedAt: { type: Date, default: null },
            submittedAt: { type: Date, default: null },
            acceptedAt: { type: Date, default: null },
            rejectedAt: { type: Date, default: null },
        },

        errorLog: {
            type: [String],
            default: [],
        },
    },
    { timestamps: true }
);

electronicTaxDocumentSchema.index({ tenantId: 1, clientId: 1, "ecf.eNCF": 1 });
// Unicidad COMPARTIDA por contribuyente, entre todas sus sucursales.
// Se aplica a documentos nuevos con entorno explícito. Los históricos sin
// 'ecf.environment' quedan fuera; revisar sus duplicados por separado.
electronicTaxDocumentSchema.index(
    { tenantId: 1, "ecf.environment": 1, "ecf.eNCF": 1 },
    {
        unique: true,
        name: "ecf_new_tenant_environment_encf_unique",
        partialFilterExpression: {
            "ecf.environment": { $type: "string" },
            "ecf.eNCF": { $type: "string" },
        },
    }
);
electronicTaxDocumentSchema.index({ tenantId: 1, clientId: 1, "ecf.trackId": 1 });
electronicTaxDocumentSchema.index({ tenantId: 1, clientId: 1, createdAt: -1 });

electronicTaxDocumentSchema.index({
    tenantId: 1,
    clientId: 1,
    orderId: 1,
    sourceDocumentType: 1,
    "ecf.documentType": 1,
    createdAt: -1,
});
module.exports = mongoose.model("ElectronicTaxDocument", electronicTaxDocumentSchema);