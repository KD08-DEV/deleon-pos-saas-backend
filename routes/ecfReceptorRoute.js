"use strict";
// Rutas públicas del receptor electrónico. Se montan en /fe y siguen el estándar
// de la DGII: https://<host>/fe/<clave-del-restaurante>/fe/<servicio>.
// Las rutas de Express no distinguen mayúsculas, como pide la DGII.
const express = require("express");
const multer = require("multer");
const controller = require("../controllers/ecfReceptorController");

const router = express.Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 10, parts: 12 },
});

// Acepta el archivo en "xml" (estándar DGII) o en cualquier otro nombre de campo.
const singleXml = (req, res, next) => upload.any()(req, res, (error) => {
    if (error) {
        return res.status(400).json({ codigo: "ARCHIVO_INVALIDO", mensaje: [error.code === "LIMIT_FILE_SIZE" ? "El archivo supera 5 MB." : "No se pudo leer el archivo enviado."] });
    }
    return next();
});

router.get("/:receptorKey/fe/autenticacion/api/semilla", controller.getSeed);
router.post("/:receptorKey/fe/autenticacion/api/validacioncertificado", singleXml, controller.validateCertificate);
router.post("/:receptorKey/fe/recepcion/api/ecf", singleXml, controller.receiveEcf);
// La tabla de la DGII escribe "recepción" con tilde.
router.post("/:receptorKey/fe/recepci%C3%B3n/api/ecf", singleXml, controller.receiveEcf);
router.post("/:receptorKey/fe/aprobacioncomercial/api/ecf", singleXml, controller.receiveCommercialApproval);

module.exports = router;
