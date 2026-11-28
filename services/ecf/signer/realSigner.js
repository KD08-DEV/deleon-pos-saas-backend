const crypto = require("crypto");
const forge = require("node-forge");
const { SignedXml } = require("xml-crypto");

const { supabase } = require("../../../config/supabaseClient");
const { decryptField } = require("../helpers/encryptField");
const { compactXml } = require("../helpers/compactXml");

function bufferFromSupabaseDownload(data) {
    if (!data) {
        throw new Error("CERTIFICATE_DOWNLOAD_EMPTY");
    }

    if (Buffer.isBuffer(data)) {
        return data;
    }

    if (data instanceof ArrayBuffer) {
        return Buffer.from(data);
    }

    if (typeof data.arrayBuffer === "function") {
        return data.arrayBuffer().then((arrayBuffer) => Buffer.from(arrayBuffer));
    }

    throw new Error("UNSUPPORTED_CERTIFICATE_DOWNLOAD_FORMAT");
}

function pemNormalize(pem = "") {
    return String(pem || "").replace(/\r\n/g, "\n").trim() + "\n";
}

function extractPrivateKeyAndCertificateFromP12({ p12Buffer, password }) {
    const binary = p12Buffer.toString("binary");
    const asn1 = forge.asn1.fromDer(binary);

    let p12;

    try {
        p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, password);
    } catch (error) {
        throw new Error("INVALID_CERTIFICATE_PASSWORD_OR_FILE");
    }

    const keyBags = p12.getBags({
        bagType: forge.pki.oids.pkcs8ShroudedKeyBag,
    })[forge.pki.oids.pkcs8ShroudedKeyBag];

    const fallbackKeyBags = p12.getBags({
        bagType: forge.pki.oids.keyBag,
    })[forge.pki.oids.keyBag];

    const certBags = p12.getBags({
        bagType: forge.pki.oids.certBag,
    })[forge.pki.oids.certBag];

    const keyBag = keyBags?.[0] || fallbackKeyBags?.[0];
    const certBag = certBags?.[0];

    if (!keyBag?.key) {
        throw new Error("PRIVATE_KEY_NOT_FOUND_IN_CERTIFICATE");
    }

    if (!certBag?.cert) {
        throw new Error("PUBLIC_CERTIFICATE_NOT_FOUND_IN_CERTIFICATE");
    }

    const privateKeyPem = forge.pki.privateKeyToPem(keyBag.key);
    const certificatePem = forge.pki.certificateToPem(certBag.cert);

    const subject = certBag.cert.subject.attributes.reduce((acc, attr) => {
        acc[attr.name || attr.shortName] = attr.value;
        return acc;
    }, {});

    const issuer = certBag.cert.issuer.attributes.reduce((acc, attr) => {
        acc[attr.name || attr.shortName] = attr.value;
        return acc;
    }, {});

    return {
        privateKeyPem: pemNormalize(privateKeyPem),
        certificatePem: pemNormalize(certificatePem),
        certificateInfo: {
            subject,
            issuer,
            serialNumber: certBag.cert.serialNumber || null,
            validFrom: certBag.cert.validity?.notBefore || null,
            validTo: certBag.cert.validity?.notAfter || null,
        },
    };
}

const ENVELOPED_SIGNATURE = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";

// xml-crypto 6 calcula el DigestValue SIN canonicalizar cuando la única
// transformación es enveloped-signature: serializa el nodo tal cual
// (por ejemplo <Comprador/>), mientras que la DGII y cualquier verificador
// aplican C14N (<Comprador></Comprador>). El resultado sería una firma
// inválida en cuanto el XML tenga una etiqueta vacía. Aquí se aplica C14N
// al calcular el digest, como manda XMLDSig, sin cambiar las transformaciones
// declaradas en la firma (solo enveloped-signature, igual que los ejemplos DGII).
class DgiiSignedXml extends SignedXml {
    getCanonReferenceXml(doc, ref, node) {
        const transforms = Array.isArray(ref?.transforms) ? ref.transforms : [];
        if (!transforms.length || transforms[transforms.length - 1] === ENVELOPED_SIGNATURE) {
            return super.getCanonReferenceXml(doc, { ...ref, transforms: [...transforms, C14N] }, node);
        }
        return super.getCanonReferenceXml(doc, ref, node);
    }
}

function signXmlWithPem({ xml, privateKeyPem, certificatePem }) {
    // Siempre firmar el XML compacto: la DGII valida sin preservar espacios.
    xml = compactXml(xml);
    if (!xml) throw new Error("XML_REQUIRED");
    const sig = new DgiiSignedXml({
        privateKey: privateKeyPem,
        publicCert: certificatePem,

        canonicalizationAlgorithm:
            "http://www.w3.org/TR/2001/REC-xml-c14n-20010315",

        signatureAlgorithm:
            "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    });

    sig.addReference({
        xpath: "/*",
        uri: "",
        isEmptyUri: true,

        transforms: [
            "http://www.w3.org/2000/09/xmldsig#enveloped-signature",
        ],

        digestAlgorithm:
            "http://www.w3.org/2001/04/xmlenc#sha256",
    });

    sig.computeSignature(xml, {
        location: {
            reference: "/*",
            action: "append",
        },
    });

    const signedXml = sig.getSignedXml();

    // Solamente revisamos el nodo raíz.
    // No queremos que xml-crypto agregue un Id no contemplado por el XSD.
    const rootTagMatch = signedXml.match(
        /<([A-Za-z_][\w:.-]*)(?:\s[^>]*)?>/
    );

    if (rootTagMatch && /\sId="[^"]+"/.test(rootTagMatch[0])) {
        throw new Error(
            "SIGNED_XML_ROOT_CONTAINS_UNDECLARED_ID_ATTRIBUTE"
        );
    }

    return signedXml;
}

function extractSignatureValue(signedXml = "") {
    const match = String(signedXml).match(
        /<(?:[\w.-]+:)?SignatureValue(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?SignatureValue>/i
    );

    if (!match) {
        return "";
    }

    return match[1].replace(/\s+/g, "");
}

function getSecurityCodeFromSignedXml(signedXml = "") {
    const signatureValue = extractSignatureValue(signedXml);

    if (!signatureValue) {
        throw new Error("SIGNATURE_VALUE_NOT_FOUND");
    }

    return signatureValue.slice(0, 6);
}

async function realSignXml({ xml, profile }) {
    if (!xml) {
        throw new Error("XML_REQUIRED");
    }

    if (!profile?.certificate?.bucket || !profile?.certificate?.path) {
        throw new Error("ECF_CERTIFICATE_NOT_CONFIGURED");
    }

    if (!profile?.certificate?.passwordEncrypted) {
        throw new Error("ECF_CERTIFICATE_PASSWORD_NOT_CONFIGURED");
    }

    const password = decryptField(
        profile.certificate.passwordEncrypted
    );

    if (!password) {
        throw new Error("ECF_CERTIFICATE_PASSWORD_DECRYPT_FAILED");
    }

    const { data, error } = await supabase.storage
        .from(profile.certificate.bucket)
        .download(profile.certificate.path);

    if (error) {
        console.error(
            "[realSignXml] Supabase download error:",
            error
        );

        throw new Error(
            `CERTIFICATE_DOWNLOAD_FAILED: ${error.message}`
        );
    }

    const p12Buffer = await bufferFromSupabaseDownload(data);

    const {
        privateKeyPem,
        certificatePem,
        certificateInfo,
    } = extractPrivateKeyAndCertificateFromP12({
        p12Buffer,
        password,
    });

    // AQUÍ FALTABA REALMENTE FIRMAR EL XML
    const signedXml = signXmlWithPem({
        xml,
        privateKeyPem,
        certificatePem,
    });

    // Código que utiliza DGII para QR / RFCE.
    const securityCode =
        getSecurityCodeFromSignedXml(signedXml);

    // Esto lo conservamos para integridad interna de DeLeonSoft.
    // NO utilizar este hash para CodigoSeguridad DGII.
    const hash = crypto
        .createHash("sha256")
        .update(signedXml, "utf8")
        .digest("hex");

    recordCertificateUse(profile, xml);

    return {
        signedXml,
        hash,
        securityCode,
        certificateInfo,
    };
}

// Registra el uso del certificado (sin bloquear ni hacer fallar la firma).
function recordCertificateUse(profile, xml) {
    const tenantId = profile?.tenantId;
    if (!tenantId) return;
    const root = String(xml || "").replace(/^\s*<\?xml[^>]*\?>\s*/, "").match(/^<([A-Za-z_][\w.-]*)/);
    try {
        const TenantEcfProfile = require("../../../models/tenantEcfProfileModel");
        TenantEcfProfile.updateOne(
            { tenantId },
            {
                $set: { "certificate.lastUsedAt": new Date(), "certificate.lastUsedFor": root ? root[1].slice(0, 40) : null },
                $inc: { "certificate.useCount": 1 },
            }
        ).catch((error) => console.warn("[realSignXml] uso de certificado no registrado:", error?.message || error));
    } catch (error) {
        console.warn("[realSignXml] uso de certificado no registrado:", error?.message || error);
    }
}

function validateP12CertificateBuffer({ p12Buffer, password }) {
    if (!p12Buffer || !Buffer.isBuffer(p12Buffer)) {
        throw new Error("CERTIFICATE_BUFFER_REQUIRED");
    }

    if (!password) {
        throw new Error("CERTIFICATE_PASSWORD_REQUIRED");
    }

    const result = extractPrivateKeyAndCertificateFromP12({
        p12Buffer,
        password,
    });

    return {
        ok: true,
        certificateInfo: result.certificateInfo,
    };
}

module.exports = {
    realSignXml,
    validateP12CertificateBuffer,
    getSecurityCodeFromSignedXml,
    signXmlWithPem,
    // Para la prueba de firma (diagnóstico paso a paso).
    bufferFromSupabaseDownload,
    extractPrivateKeyAndCertificateFromP12,
    _test: { recordCertificateUse },
};