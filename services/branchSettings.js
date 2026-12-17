"use strict";
// Zona horaria por sucursal (EE. UU. tiene varias). Si la sucursal no tiene una,
// se usa la de la empresa. La sucursal principal ("default") usa la de la empresa.
const Client = require("../models/clientModel");
const Tenant = require("../models/tenantModel");
const { getTenantTimezone, normalizeTimeZone } = require("../utils/timezone");

function isValidTimeZone(timeZone) {
    if (!timeZone || typeof timeZone !== "string") return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
        return true;
    } catch {
        return false;
    }
}

/** Zona horaria efectiva para la empresa y sucursal indicadas. */
async function getBranchTimezone({ tenantId, clientId, tenant } = {}, deps = {}) {
    const Tenants = deps.Tenant || Tenant;
    const Clients = deps.Client || Client;
    const t = tenant || await Tenants.findOne({ tenantId }).select("localization.timezone").lean();
    const fallback = getTenantTimezone(t || {});
    if (!clientId || clientId === "default") return fallback;
    const branch = await Clients.findOne({ tenantId, clientId }).select("timezone").lean();
    const tz = String(branch?.timezone || "").trim();
    return tz && isValidTimeZone(tz) ? normalizeTimeZone(tz) : fallback;
}

module.exports = { getBranchTimezone, isValidTimeZone };
