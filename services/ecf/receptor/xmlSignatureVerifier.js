"use strict";

// Verifica la firma XMLDSig (enveloped, RSA-SHA256) de documentos que llegan a
// los servicios públicos del receptor: semillas firmadas, e-CF y ACECF.
// Usa el certificado que trae el propio documento (KeyInfo/X509Certificate):
// confirma que el contenido no fue alterado y que el certificado está vigente.
// La cadena de confianza hasta la DGII es opcional según la DGII y no se exige aquí.
const crypto = require("node:crypto");
const { DOMParser } = require("@xmldom/xmldom");
const xpath = require("xpath");
const { SignedXml } = require("xml-crypto");

const DSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
const MAX_XML_BYTES = 5 * 1024 * 1024;

function verificationError(code) {
    const err = new Error(code);
    err.code = code;
    return err;
}

function assertSafeXml(xml) {
    if (typeof xml !== "string" || !xml.trim()) throw verificationError("XML_EMPTY");
    if (Buffer.byteLength(xml, "utf8") > MAX_XML_BYTES) throw verificationError("XML_TOO_LARGE");
    // Sin DTD ni entidades: evita ataques XXE y "billion laughs".
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw verificationError("XML_DTD_NOT_ALLOWED");
}

function parseXml(xml) {
    assertSafeXml(xml);
    const errors = [];
    const doc = new DOMParser({
        onError: (level, message) => { if (level !== "warning") errors.push(String(message)); },
    }).parseFromString(xml, "text/xml");
    if (errors.length || !doc?.documentElement) throw verificationError("XML_MALFORMED");
    return doc;
}

function pemFromBase64(b64) {
    const clean = String(b64 || "").replace(/\s+/g, "");
    const lines = clean.match(/.{1,64}/g) || [];
    return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

/**
 * @returns {{ valid: boolean, reason: string|null, certificate: object|null }}
 */
function verifyEnvelopedSignature(xml, { now = new Date() } = {}) {
    let doc;
    try {
        doc = parseXml(xml);
    } catch (error) {
        return { valid: false, reason: error.code || "XML_MALFORMED", certificate: null };
    }

    const signatures = xpath.select(`/*/*[local-name(.)='Signature' and namespace-uri(.)='${DSIG_NS}']`, doc);
    if (signatures.length !== 1) {
        return { valid: false, reason: signatures.length ? "SIGNATURE_MULTIPLE" : "SIGNATURE_MISSING", certificate: null };
    }
    const signatureNode = signatures[0];
    const certNode = xpath.select(".//*[local-name(.)='X509Certificate']", signatureNode)[0];
    if (!certNode?.textContent) {
        return { valid: false, reason: "SIGNATURE_CERTIFICATE_MISSING", certificate: null };
    }

    let x509;
    const pem = pemFromBase64(certNode.textContent);
    try {
        x509 = new crypto.X509Certificate(pem);
    } catch {
        return { valid: false, reason: "SIGNATURE_CERTIFICATE_INVALID", certificate: null };
    }
    const certificate = {
        subject: x509.subject,
        issuer: x509.issuer,
        serialNumber: x509.serialNumber,
        validFrom: new Date(x509.validFrom),
        validTo: new Date(x509.validTo),
        fingerprint256: x509.fingerprint256,
    };
    if (now < certificate.validFrom || now > certificate.validTo) {
        return { valid: false, reason: "SIGNATURE_CERTIFICATE_EXPIRED", certificate };
    }

    // La referencia debe cubrir todo el documento (URI="" con enveloped-signature).
    const references = xpath.select(".//*[local-name(.)='Reference']", signatureNode);
    if (references.length !== 1 || (references[0].getAttribute("URI") || "") !== "") {
        return { valid: false, reason: "SIGNATURE_REFERENCE_NOT_DOCUMENT", certificate };
    }

    try {
        const verifier = new SignedXml({ publicCert: pem });
        verifier.loadSignature(signatureNode);
        const ok = verifier.checkSignature(xml);
        return { valid: ok === true, reason: ok ? null : "SIGNATURE_INVALID", certificate };
    } catch {
        return { valid: false, reason: "SIGNATURE_INVALID", certificate };
    }
}

// Lee el texto de la primera etiqueta con ese nombre (sin importar el prefijo).
function readTag(doc, name) {
    const node = xpath.select(`//*[local-name(.)='${name}']`, doc)[0];
    return node ? String(node.textContent || "").trim() : null;
}

module.exports = { verifyEnvelopedSignature, parseXml, readTag, assertSafeXml, MAX_XML_BYTES };
