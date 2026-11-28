const express = require("express");
const router = express.Router();
const multer = require("multer");
const path = require("path");

const verifyToken = require("../middlewares/tokenVerification");
const requireScope = require("../middlewares/scope");
const requireRole = require("../middlewares/requireRole");
const { requireFeature } = require("../middlewares/requirePlan");
const requireDominicanFiscal = require("../middlewares/requireDominicanFiscal");
const {requireEcfPermission} = require("../middlewares/requireEcfPermission");

const { exportAllInvoices } = require("../controllers/reportExportController");
const { exportExcel } = require("../controllers/reportExportController");
const { getFinanceSummary } = require("../controllers/summaryController");
const { listCashCloseFiscalDocuments } = require("../controllers/cashCloseFiscalDocumentsController");
const { listEcfIncidents } = require("../controllers/ecfIncidentController");
const { getEcfBranchOverview } = require("../controllers/ecfBranchOverviewController");
const { downloadEcfXml, exportEcfXmlZip } = require("../controllers/ecfXmlExportController");
const ecfReceptorAdmin = require("../controllers/ecfReceptorAdminController");
const {
    getEcfProfile,
    updateEcfProfile,
    uploadEcfCertificate,
} = require("../controllers/ecfAdminController");
const {
    listReceivables,
    getReceivableSummary,
    getReceivableCashSummary,
    addReceivablePayment,
    voidReceivable,
} = require("../controllers/accountReceivableController");

const {
    getCashSessionByDate,
    getCurrentCashSession,
    getPendingCashSession,
    openCashSession,
    closeCashSession,
    addCashToSession,
    adjustOpeningFloat,
    getCashSessionsRange,
    adjustCashSessionClosing,
} = require("../controllers/cashSessionController");
const {
    uploadTenantLogo,
    deleteTenantLogo,
} = require("../controllers/adminController");

const uploadLogo = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 2 * 1024 * 1024, // 2MB
    },
    fileFilter: (req, file, cb) => {
        const allowed = ["image/png", "image/jpeg", "image/jpg"];

        if (!allowed.includes(file.mimetype)) {
            return cb(new Error("Formato inválido. Usa PNG, JPG o JPEG."));
        }

        cb(null, true);
    },
});


const { getManagerCodeStatus, setManagerCode } = require("../controllers/adminController");

const {
    listRegisters,
    createRegister,
    updateRegister,
    toggleRegister,
} = require("../controllers/registerController");

const {
    getReports,
    getEmployees,
    getUsers,
    getUsage,
    getFiscalConfig,
    updateFiscalConfig,
    updateEmployee,
} = require("../controllers/adminController");

const {
    getSuppliers,
    createSupplier,
    updateSupplier,
    deleteSupplier,
} = require("../controllers/supplierController");

const {
    listPurchases,
    createPurchase,
    addPurchasePayment,
} = require("../controllers/purchaseController");

const {
    getCategories,
    createCategory,
    updateCategory,
    deleteCategory,
} = require("../controllers/inventoryCategoryController");

const {
    listExpenseCategories,
    createExpenseCategory,
    updateExpenseCategory,
    deleteExpenseCategory,
    listExpenses,
    createExpense,
    updateExpense,
    voidExpense,
} = require("../controllers/expenseController");

const {
    listPayrollRuns,
    getPayrollRun,
    createPayrollRun,
    updatePayrollRun,
    postPayrollRun,
} = require("../controllers/payrollController");



const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 5 * 1024 * 1024,
    },
    fileFilter: (req, file, cb) => {
        const allowed = [".p12", ".pfx"];
        const ext = path.extname(file.originalname || "").toLowerCase();

        if (!allowed.includes(ext)) {
            return cb(new Error("INVALID_CERTIFICATE_EXTENSION"));
        }

        cb(null, true);
    },
});
// Panel admin: nivel tenant
router.use(verifyToken);
const requireMembershipPermission = (permissionPath) => {
    return (req, res, next) => {
        const role = String(
            req.scope?.membership?.role ||
            req.user?.role ||
            ""
        ).trim();

        // Owner/Admin siempre pasan.
        if (
            ["Owner", "Admin", "SuperAdmin"].includes(role)
        ) {
            return next();
        }

        const permissions =
            req.scope?.membership?.permissions || {};

        const allowed = String(permissionPath || "")
            .split(".")
            .reduce(
                (acc, key) =>
                    acc && acc[key] !== undefined
                        ? acc[key]
                        : undefined,
                permissions
            ) === true;

        if (!allowed) {
            return res.status(403).json({
                success: false,
                message: "No tienes permiso para acceder a este módulo.",
                code: "PERMISSION_DENIED",
            });
        }

        return next();
    };
};
// =======================
// LOGO DEL NEGOCIO / FACTURA
// =======================

const handleUploadLogo = (req, res, next) => {
    uploadLogo.single("logo")(req, res, (err) => {
        if (!err) return next();

        if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(413).json({
                success: false,
                message: "El logo no puede pesar más de 2MB.",
            });
        }

        return res.status(400).json({
            success: false,
            message: err.message || "Archivo inválido. Usa PNG, JPG o JPEG.",
        });
    });
};

router.post(
    "/tenant-logo",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    handleUploadLogo,
    uploadTenantLogo
);

router.delete(
    "/tenant-logo",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    deleteTenantLogo
);

// Consulta fiscal de SOLO LECTURA para el cierre. No mueve efectivo ni modifica comprobantes.
router.get(
    "/cash-close/fiscal-documents",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    // Historial de cierre de SOLO lectura: accesible en la sucursal activa
    // incluso si allí está desactivado e-CF. Nunca habilita emisión/conciliación.
    requireDominicanFiscal({ branchRead: true }),
    listCashCloseFiscalDocuments
);

// Descarga de XML firmados (uno o ZIP por rango). Solo lectura; tenant y
// sucursal vienen de requireScope. Útil para la certificación DGII y para
// conservar y entregar los comprobantes.
// Receptor electrónico: servicios públicos, e-CF recibidos y aprobación comercial.
// Solo dueño y administrador; el tenant sale de requireScope.
const receptorGuards = [
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    requireDominicanFiscal({ branchRead: true }),
];
router.get("/ecf/receptor", ...receptorGuards, ecfReceptorAdmin.getReceptorConfig);
router.post("/ecf/receptor", ...receptorGuards, ecfReceptorAdmin.updateReceptorConfig);
router.get("/ecf/received", ...receptorGuards, ecfReceptorAdmin.listReceived);
router.get("/ecf/received/:id/xml", ...receptorGuards, ecfReceptorAdmin.downloadReceivedXml);
router.post("/ecf/received/:id/commercial", ...receptorGuards, ecfReceptorAdmin.decideCommercial);
router.get("/ecf/commercial-approvals", ...receptorGuards, ecfReceptorAdmin.listReceivedApprovals);

// Operaciones e-CF: anulación de secuencias y seguimiento automático (bloque 6).
const ecfOperationsAdmin = require("../controllers/ecfOperationsAdminController");
router.get("/ecf/annulments", ...receptorGuards, ecfOperationsAdmin.listAnnulments);
router.post("/ecf/annulments", ...receptorGuards, ecfOperationsAdmin.createAnnulment);
router.get("/ecf/annulments/:id/xml", ...receptorGuards, ecfOperationsAdmin.downloadAnnulmentXml);
router.get("/ecf/sync", ...receptorGuards, ecfOperationsAdmin.getSyncOverview);
router.post("/ecf/sync/:id/retry", ...receptorGuards, ecfOperationsAdmin.retrySync);
router.get("/ecf/certification-guide", ...receptorGuards, ecfOperationsAdmin.getCertificationGuide);
router.post("/ecf/certification-guide/:key", ...receptorGuards, ecfOperationsAdmin.markCertificationStep);
// Pruebas de firma y de comunicación con otros receptores (sin la DGII).
router.post("/ecf/test/signature", ...receptorGuards, ecfOperationsAdmin.testSignature);
router.post("/ecf/test/send-ecf", ...receptorGuards, ecfOperationsAdmin.testSendEcf);
router.post("/ecf/test/send-approval/:id", ...receptorGuards, ecfOperationsAdmin.testSendApproval);

router.get(
    "/ecf/documents/export",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    requireDominicanFiscal({ branchRead: true }),
    exportEcfXmlZip
);

router.get(
    "/ecf/documents/:documentId/xml",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    requireDominicanFiscal({ branchRead: true }),
    downloadEcfXml
);

// Consulta fiscal administrativa sin reenvío, modificación ni cambio de secuencia.
router.get(
    "/ecf/incidents",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    // Historial read-only por tenant/sede, incluso si la sede apagó e-CF.
    // Nunca autoriza editar el perfil global, emitir ni conciliar documentos.
    requireDominicanFiscal({ branchRead: true }),
    listEcfIncidents
);

// Vista agregada y de solo lectura. Owner activo, tenant validado por requireScope.
// No acepta filtros de tenant/sucursal enviados por el usuario.
router.get(
    "/ecf/branch-overview",
    requireScope({ level: "tenant" }),
    requireRole("Owner"),
    requireFeature("fiscal"),
    requireDominicanFiscal({ branchRead: true }),
    getEcfBranchOverview
);

// =======================
// REPORTES BÁSICOS
// =======================

router.get(
    "/reports",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    getReports
);

router.get(
    "/usage",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    getUsage
);

// Exportaciones: Estándar / Premium / Pro
router.get(
    "/reports/export/invoices",
    requireScope({ level: "tenant" }),
    requireFeature("advancedReports"),
    requireRole("Owner", "Admin", "Cajera"),
    exportAllInvoices
);

router.get(
    "/reports/export/excel",
    requireScope({ level: "tenant" }),
    requireFeature("advancedReports"),
    requireRole("Owner", "Admin", "Cajera"),
    exportExcel
);

// =======================
// EMPLEADOS
// =======================

router.get(
    "/employees",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    getEmployees
);

router.get(
    "/users",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    getUsers
);

router.patch(
    "/employees/:id",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    updateEmployee
);

// =======================
// FISCAL / NCF
// =======================

// GET queda abierto porque el frontend lo usa para cargar tax, propina, checkout, pre-factura, etc.
router.get(
    "/fiscal-config",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera", "Camarero"),
    getFiscalConfig
);

// PATCH solo Premium / Pro
router.patch(
    "/fiscal-config",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    updateFiscalConfig
);

router.get(
    "/ecf/profile",
    requireScope({ level: "tenant" }),
    requireFeature("fiscal"),
    requireDominicanFiscal({ branchRead: true }),
    requireRole("Owner", "Admin"),
    requireEcfPermission("manage"),
    getEcfProfile
);

router.post(
    "/ecf/profile/certificate",
    requireScope({ level: "tenant" }),
    requireFeature("fiscal"),
    requireDominicanFiscal(),
    requireRole("Owner", "Admin"),
    requireEcfPermission("manage"),
    upload.single("certificate"),
    uploadEcfCertificate
);

router.patch(
    "/ecf/profile",
    requireScope({ level: "tenant" }),
    requireFeature("fiscal"),
    requireDominicanFiscal(),
    requireRole("Owner", "Admin"),
    requireEcfPermission("manage"),
    updateEcfProfile
);

// =======================
// PROVEEDORES - Estándar / Premium / Pro
// =======================

router.get(
    "/suppliers",
    requireScope({ level: "tenant" }),
    requireFeature("suppliers"),
    requireRole("Owner", "Admin", "Cajera", "Camarero"),
    getSuppliers
);

router.post(
    "/suppliers",
    requireScope({ level: "tenant" }),
    requireFeature("suppliers"),
    requireRole("Owner", "Admin"),
    createSupplier
);

router.put(
    "/suppliers/:id",
    requireScope({ level: "tenant" }),
    requireFeature("suppliers"),
    requireRole("Owner", "Admin"),
    updateSupplier
);

router.delete(
    "/suppliers/:id",
    requireScope({ level: "tenant" }),
    requireFeature("suppliers"),
    requireRole("Owner", "Admin"),
    deleteSupplier
);

// =======================
// CATEGORÍAS DE INVENTARIO - Estándar / Premium / Pro
// =======================

router.get(
    "/inventory/categories",
    requireScope({ level: "tenant" }),
    getCategories
);

router.post(
    "/inventory/categories",
    requireScope({ level: "tenant" }),
    requireFeature("inventoryCategories"),
    requireRole("Owner", "Admin"),
    createCategory
);

router.put(
    "/inventory/categories/:id",
    requireScope({ level: "tenant" }),
    requireFeature("inventoryCategories"),
    requireRole("Owner", "Admin"),
    updateCategory
);

router.delete(
    "/inventory/categories/:id",
    requireScope({ level: "tenant" }),
    requireFeature("inventoryCategories"),
    requireRole("Owner", "Admin"),
    deleteCategory
);

// =======================
// CAJA - disponible desde Emprendedor
// =======================

router.get(
    "/cash-session/pending-close",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    getPendingCashSession
);

router.get(
    "/cash-session/current",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    getCurrentCashSession
);

router.post(
    "/cash-session/open",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    openCashSession
);

router.post(
    "/cash-session/close",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    closeCashSession
);

router.get(
    "/cash-session",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    getCashSessionByDate
);

router.get(
    "/cash-session/range",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    getCashSessionsRange
);

router.post(
    "/cash-session/add",
    requireScope({ level: "client" }),
    requireRole("Owner", "Admin"),
    addCashToSession
);

router.patch(
    "/cash-session/adjust",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    adjustOpeningFloat
);

router.patch(
    "/cash-session/close-adjust",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    adjustCashSessionClosing
);

// =======================
// REGISTROS / CAJAS
// =======================

// Se deja el listado abierto porque Emprendedor puede tener 1 caja.
// Los límites de cantidad deben controlarse en registerController.
router.get(
    "/registers",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin", "Cajera"),
    listRegisters
);

router.post(
    "/registers",
    requireScope({ level: "client" }),
    requireRole("Owner", "Admin"),
    createRegister
);

router.put(
    "/registers/:id",
    requireScope({ level: "client" }),
    requireRole("Owner", "Admin"),
    updateRegister
);

router.patch(
    "/registers/:id/toggle",
    requireScope({ level: "client" }),
    requireRole("Owner", "Admin"),
    toggleRegister
);

// =======================
// MANAGER CODE
// =======================

router.get(
    "/manager-code",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    getManagerCodeStatus
);

router.patch(
    "/manager-code",
    requireScope({ level: "tenant" }),
    requireRole("Owner", "Admin"),
    setManagerCode
);

// =======================
// COMPRAS - Estándar / Premium / Pro
// =======================

router.get(
    "/purchases",
    requireScope({ level: "tenant" }),
    requireFeature("purchases"),
    requireRole("Owner", "Admin", "Cajera"),
    listPurchases
);

router.post(
    "/purchases",
    requireScope({ level: "tenant" }),
    requireFeature("purchases"),
    requireRole("Owner", "Admin"),
    createPurchase
);

router.post(
    "/purchases/:id/payments",
    requireScope({ level: "tenant" }),
    requireFeature("purchases"),
    requireRole("Owner", "Admin"),
    addPurchasePayment
);


// =======================
// GASTOS - Pro
// =======================

router.get(
    "/expense-categories",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin", "Cajera","mesero"),
    listExpenseCategories
);

router.post(
    "/expense-categories",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin", "Cajera"),
    createExpenseCategory
);

router.put(
    "/expense-categories/:id",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin", "Cajera"),
    updateExpenseCategory
);

router.delete(
    "/expense-categories/:id",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin"),
    deleteExpenseCategory
);

router.get(
    "/expenses",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin", "Cajera"),
    listExpenses
);

router.post(
    "/expenses",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin", "Cajera"),
    createExpense
);

router.put(
    "/expenses/:id",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin", "Cajera"),
    updateExpense
);

router.patch(
    "/expenses/:id/void",
    requireScope({ level: "tenant" }),
    requireFeature("expenses"),
    requireRole("Owner", "Admin", "Cajera"),
    voidExpense
);

// =======================
// NÓMINA - Pro
// =======================

router.get(
    "/payroll/runs",
    requireScope({ level: "tenant" }),
    requireFeature("payroll"),
    requireRole("Owner", "Admin"),
    listPayrollRuns
);

router.get(
    "/payroll/runs/:id",
    requireScope({ level: "tenant" }),
    requireFeature("payroll"),
    requireRole("Owner", "Admin"),
    getPayrollRun
);

router.post(
    "/payroll/runs",
    requireScope({ level: "tenant" }),
    requireFeature("payroll"),
    requireRole("Owner", "Admin"),
    createPayrollRun
);

router.put(
    "/payroll/runs/:id",
    requireScope({ level: "tenant" }),
    requireFeature("payroll"),
    requireRole("Owner", "Admin"),
    updatePayrollRun
);

router.post(
    "/payroll/runs/:id/post",
    requireScope({ level: "tenant" }),
    requireFeature("payroll"),
    requireRole("Owner", "Admin"),
    postPayrollRun
);

// =======================
// RESUMEN FINANCIERO - Pro
// =======================

router.get(
    "/summary",
    requireScope({ level: "tenant" }),
    requireFeature("financeSummary"),
    requireRole("Owner", "Admin", "Cajera"),
    getFinanceSummary
);
// =======================
// CUENTAS POR COBRAR
// =======================

router.get(
    "/accounts-receivable/cash-summary",
    requireScope({ level: "tenant" }),
    requireFeature("accountsReceivable"),
    requireRole("Owner", "Admin", "Cajera"),
    requireMembershipPermission("accountsReceivable.view"),
    getReceivableCashSummary
);

router.get(
    "/accounts-receivable",
    requireScope({ level: "tenant" }),
    requireFeature("accountsReceivable"),
    requireRole("Owner", "Admin", "Cajera"),
    requireMembershipPermission("accountsReceivable.view"),
    listReceivables
);

router.get(
    "/accounts-receivable/summary",
    requireScope({ level: "tenant" }),
    requireFeature("accountsReceivable"),
    requireRole("Owner", "Admin", "Cajera"),
    requireMembershipPermission("accountsReceivable.view"),
    getReceivableSummary
);

router.post(
    "/accounts-receivable/:id/payments",
    requireScope({ level: "tenant" }),
    requireFeature("accountsReceivable"),
    requireRole("Owner", "Admin", "Cajera"),
    requireMembershipPermission("accountsReceivable.view"),
    addReceivablePayment
);

router.patch(
    "/accounts-receivable/:id/void",
    requireScope({ level: "tenant" }),
    requireFeature("accountsReceivable"),
    requireRole("Owner", "Admin"),
    voidReceivable
);

module.exports = router;