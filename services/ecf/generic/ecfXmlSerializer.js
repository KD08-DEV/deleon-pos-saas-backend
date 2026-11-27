"use strict";

// Generador genérico de XML para todos los formatos de la DGII (e-CF 31 a 47,
// RFCE, ACECF, ARECF y ANECF). Recibe los datos como un objeto con los mismos
// nombres de etiqueta del XSD y los escribe en el orden exacto del esquema.
//
//   serializeEcfXml("41", { Encabezado: { ... }, DetallesItems: { Item: [ ... ] }, FechaHoraFirma: "..." })
//
// Reglas:
// - Los campos vacíos (null, undefined, "") se omiten: la DGII rechaza etiquetas vacías.
// - Un grupo obligatorio cuyos campos son todos opcionales se escribe vacío
//   (por ejemplo <Comprador></Comprador> en una E32 sin datos del cliente).
// - Los campos que no existen en el XSD son un error: así se detectan columnas
//   mal escritas antes de enviar nada a la DGII.
// - No firma. La firma (xs:any al final del nodo raíz) la agrega el firmador.
const { getSchema, getType } = require("./ecfSchemaRegistry");

function escapeXml(value) {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;")
        // Caracteres que la DGII pide escapar en campos alfanuméricos.
        .replace(/©/g, "&#169;")
        .replace(/€/g, "&#8364;")
        .replace(/®/g, "&#174;");
}

function isEmpty(value) {
    return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

function toText(value) {
    if (typeof value === "number") {
        if (!Number.isFinite(value)) return null;
        return String(value);
    }
    if (typeof value === "string") return value.trim();
    if (typeof value === "bigint") return value.toString();
    return null;
}

const patternCache = new Map();
function compilePattern(pattern) {
    if (patternCache.has(pattern)) return patternCache.get(pattern);
    let regex = null;
    try {
        // Los patrones XSD están anclados implícitamente al valor completo.
        regex = new RegExp(`^(?:${pattern})$`);
    } catch {
        regex = null;
    }
    patternCache.set(pattern, regex);
    return regex;
}

function countDigits(text) {
    const clean = text.replace(/^[+-]/, "");
    const [intPart = "", fracPart = ""] = clean.split(".");
    const integer = intPart.replace(/^0+(?=\d)/, "");
    const fraction = fracPart.replace(/0+$/, "");
    return { total: (integer === "0" ? 0 : integer.length) + fraction.length, fraction: fracPart.length };
}

// Revisa las facetas del tipo simple. Devuelve problemas con mensajes en español.
// Las facetas confiables (enumeración, largo, dígitos, rangos) son errores; los
// patrones son advertencias porque la sintaxis XSD no siempre equivale a la de JS.
// La validación definitiva siempre es la del XSD con libxml2.
function checkFacets(text, type, path) {
    const errors = [];
    const warnings = [];
    if (!type) return { errors, warnings };
    const base = String(type.base || "");
    const numericBase = /(decimal|integer|int|long|short|double|float)$/i.test(base);

    if (type.enumerations?.length) {
        const ok = type.enumerations.includes(text)
            || (numericBase && type.enumerations.some((v) => Number(v) === Number(text) && text !== ""));
        if (!ok) {
            errors.push({ code: "VALUE_NOT_ALLOWED", path,
                message: `${path}: el valor "${text}" no es uno de los permitidos (${type.enumerations.slice(0, 12).join(", ")}${type.enumerations.length > 12 ? ", ..." : ""}).` });
        }
    }
    if (type.length !== undefined && text.length !== Number(type.length)) {
        errors.push({ code: "LENGTH", path, message: `${path}: debe tener exactamente ${type.length} caracteres (tiene ${text.length}).` });
    }
    if (type.minLength !== undefined && text.length < Number(type.minLength)) {
        errors.push({ code: "MIN_LENGTH", path, message: `${path}: debe tener al menos ${type.minLength} caracteres.` });
    }
    if (type.maxLength !== undefined && text.length > Number(type.maxLength)) {
        errors.push({ code: "MAX_LENGTH", path, message: `${path}: admite máximo ${type.maxLength} caracteres (tiene ${text.length}).` });
    }
    if (numericBase) {
        const number = Number(text);
        if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text) || !Number.isFinite(number)) {
            errors.push({ code: "NOT_A_NUMBER", path, message: `${path}: "${text}" no es un número válido.` });
        } else {
            const digits = countDigits(text);
            if (type.totalDigits !== undefined && digits.total > Number(type.totalDigits)) {
                errors.push({ code: "TOTAL_DIGITS", path, message: `${path}: admite máximo ${type.totalDigits} dígitos.` });
            }
            if (type.fractionDigits !== undefined && digits.fraction > Number(type.fractionDigits)) {
                errors.push({ code: "FRACTION_DIGITS", path, message: `${path}: admite máximo ${type.fractionDigits} decimales.` });
            }
            const bounds = [
                ["minInclusive", (v) => number >= v, "mayor o igual a"],
                ["maxInclusive", (v) => number <= v, "menor o igual a"],
                ["minExclusive", (v) => number > v, "mayor que"],
                ["maxExclusive", (v) => number < v, "menor que"],
            ];
            for (const [facet, test, words] of bounds) {
                if (type[facet] !== undefined && !test(Number(type[facet]))) {
                    errors.push({ code: "OUT_OF_RANGE", path, message: `${path}: debe ser ${words} ${type[facet]}.` });
                }
            }
        }
    }
    if (type.patterns?.length) {
        const compiled = type.patterns.map(compilePattern).filter(Boolean);
        if (compiled.length && !compiled.some((re) => re.test(text))) {
            warnings.push({ code: "PATTERN", path, message: `${path}: el valor "${text}" podría no cumplir el formato del XSD.` });
        }
    }
    return { errors, warnings };
}

function serializeNode(node, value, path, ctx) {
    // Devuelve el XML del nodo, o "" si no hay contenido que escribir.
    if (node.c) {
        if (value !== undefined && value !== null && (typeof value !== "object" || Array.isArray(value))) {
            ctx.errors.push({ code: "EXPECTED_GROUP", path, message: `${path}: se esperaba un grupo de campos, no un valor.` });
            return "";
        }
        const source = value || {};
        const known = new Set(node.c.filter((c) => !c.any).map((c) => c.n));
        for (const key of Object.keys(source)) {
            if (!known.has(key)) {
                ctx.errors.push({ code: "UNKNOWN_FIELD", path: `${path}/${key}`,
                    message: `${path}/${key}: este campo no existe en el formato ${ctx.schemaKey} de la DGII.` });
            }
        }
        let inner = "";
        for (const child of node.c) {
            if (child.any) continue; // Firma digital: la agrega el firmador.
            inner += serializeChild(child, source[child.n], `${path}/${child.n}`, ctx);
        }
        return inner;
    }

    if (typeof value === "object" && value !== null) {
        ctx.errors.push({ code: "EXPECTED_VALUE", path, message: `${path}: se esperaba un valor simple, no un grupo.` });
        return "";
    }
    const text = toText(value);
    if (text === null) {
        ctx.errors.push({ code: "INVALID_VALUE", path, message: `${path}: valor no válido.` });
        return "";
    }
    if (text === "") return "";
    const facets = checkFacets(text, getType(node.t), path);
    ctx.errors.push(...facets.errors);
    ctx.warnings.push(...facets.warnings);
    return escapeXml(text);
}

// ¿El valor tiene al menos un dato no vacío? Un grupo con todos sus campos vacíos
// (por ejemplo, columnas en blanco del Excel) se trata como si no viniera.
function hasContent(value) {
    if (isEmpty(value)) return false;
    if (Array.isArray(value)) return value.some(hasContent);
    if (typeof value === "object") return Object.values(value).some(hasContent);
    return true;
}

function allChildrenOptional(node) {
    return (node.c || []).every((c) => c.any || c.min === 0);
}

function serializeChild(node, value, path, ctx) {
    const repeats = node.max === -1 || node.max > 1;
    const rawList = Array.isArray(value) ? value : (isEmpty(value) ? [] : [value]);
    const list = node.c ? rawList.filter(hasContent) : rawList;
    if (Array.isArray(value) && !repeats) {
        ctx.errors.push({ code: "NOT_REPEATABLE", path, message: `${path}: este campo no se puede repetir.` });
        return "";
    }
    if (node.max !== -1 && list.length > node.max) {
        ctx.errors.push({ code: "TOO_MANY", path, message: `${path}: admite máximo ${node.max} repeticiones (vienen ${list.length}).` });
    }

    let out = "";
    let written = 0;
    list.forEach((item, index) => {
        const itemPath = repeats ? `${path}[${index + 1}]` : path;
        const content = serializeNode(node, item, itemPath, ctx);
        if (content !== "") {
            out += `<${node.n}>${content}</${node.n}>`;
            written += 1;
        }
    });

    if (written < node.min) {
        if (node.c && written === 0 && node.min === 1 && allChildrenOptional(node)) {
            // Grupo obligatorio sin campos obligatorios: el XSD exige la etiqueta.
            return `<${node.n}></${node.n}>`;
        }
        ctx.errors.push({ code: "REQUIRED", path,
            message: node.min > 1
                ? `${path}: se requieren al menos ${node.min} repeticiones.`
                : `${path}: es obligatorio en el formato ${ctx.schemaKey}.` });
    }
    return out;
}

/**
 * Genera el XML compacto (sin firma) de un formato DGII.
 * @returns {{ xml: string, errors: object[], warnings: object[], schemaKey: string, root: string }}
 */
function serializeEcfXml(schemaKey, data, { declaration = true } = {}) {
    const schema = getSchema(schemaKey);
    const ctx = { schemaKey: schema.key, errors: [], warnings: [] };
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        ctx.errors.push({ code: "EXPECTED_GROUP", path: schema.root.n, message: "Los datos del documento deben ser un objeto." });
        return { xml: "", errors: ctx.errors, warnings: ctx.warnings, schemaKey: schema.key, root: schema.root.n };
    }
    const content = serializeNode(schema.root, data, schema.root.n, ctx);
    const xml = `${declaration ? '<?xml version="1.0" encoding="UTF-8"?>' : ""}<${schema.root.n}>${content}</${schema.root.n}>`;
    return { xml, errors: ctx.errors, warnings: ctx.warnings, schemaKey: schema.key, root: schema.root.n };
}

module.exports = {
    serializeEcfXml,
    escapeXml,
    _test: { checkFacets, countDigits },
};
