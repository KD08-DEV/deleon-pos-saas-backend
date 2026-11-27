"use strict";

// Flujo completo para cualquier formato DGII a partir de datos:
//   datos -> XML en orden del XSD -> reglas de negocio -> XSD previo
//   -> firma -> XSD del XML firmado -> código de seguridad
//
// No envía nada a la DGII ni toca secuencias: eso lo hace quien lo llama
// (POS, módulo de certificación, servicios de recepción).
const { serializeEcfXml } = require("./ecfXmlSerializer");
const { checkEcfBusinessRules } = require("./ecfBusinessRules");
const { ECF_TYPES, getSchema } = require("./ecfSchemaRegistry");
const { checkEcfXsd } = require("../ecfXsdValidator");
const { compactXml } = require("../helpers/compactXml");

function dataError(code, details) {
    const err = new Error(code);
    err.code = code;
    err.statusCode = 422;
    err.details = details;
    return err;
}

function securityCodeFrom(signedXml) {
    const match = String(signedXml || "").match(/<(?:[\w.-]+:)?SignatureValue[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?SignatureValue>/);
    return match ? match[1].replace(/\s+/g, "").slice(0, 6) : null;
}

/**
 * @param {object}   options
 * @param {string}   options.schemaKey  "31".."47", "RFCE32", "ACECF", "ARECF" o "ANECF".
 * @param {object}   options.data       Datos con los nombres de etiqueta del XSD.
 * @param {Function} [options.sign]     async (xml) => xmlFirmado. Sin firma se valida solo el XSD previo.
 * @param {string}   [options.xsdMode]  "enforce" (por defecto), "report" u "off".
 * @param {boolean}  [options.businessRules=true]
 */
async function buildDgiiDocument({ schemaKey, data, sign = null, xsdMode = "enforce", businessRules = true, tolerance } = {}) {
    const schema = getSchema(schemaKey);
    const serialized = serializeEcfXml(schema.key, data);
    const warnings = [...serialized.warnings];

    if (serialized.errors.length) {
        throw dataError("ECF_DATA_INVALID", { schemaKey: schema.key, errors: serialized.errors.slice(0, 50) });
    }

    if (businessRules && ECF_TYPES.includes(schema.key)) {
        const rules = checkEcfBusinessRules(schema.key, data, tolerance === undefined ? {} : { tolerance });
        warnings.push(...rules.warnings);
        if (rules.errors.length) {
            throw dataError("ECF_BUSINESS_RULES_FAILED", { schemaKey: schema.key, errors: rules.errors });
        }
    }

    const xml = compactXml(serialized.xml);
    const preflight = await checkEcfXsd({ xml, format: schema.key, stage: "preflight", mode: xsdMode });

    let signedXml = null;
    let signedCheck = null;
    let securityCode = null;
    if (typeof sign === "function") {
        signedXml = await sign(xml);
        signedCheck = await checkEcfXsd({ xml: signedXml, format: schema.key, stage: "signed", mode: xsdMode });
        securityCode = securityCodeFrom(signedXml);
    }

    return {
        schemaKey: schema.key,
        root: serialized.root,
        xml,
        signedXml,
        securityCode,
        warnings,
        xsd: { preflight: preflight.valid, signed: signedCheck ? signedCheck.valid : null },
    };
}

// ---- Datos de los documentos de soporte (para los bloques 4, 5 y 6) ----

const onlyDigits = (value) => String(value ?? "").replace(/\D/g, "");

// Aprobación o rechazo comercial que el comprador envía al emisor y a la DGII.
function acecfData({ rncEmisor, eNCF, fechaEmision, montoTotal, rncComprador, aprobado, motivoRechazo, fechaHora }) {
    return {
        DetalleAprobacionComercial: {
            Version: "1.0",
            RNCEmisor: onlyDigits(rncEmisor),
            eNCF,
            FechaEmision: fechaEmision,
            MontoTotal: montoTotal,
            RNCComprador: onlyDigits(rncComprador),
            Estado: aprobado ? "1" : "2",
            DetalleMotivoRechazo: aprobado ? undefined : motivoRechazo,
            FechaHoraAprobacionComercial: fechaHora,
        },
    };
}

// Acuse de recibo que el receptor devuelve al recibir un e-CF.
// Estado: "0" = recibido, "1" = no recibido (con CodigoMotivoNoRecibido).
function arecfData({ rncEmisor, rncComprador, eNCF, recibido = true, codigoMotivoNoRecibido, fechaHora }) {
    return {
        DetalleAcusedeRecibo: {
            Version: "1.0",
            RNCEmisor: onlyDigits(rncEmisor),
            RNCComprador: onlyDigits(rncComprador),
            eNCF,
            Estado: recibido ? "0" : "1",
            CodigoMotivoNoRecibido: recibido ? undefined : codigoMotivoNoRecibido,
            FechaHoraAcuseRecibo: fechaHora,
        },
    };
}

// Anulación de rangos de e-NCF no utilizados.
// rangos: [{ tipo: "31", desde: "E310000000010", hasta: "E310000000020" }, ...]
function anecfData({ rncEmisor, fechaHora, rangos = [] }) {
    const byType = new Map();
    for (const rango of rangos) {
        const tipo = String(rango.tipo).replace(/^E/i, "");
        if (!byType.has(tipo)) byType.set(tipo, []);
        byType.get(tipo).push(rango);
    }
    const count = (r) => Number(String(r.hasta).slice(3)) - Number(String(r.desde).slice(3)) + 1;
    let total = 0;
    const anulaciones = [...byType.entries()].map(([tipo, list], index) => {
        const cantidad = list.reduce((sum, r) => sum + count(r), 0);
        total += cantidad;
        return {
            NoLinea: String(index + 1),
            TipoeCF: tipo,
            TablaRangoSecuenciasAnuladaseNCF: {
                Secuencias: list.map((r) => ({ SecuenciaeNCFDesde: r.desde, SecuenciaeNCFHasta: r.hasta })),
            },
            CantidadeNCFAnulados: String(cantidad),
        };
    });
    return {
        Encabezado: {
            Version: "1.0",
            RncEmisor: onlyDigits(rncEmisor),
            CantidadeNCFAnulados: String(total),
            FechaHoraAnulacioneNCF: fechaHora,
        },
        DetalleAnulacion: { Anulacion: anulaciones },
    };
}

// Nombre estándar DGII de cada archivo XML.
function dgiiFileName(schemaKey, { rncEmisor, rncComprador, eNCF } = {}) {
    const key = getSchema(schemaKey).key;
    const rnc = ["ACECF", "ARECF"].includes(key) ? onlyDigits(rncComprador) : onlyDigits(rncEmisor);
    return `${rnc}${String(eNCF || "").replace(/[^A-Za-z0-9]/g, "")}.xml`;
}

module.exports = {
    buildDgiiDocument,
    securityCodeFrom,
    acecfData,
    arecfData,
    anecfData,
    dgiiFileName,
};
