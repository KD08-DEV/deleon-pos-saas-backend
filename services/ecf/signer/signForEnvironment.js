"use strict";
// Firma según el ambiente del perfil: el sandbox interno usa la firma de prueba
// (igual que la emisión de facturas) y no necesita certificado; TesteCF, CerteCF
// y producción firman siempre con el certificado real.
const { mockSignXml } = require("./mockSigner");
const { signEcfXml } = require("./signerRouter");

async function signForEnvironment({ xml, profile }, deps = {}) {
    if (profile?.environment === "internal_sandbox") {
        return (deps.mockSign || mockSignXml)(xml);
    }
    return (deps.sign || signEcfXml)({ xml, profile });
}

module.exports = { signForEnvironment };
