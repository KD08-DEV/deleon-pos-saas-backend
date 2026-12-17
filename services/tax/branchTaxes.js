"use strict";
// Impuestos por sucursal. La sucursal principal ("default") usa los impuestos de la
// empresa; cada sucursal secundaria puede cambiar el porcentaje de un impuesto de la
// empresa o desactivarlo. No aplica en República Dominicana (ITBIS nacional, DGII).
const Client = require("../../models/clientModel");

const isDominican = (tenant) =>
    String(tenant?.localization?.countryCode || "DO").trim().toUpperCase() === "DO";

/** Valida y limpia la lista de cambios contra los impuestos de la empresa. */
function sanitizeTaxOverrides(input, tenantTaxes = []) {
    if (!Array.isArray(input)) throw Object.assign(new Error("INVALID_TAX_OVERRIDES"), { status: 400 });
    const known = new Set((tenantTaxes || []).map((t) => String(t.id)));
    const seen = new Set();
    const out = [];
    for (const raw of input) {
        const taxId = String(raw?.taxId || "").trim();
        if (!taxId || !known.has(taxId)) throw Object.assign(new Error("UNKNOWN_TAX_ID"), { status: 400 });
        if (seen.has(taxId)) throw Object.assign(new Error("DUPLICATE_TAX_ID"), { status: 400 });
        seen.add(taxId);
        const active = raw?.active !== false;
        let ratePercent = raw?.ratePercent;
        if (ratePercent === "" || ratePercent === undefined) ratePercent = null;
        if (ratePercent !== null) {
            ratePercent = Number(ratePercent);
            if (!Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 100) {
                throw Object.assign(new Error("INVALID_TAX_RATE"), { status: 400 });
            }
            ratePercent = Math.round(ratePercent * 10000) / 10000;
        }
        // Una entrada que no cambia nada no se guarda.
        if (active && ratePercent === null) continue;
        out.push({ taxId, ratePercent, active });
    }
    return out;
}

/** Devuelve una copia del tenant con los impuestos de la sucursal aplicados. */
function mergeBranchTaxes(tenant, branch) {
    const overrides = Array.isArray(branch?.taxOverrides) ? branch.taxOverrides : [];
    if (!tenant || !overrides.length || isDominican(tenant)) return tenant;
    const byId = new Map(overrides.map((o) => [String(o.taxId), o]));
    const taxes = (tenant.taxConfig?.taxes || []).map((tax) => {
        const o = byId.get(String(tax.id));
        if (!o) return tax;
        return {
            ...tax,
            ...(o.ratePercent !== null && o.ratePercent !== undefined ? { ratePercent: Number(o.ratePercent) } : {}),
            ...(o.active === false ? { active: false } : {}),
        };
    });
    return { ...tenant, taxConfig: { ...(tenant.taxConfig || {}), taxes } };
}

/** Carga la sucursal y aplica sus impuestos (sin efecto en la principal ni en RD). */
async function withBranchTaxes(tenant, { tenantId, clientId } = {}, deps = {}) {
    if (!tenant || isDominican(tenant) || !clientId || clientId === "default") return tenant;
    const Clients = deps.Client || Client;
    const branch = await Clients.findOne({ tenantId: tenantId || tenant.tenantId, clientId })
        .select("taxOverrides").lean();
    return mergeBranchTaxes(tenant, branch);
}

module.exports = { withBranchTaxes, mergeBranchTaxes, sanitizeTaxOverrides, isDominican };
