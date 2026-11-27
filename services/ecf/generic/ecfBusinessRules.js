"use strict";

// Reglas de negocio de la DGII que el XSD no puede revisar: cuadre de montos y
// restricciones por tipo de e-CF (Formato e-CF v1.0, DGII).
//
// - "errors": reglas explícitas del formato que harían rechazar el documento.
// - "warnings": diferencias de montos. Son avisos, no bloquean: la DGII aplica su
//   propia regla de tolerancia y redondeo (Informe Técnico e-CF, secciones 12 y 13).
const { ECF_TYPES } = require("./ecfSchemaRegistry");

const DEFAULT_TOLERANCE = 1; // RD$; solo para avisos.
const ITBIS_BY_INDICATOR = { 1: "ITBIS1", 2: "ITBIS2", 3: "ITBIS3" };
const DEFAULT_RATE = { 1: 18, 2: 16, 3: 0 };

const num = (value) => {
    if (value === undefined || value === null || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const asList = (value) => (Array.isArray(value) ? value : value ? [value] : []);

function compare(warnings, path, actual, expected, tolerance, label) {
    if (actual === null || expected === null) return;
    if (Math.abs(actual - expected) > tolerance + 1e-9) {
        warnings.push({ code: "AMOUNT_MISMATCH", path,
            message: `${path}: ${label}. Esperado ${round2(expected).toFixed(2)}, viene ${round2(actual).toFixed(2)}.` });
    }
}

/**
 * @param {string} type  Tipo de e-CF ("31".."47").
 * @param {object} data  Datos del documento con nombres de etiqueta del XSD.
 */
function checkEcfBusinessRules(type, data, { tolerance = DEFAULT_TOLERANCE } = {}) {
    const errors = [];
    const warnings = [];
    const key = String(type || "").replace(/^E/i, "");
    if (!ECF_TYPES.includes(key)) return { errors, warnings };

    const encabezado = data?.Encabezado || {};
    const idDoc = encabezado.IdDoc || {};
    const totales = encabezado.Totales || {};
    const items = asList(data?.DetallesItems?.Item);

    // Identidad del documento.
    if (idDoc.TipoeCF !== undefined && String(idDoc.TipoeCF).trim() !== key) {
        errors.push({ code: "TYPE_MISMATCH", path: "ECF/Encabezado/IdDoc/TipoeCF",
            message: `TipoeCF (${idDoc.TipoeCF}) no coincide con el formato ${key}.` });
    }
    const eNCF = String(idDoc.eNCF ?? "").trim();
    if (eNCF && !new RegExp(`^E${key}\\d{10}$`).test(eNCF)) {
        errors.push({ code: "ENCF_FORMAT", path: "ECF/Encabezado/IdDoc/eNCF",
            message: `El e-NCF "${eNCF}" debe ser E${key} seguido de 10 dígitos.` });
    }

    // Restricciones por tipo (Formato e-CF v1.0).
    const requiredIndicator = { 43: "4", 44: "4", 46: "3", 47: "4" }[key];
    items.forEach((item, i) => {
        const path = `ECF/DetallesItems/Item[${i + 1}]`;
        const indicator = String(item?.IndicadorFacturacion ?? "").trim();
        if (requiredIndicator && indicator && indicator !== requiredIndicator) {
            errors.push({ code: "INDICATOR_NOT_ALLOWED", path: `${path}/IndicadorFacturacion`,
                message: `En e-CF ${key} el IndicadorFacturacion debe ser ${requiredIndicator}${requiredIndicator === "4" ? " (exento)" : " (ITBIS 0%)"}; viene ${indicator}.` });
        }
        if (key === "47" && String(item?.IndicadorBienoServicio ?? "").trim() !== "2") {
            errors.push({ code: "SERVICE_REQUIRED", path: `${path}/IndicadorBienoServicio`,
                message: "En e-CF 47 (pagos al exterior) cada línea debe ser un servicio (IndicadorBienoServicio = 2)." });
        }
    });
    if (["41", "47"].includes(key) && items.length && !items.some((item) => item?.Retencion)) {
        warnings.push({ code: "RETENTION_EXPECTED", path: "ECF/DetallesItems",
            message: `El e-CF ${key} normalmente lleva retención en las líneas (sección Retencion).` });
    }

    // Cuadre de cada línea: precio x cantidad - descuento + recargo.
    const byIndicator = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
    items.forEach((item, i) => {
        const path = `ECF/DetallesItems/Item[${i + 1}]/MontoItem`;
        const price = num(item?.PrecioUnitarioItem);
        const qty = num(item?.CantidadItem);
        const montoItem = num(item?.MontoItem);
        if (price !== null && qty !== null && montoItem !== null) {
            const expected = price * qty - (num(item?.DescuentoMonto) || 0) + (num(item?.RecargoMonto) || 0);
            compare(warnings, path, montoItem, expected, tolerance, "MontoItem no cuadra con precio x cantidad - descuento + recargo");
        }
        const indicator = num(item?.IndicadorFacturacion);
        if (montoItem !== null && indicator !== null && byIndicator[indicator] !== undefined) {
            byIndicator[indicator] += montoItem;
        }
    });

    // Descuentos o recargos globales por indicador.
    for (const adj of asList(data?.DescuentosORecargos?.DescuentoORecargo)) {
        const amount = num(adj?.MontoDescuentooRecargo);
        const indicator = num(adj?.IndicadorFacturacionDescuentooRecargo);
        if (amount === null || indicator === null || byIndicator[indicator] === undefined) continue;
        byIndicator[indicator] += String(adj?.TipoAjuste).trim().toUpperCase() === "D" ? -amount : amount;
    }

    // Montos gravados y exento.
    const taxIncluded = String(idDoc.IndicadorMontoGravado ?? "0").trim() === "1";
    const rates = {};
    for (const indicator of [1, 2, 3]) {
        rates[indicator] = num(totales[ITBIS_BY_INDICATOR[indicator]]) ?? DEFAULT_RATE[indicator];
    }
    const expectedGravado = (indicator) => (taxIncluded
        ? byIndicator[indicator] / (1 + rates[indicator] / 100)
        : byIndicator[indicator]);

    if (items.length) {
        const fields = { 1: "MontoGravadoI1", 2: "MontoGravadoI2", 3: "MontoGravadoI3" };
        for (const indicator of [1, 2, 3]) {
            const actual = num(totales[fields[indicator]]);
            if (actual !== null || Math.abs(byIndicator[indicator]) > 0.009) {
                compare(warnings, `ECF/Encabezado/Totales/${fields[indicator]}`, actual ?? 0, expectedGravado(indicator), tolerance,
                    `no coincide con la suma de líneas con IndicadorFacturacion ${indicator}`);
            }
        }
        const exento = num(totales.MontoExento);
        if (exento !== null || Math.abs(byIndicator[4]) > 0.009) {
            compare(warnings, "ECF/Encabezado/Totales/MontoExento", exento ?? 0, byIndicator[4], tolerance,
                "no coincide con la suma de líneas exentas (IndicadorFacturacion 4)");
        }
    }

    // ITBIS por tasa y totales.
    const g1 = num(totales.MontoGravadoI1) || 0;
    const g2 = num(totales.MontoGravadoI2) || 0;
    const g3 = num(totales.MontoGravadoI3) || 0;
    // El ISC de alcoholes y cigarrillos (códigos 006 a 039) forma parte de la base del ITBIS 18%.
    const iscBase = asList(totales.ImpuestosAdicionales?.ImpuestoAdicional).reduce((sum, tax) => {
        const code = Number(String(tax?.TipoImpuesto ?? "").trim());
        if (!(code >= 6 && code <= 39)) return sum;
        return sum + (num(tax?.MontoImpuestoSelectivoConsumoEspecifico) || 0)
            + (num(tax?.MontoImpuestoSelectivoConsumoAdvalorem) || 0);
    }, 0);
    const itbisFields = { 1: ["TotalITBIS1", g1 + iscBase], 2: ["TotalITBIS2", g2], 3: ["TotalITBIS3", g3] };
    for (const indicator of [1, 2, 3]) {
        const [field, base] = itbisFields[indicator];
        const actual = num(totales[field]);
        if (actual !== null) {
            compare(warnings, `ECF/Encabezado/Totales/${field}`, actual, base * rates[indicator] / 100, tolerance,
                `no es ${rates[indicator]}% del monto gravado`);
        }
    }
    const gravadoTotal = num(totales.MontoGravadoTotal);
    if (gravadoTotal !== null) {
        compare(warnings, "ECF/Encabezado/Totales/MontoGravadoTotal", gravadoTotal, g1 + g2 + g3, tolerance,
            "no es la suma de MontoGravadoI1 + I2 + I3");
    }
    const totalItbis = num(totales.TotalITBIS);
    const sumItbis = (num(totales.TotalITBIS1) || 0) + (num(totales.TotalITBIS2) || 0) + (num(totales.TotalITBIS3) || 0);
    if (totalItbis !== null) {
        compare(warnings, "ECF/Encabezado/Totales/TotalITBIS", totalItbis, sumItbis, tolerance,
            "no es la suma de TotalITBIS1 + 2 + 3");
    }
    const montoTotal = num(totales.MontoTotal);
    if (montoTotal !== null) {
        const expected = (gravadoTotal ?? (g1 + g2 + g3)) + (num(totales.MontoExento) || 0)
            + (totalItbis ?? sumItbis) + (num(totales.MontoImpuestoAdicional) || 0);
        compare(warnings, "ECF/Encabezado/Totales/MontoTotal", montoTotal, expected, tolerance,
            "no es MontoGravadoTotal + MontoExento + TotalITBIS + MontoImpuestoAdicional");
        if (montoTotal < 0) {
            errors.push({ code: "NEGATIVE_TOTAL", path: "ECF/Encabezado/Totales/MontoTotal", message: "MontoTotal no puede ser negativo." });
        }
    }

    // Formas de pago.
    const payments = asList(idDoc.TablaFormasPago?.FormaDePago);
    if (payments.length && montoTotal !== null) {
        const paid = payments.reduce((sum, p) => sum + (num(p?.MontoPago) || 0), 0);
        compare(warnings, "ECF/Encabezado/IdDoc/TablaFormasPago", paid, montoTotal, tolerance,
            "la suma de MontoPago no coincide con MontoTotal");
    }

    return { errors, warnings };
}

module.exports = { checkEcfBusinessRules, DEFAULT_TOLERANCE };
