const internalEcfGateway = require("./internalEcfGateway");
const dgiiGateway = require("./dgiiGateway");

function getEcfGateway(environment) {
    if (environment === "internal_sandbox") {
        return internalEcfGateway;
    }

    // TesteCF: ambiente de práctica (pre-certificación) de la DGII.
    if (environment === "dgii_pre_certification") {
        return dgiiGateway;
    }

    if (environment === "dgii_certification") {
        return dgiiGateway;
    }

    if (environment === "dgii_production") {
        return dgiiGateway;
    }

    throw new Error(`Unsupported ECF environment: ${environment}`);
}

module.exports = { getEcfGateway };