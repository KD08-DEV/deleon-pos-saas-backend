"use strict";

// Estructura de los XSD oficiales de la DGII (orden, obligatoriedad, repeticiones
// y formato de cada campo). Se genera con scripts/ecf/build_schema_structure.py.
const structure = require("../schema/structure.json");

const ALIASES = Object.freeze({
    E31: "31", E32: "32", E33: "33", E34: "34",
    E41: "41", E43: "43", E44: "44", E45: "45", E46: "46", E47: "47",
    RFCE: "RFCE32", RFCE32: "RFCE32",
    ACECF: "ACECF", ARECF: "ARECF", ANECF: "ANECF",
});

// Tipos de e-CF (documentos de venta/compra) frente a documentos de soporte.
const ECF_TYPES = Object.freeze(["31", "32", "33", "34", "41", "43", "44", "45", "46", "47"]);

function normalizeSchemaKey(key) {
    const raw = String(key ?? "").trim().toUpperCase();
    if (structure.schemas[raw]) return raw;
    if (ALIASES[raw]) return ALIASES[raw];
    const err = new Error("ECF_SCHEMA_NOT_SUPPORTED");
    err.code = "ECF_SCHEMA_NOT_SUPPORTED";
    err.statusCode = 422;
    err.details = { key: raw };
    throw err;
}

function getSchema(key) {
    const normalized = normalizeSchemaKey(key);
    return { key: normalized, ...structure.schemas[normalized] };
}

function getType(typeRef) {
    return typeRef ? structure.types[typeRef] || null : null;
}

// Lista plana de rutas de campos simples, útil para mapear columnas (Excel de la DGII).
function listLeafPaths(key) {
    const { root } = getSchema(key);
    const out = [];
    const walk = (node, parents, repeats) => {
        if (node.any) return;
        const path = [...parents, node.n];
        const isRepeat = node.max === -1 || node.max > 1;
        const nextRepeats = isRepeat ? [...repeats, node.n] : repeats;
        if (node.c) {
            node.c.forEach((child) => walk(child, path, nextRepeats));
        } else {
            out.push({ path: path.slice(1).join("/"), name: node.n, repeats: nextRepeats, min: node.min, max: node.max });
        }
    };
    walk(root, [], []);
    return out;
}

module.exports = {
    ECF_TYPES,
    normalizeSchemaKey,
    getSchema,
    getType,
    listLeafPaths,
};
