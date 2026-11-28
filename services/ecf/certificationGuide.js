"use strict";

// Guía de certificación del contribuyente como emisor electrónico
// (modalidad: software propio o externo con certificación individual).
// Cada paso se marca solo cuando el sistema lo puede comprobar con datos
// reales; los pasos que se hacen en el portal de la DGII los marca el negocio.
const ElectronicTaxDocument = require("../../models/electronicTaxDocumentModel");
const ReceivedEcf = require("../../models/receivedEcfModel");

const DAY = 24 * 3600 * 1000;
const MANUAL_KEYS = Object.freeze(["adminUser", "application", "printedRepresentation", "urlsRegistered", "swornStatement", "ncfRange"]);
const ACCEPTED = ["accepted", "accepted_with_observation"];

const onlyDigits = (v) => String(v ?? "").replace(/\D/g, "");

async function loadCounts(tenantId, deps = {}) {
    const Docs = deps.ElectronicTaxDocument || ElectronicTaxDocument;
    const Received = deps.ReceivedEcf || ReceivedEcf;
    const [preAccepted, certAccepted, certRejected, certTypes, certReceived, certApprovals] = await Promise.all([
        Docs.countDocuments({ tenantId, "ecf.environment": "dgii_pre_certification", "ecf.status": { $in: ACCEPTED } }),
        Docs.countDocuments({ tenantId, "ecf.environment": "dgii_certification", "ecf.status": { $in: ACCEPTED } }),
        Docs.countDocuments({ tenantId, "ecf.environment": "dgii_certification", "ecf.status": "rejected" }),
        Docs.distinct("ecf.documentType", { tenantId, "ecf.environment": "dgii_certification", "ecf.status": { $in: ACCEPTED } }),
        Received.countDocuments({ tenantId, environment: "dgii_certification", status: "received" }),
        Received.countDocuments({ tenantId, environment: "dgii_certification", "commercial.status": { $in: ["approved", "rejected"] }, "commercial.dgii.ok": true }),
    ]);
    return { preAccepted, certAccepted, certRejected, certTypes: (certTypes || []).sort(), certReceived, certApprovals };
}

/**
 * Arma la lista de pasos.
 * status: "done" | "pending" | "warning"; auto: lo comprueba el sistema; manual: lo marca el negocio.
 */
function buildSteps(profile, counts, now = new Date()) {
    const p = profile || {};
    const cert = p.certificate || {};
    const checklist = p.certificationChecklist || {};
    const manual = (key) => checklist[key]?.doneAt ? { doneAt: checklist[key].doneAt, doneBy: checklist[key].doneBy || null } : null;
    const steps = [];
    const add = (step) => steps.push({ auto: true, manual: false, doneAt: null, ...step });

    const issuerOk = Boolean(onlyDigits(p.issuer?.rnc) && String(p.issuer?.legalName || "").trim() && String(p.issuer?.taxAddress || "").trim());
    add({
        key: "issuer", group: "Preparación",
        title: "Datos del emisor completos",
        detail: issuerOk ? `RNC ${onlyDigits(p.issuer.rnc)} · ${p.issuer.legalName}` : "Completa RNC, razón social y dirección fiscal (tal como aparecen en la DGII).",
        status: issuerOk ? "done" : "pending",
    });

    const validTo = cert.validTo ? new Date(cert.validTo) : null;
    // Mismo criterio que usa el sistema para firmar: certificado activo y
    // archivo + contraseña guardados (la huella puede faltar en cargas antiguas).
    const certLoaded = cert.isActive === true && Boolean(cert.path || cert.thumbprint)
        && (p.security?.certificateUploaded === true || Boolean(cert.thumbprint));
    let certStatus = "pending";
    let certDetail = "Sube el certificado digital (.p12) del representante del negocio, emitido por una entidad autorizada por INDOTEL.";
    if (certLoaded && validTo && validTo < now) {
        certStatus = "warning";
        certDetail = `El certificado venció el ${validTo.toISOString().slice(0, 10)}. Sube uno vigente.`;
    } else if (certLoaded) {
        const days = validTo ? Math.floor((validTo - now) / DAY) : null;
        certStatus = days !== null && days < 30 ? "warning" : "done";
        certDetail = `${cert.subjectName || "Certificado cargado"}${validTo ? ` · vence ${validTo.toISOString().slice(0, 10)}` : ""}`
            + (days !== null && days < 30 ? ` (en ${days} día(s): renuévalo)` : "");
    }
    add({ key: "certificate", group: "Preparación", title: "Certificado digital cargado y vigente", detail: certDetail, status: certStatus });

    const adminUser = manual("adminUser");
    add({
        key: "adminUser", group: "Preparación", auto: false, manual: true,
        title: "Usuario Administrador de e-CF registrado en la Oficina Virtual (OFV)",
        detail: "Se solicita en la OFV de la DGII antes de la postulación.",
        status: adminUser ? "done" : "pending", doneAt: adminUser?.doneAt || null,
    });

    add({
        key: "pretest", group: "Preparación",
        title: "Pruebas en TesteCF (ambiente de práctica)",
        detail: counts.preAccepted > 0
            ? `${counts.preAccepted} e-CF aceptado(s) en TesteCF.`
            : "Recomendado: cambia el ambiente a TesteCF y emite algunas facturas para confirmar que todo funciona.",
        status: counts.preAccepted > 0 ? "done" : "pending",
    });

    const application = manual("application");
    add({
        key: "application", group: "Postulación", auto: false, manual: true,
        title: "Postulación enviada en el Portal de Certificación (estado \"Registrado\")",
        detail: "Formulario de solicitud para ser emisor electrónico. Indica software propio/externo: DeLeonSoft.",
        status: application ? "done" : "pending", doneAt: application?.doneAt || null,
    });

    const receptorOn = p.receptor?.enabled === true && Boolean(p.receptor?.publicKey);
    add({
        key: "receptor", group: "Postulación",
        title: "Receptor electrónico activo (URLs para la DGII)",
        detail: receptorOn ? "Activo. Copia las URL desde \"Recepción de e-CF\"." : "Actívalo en \"Recepción de e-CF\" para obtener las URL que pide la DGII.",
        status: receptorOn ? "done" : "pending",
    });

    const inCert = p.environment === "dgii_certification";
    add({
        key: "dataTests", group: "Pruebas DGII",
        title: "Pruebas de datos: set de pruebas e-CF enviado a CerteCF",
        detail: counts.certAccepted > 0
            ? `${counts.certAccepted} e-CF aceptado(s) en CerteCF (tipos: ${counts.certTypes.map((t) => `E${t}`).join(", ")})`
                + (counts.certRejected ? ` · ${counts.certRejected} rechazado(s): si alguno del set se rechaza, la DGII pide reiniciar el set.` : ".")
            : inCert ? "Ambiente CerteCF activo. Descarga el Excel del set de pruebas en el portal y emítelo."
                : "Cambia el ambiente a CerteCF cuando la DGII habilite las pruebas.",
        status: counts.certAccepted > 0 ? (counts.certRejected ? "warning" : "done") : "pending",
    });

    const printed = manual("printedRepresentation");
    add({
        key: "printedRepresentation", group: "Pruebas DGII", auto: false, manual: true,
        title: "Pruebas de simulación y representación impresa validadas",
        detail: "La DGII revisa la factura impresa (RI) de los e-CF enviados.",
        status: printed ? "done" : "pending", doneAt: printed?.doneAt || null,
    });

    const urls = manual("urlsRegistered");
    add({
        key: "urlsRegistered", group: "Pruebas DGII", auto: false, manual: true,
        title: "URL de recepción, aprobación comercial y autenticación registradas en la DGII",
        detail: "Se registran en el portal de certificación (paso \"URL servicios prueba\").",
        status: urls ? "done" : "pending", doneAt: urls?.doneAt || null,
    });

    add({
        key: "receptionTests", group: "Pruebas DGII",
        title: "Pruebas de recepción: e-CF recibidos y aprobaciones comerciales",
        detail: counts.certReceived > 0 || counts.certApprovals > 0
            ? `${counts.certReceived} e-CF recibido(s) de la DGII · ${counts.certApprovals} aprobación(es) comercial(es) enviada(s).`
            : "La DGII envía e-CF a tus URL; luego apruebas o rechazas desde \"Recepción de e-CF\".",
        status: counts.certReceived > 0 && counts.certApprovals > 0 ? "done"
            : counts.certReceived > 0 || counts.certApprovals > 0 ? "warning" : "pending",
    });

    const sworn = manual("swornStatement");
    add({
        key: "swornStatement", group: "Autorización", auto: false, manual: true,
        title: "Declaración jurada firmada en el portal",
        detail: "Último paso del portal antes de la verificación de la DGII.",
        status: sworn ? "done" : "pending", doneAt: sworn?.doneAt || null,
    });

    const certified = p.certificationStatus === "certified" || Boolean(p.certificationVerification?.verifiedAt);
    add({
        key: "certified", group: "Autorización",
        title: "Autorizado por la DGII como emisor electrónico",
        detail: certified ? "Confirmado en DeLeonSoft." : "Lo confirma DeLeonSoft cuando la DGII autoriza al negocio.",
        status: certified ? "done" : "pending",
    });

    const range = manual("ncfRange");
    const hasRange = ["e31", "e32"].some((k) => Number(p.documentTypes?.[k]?.authorizedFrom) > 0 && Number(p.documentTypes?.[k]?.authorizedTo) > 0);
    add({
        key: "ncfRange", group: "Autorización", auto: false, manual: true,
        title: "Rangos de e-NCF solicitados en la OFV y cargados en el sistema",
        detail: hasRange ? "Rango autorizado cargado en Tipos de documento." : "Solicita los e-NCF en la OFV y registra el rango en cada tipo de documento.",
        status: range || hasRange ? "done" : "pending", doneAt: range?.doneAt || null,
    });

    const production = Boolean(p.productionApproval?.verifiedAt && !p.productionApproval?.revokedAt);
    let productionStatus = "pending";
    let productionDetail = "DeLeonSoft verifica la autorización y habilita producción.";
    if (production && !certified) {
        // Verificar el estado del RNC no confirma que el negocio terminó la certificación.
        productionStatus = "warning";
        productionDetail = "Hay una verificación del emisor registrada, pero falta confirmar la certificación DGII.";
    } else if (production && p.environment !== "dgii_production") {
        productionStatus = "warning";
        productionDetail = "Habilitado; falta cambiar el ambiente a Producción.";
    } else if (production) {
        productionStatus = "done";
        productionDetail = "Emitiendo en producción.";
    }
    add({
        key: "production", group: "Autorización",
        title: "Producción habilitada en DeLeonSoft",
        detail: productionDetail,
        status: productionStatus,
    });

    const done = steps.filter((s) => s.status === "done").length;
    return { steps, done, total: steps.length, percent: Math.round((done / steps.length) * 100) };
}

async function getCertificationGuide(profile, deps = {}) {
    const counts = await loadCounts(profile.tenantId, deps);
    return { ...buildSteps(profile, counts, deps.now || new Date()), counts, environment: profile.environment || null };
}

module.exports = { getCertificationGuide, buildSteps, MANUAL_KEYS };
