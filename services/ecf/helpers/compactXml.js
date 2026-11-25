"use strict";

// La DGII firma y valida los XML sin preservar espacios en blanco
// (preservewhitespace = false). Si se firma un XML con sangrías o saltos
// de línea entre etiquetas, la firma puede no coincidir al validarse.
// Solo se eliminan los espacios que hay ENTRE etiquetas; el texto de cada
// campo no se toca.
function compactXml(xml = "") {
    return String(xml ?? "")
        .replace(/^﻿/, "")
        .replace(/>\s+</g, "><")
        .trim();
}

// Lee el valor de una etiqueta simple de un XML ya generado.
function readXmlTag(xml = "", tagName = "") {
    if (!xml || !tagName) return null;
    const re = new RegExp(`<(?:[\\w.-]+:)?${tagName}(?:\\s[^>]*)?>([^<]*)<\\/(?:[\\w.-]+:)?${tagName}>`);
    const match = String(xml).match(re);
    return match ? match[1].trim() || null : null;
}

module.exports = { compactXml, readXmlTag };
