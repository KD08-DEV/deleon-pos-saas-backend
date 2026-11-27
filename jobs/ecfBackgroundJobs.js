"use strict";

// Proceso en segundo plano del e-CF (cada minuto, dentro del mismo servidor):
// consulta de estado, contingencia y envíos a receptores electrónicos.
// Cada documento se "reserva" con un candado en MongoDB antes de trabajarlo,
// así dos servidores (o dos ciclos) nunca procesan el mismo a la vez.
// Desactivar con ECF_BACKGROUND_JOBS=off.
const ElectronicTaxDocument = require("../models/electronicTaxDocumentModel");
const ReceivedEcf = require("../models/receivedEcfModel");
const TenantEcfProfile = require("../models/tenantEcfProfileModel");
const EcfEmissionAttempt = require("../models/ecfEmissionAttemptModel");
const issueAttempt = require("../services/ecf/ecfIssueAttempt");
const { getEcfGateway } = require("../services/ecf/gateways/gatewayFactory");
const receptorClient = require("../services/ecf/operations/receptorClient");
const sync = require("../services/ecf/operations/ecfSyncService");

const { DGII_ENVS, DIRECTORY_ENVS, PENDING_STATES, DELIVERY_TYPES, GRACE_MS, LOCK_MS, MAX_STATUS_CHECKS } = sync.constants;
const DELIVERY_WINDOW_MS = 30 * 24 * 3600 * 1000;

function dueFilter(field, now) {
    return { $or: [{ [field]: null }, { [field]: { $exists: false } }, { [field]: { $lte: now } }] };
}
function unlockedFilter(field, now) {
    return { $or: [{ [field]: null }, { [field]: { $exists: false } }, { [field]: { $lte: now } }] };
}

async function claim(Model, filter, lockField, now) {
    return Model.findOneAndUpdate(
        filter,
        { $set: { [lockField]: new Date(now.getTime() + LOCK_MS) } },
        { new: true, sort: { updatedAt: 1 } }
    );
}

async function runOnce({ now = new Date(), limit = 20, deps = {} } = {}) {
    const Docs = deps.ElectronicTaxDocument || ElectronicTaxDocument;
    const Received = deps.ReceivedEcf || ReceivedEcf;
    const Profiles = deps.TenantEcfProfile || TenantEcfProfile;
    const Attempts = deps.EcfEmissionAttempt === undefined ? EcfEmissionAttempt : deps.EcfEmissionAttempt;
    const gatewayFor = deps.getEcfGateway || getEcfGateway;
    const client = deps.receptorClient || receptorClient;
    const directory = deps.directory || sync.createDirectoryCache();
    const profiles = new Map();
    const loadProfile = async (tenantId) => {
        if (!profiles.has(tenantId)) profiles.set(tenantId, await Profiles.findOne({ tenantId }));
        return profiles.get(tenantId);
    };
    const report = { status: [], delivery: [], approvals: [], errors: 0 };

    // 1 y 2. e-CF pendientes con la DGII.
    const graceLimit = new Date(now.getTime() - GRACE_MS);
    for (let i = 0; i < limit; i += 1) {
        const doc = await claim(Docs, {
            "ecf.environment": { $in: DGII_ENVS },
            "ecf.status": { $in: PENDING_STATES },
            // Sin cambios en los últimos 2 minutos: la emisión original ya terminó.
            updatedAt: { $lte: graceLimit },
            "dgiiSync.gaveUpAt": null,
            $and: [dueFilter("dgiiSync.nextCheckAt", now), unlockedFilter("dgiiSync.lockedUntil", now)],
        }, "dgiiSync.lockedUntil", now);
        if (!doc) break;
        doc.dgiiSync = doc.dgiiSync || {};
        doc.dgiiSync.checks = (doc.dgiiSync.checks || 0) + 1;
        doc.dgiiSync.lastCheckedAt = now;
        try {
            const profile = await loadProfile(doc.tenantId);
            const outcome = profile
                ? await sync.syncDocument(doc, { profile, gateway: gatewayFor(doc.ecf.environment), now })
                : "no_profile";
            report.status.push({ id: String(doc._id), outcome });
            doc.dgiiSync.lastError = outcome === "manual_review" || outcome === "skipped_environment" ? doc.dgiiSync.lastError : null;
        } catch (error) {
            report.errors += 1;
            doc.dgiiSync.lastError = String(error?.message || error).slice(0, 300);
            report.status.push({ id: String(doc._id), outcome: "error" });
        }
        if (PENDING_STATES.includes(doc.ecf.status) && !doc.dgiiSync.gaveUpAt) {
            if (doc.dgiiSync.checks >= MAX_STATUS_CHECKS) {
                doc.dgiiSync.gaveUpAt = now;
                doc.dgiiSync.lastError = doc.dgiiSync.lastError || "MAX_CHECKS_REACHED";
            } else {
                doc.dgiiSync.nextCheckAt = sync.backoff(doc.dgiiSync.checks, now);
            }
        }
        doc.dgiiSync.lockedUntil = null;
        await doc.save();
        if (Attempts && !PENDING_STATES.includes(doc.ecf.status)) {
            try {
                const attempt = await Attempts.findOne({ tenantId: doc.tenantId, documentId: doc._id });
                if (attempt) await issueAttempt.complete(Attempts, attempt, doc.ecf.status,
                    { documentId: doc._id, trackId: doc.ecf.trackId || null });
            } catch (error) {
                console.error("[ecfBackgroundJobs] attempt:", error?.message || error);
            }
        }
    }

    // 3. e-CF aceptados para compradores que son receptores electrónicos.
    for (let i = 0; i < limit; i += 1) {
        const doc = await claim(Docs, {
            "ecf.environment": { $in: DIRECTORY_ENVS },
            "ecf.status": { $in: ["accepted", "accepted_with_observation"] },
            "ecf.documentType": { $in: DELIVERY_TYPES },
            "customer.document": { $nin: [null, ""] },
            "timestampsFlow.acceptedAt": { $gte: new Date(now.getTime() - DELIVERY_WINDOW_MS) },
            "receptorDelivery.status": { $in: [null, "pending"] },
            $and: [dueFilter("receptorDelivery.nextAttemptAt", now), unlockedFilter("receptorDelivery.lockedUntil", now)],
        }, "receptorDelivery.lockedUntil", now);
        if (!doc) break;
        doc.receptorDelivery = doc.receptorDelivery || {};
        try {
            const profile = await loadProfile(doc.tenantId);
            const outcome = profile
                ? await sync.deliverToBuyer(doc, { profile, gateway: gatewayFor(doc.ecf.environment), client, directory, now })
                : "no_profile";
            report.delivery.push({ id: String(doc._id), outcome });
        } catch (error) {
            report.errors += 1;
            doc.receptorDelivery.lastError = String(error?.message || error).slice(0, 300);
        }
        doc.receptorDelivery.lockedUntil = null;
        await doc.save();
    }

    // 4. Aprobaciones comerciales emitidas que faltan por entregar al emisor.
    for (let i = 0; i < limit; i += 1) {
        const received = await claim(Received, {
            environment: { $in: DIRECTORY_ENVS },
            "commercial.status": { $in: ["approved", "rejected"] },
            "commercial.acecfXml": { $type: "string" },
            "commercial.issuerDelivery.status": { $in: [null, "pending"] },
            $and: [dueFilter("commercial.issuerDelivery.nextAttemptAt", now),
                unlockedFilter("commercial.issuerDelivery.lockedUntil", now)],
        }, "commercial.issuerDelivery.lockedUntil", now);
        if (!received) break;
        received.commercial.issuerDelivery = received.commercial.issuerDelivery || {};
        try {
            const profile = await loadProfile(received.tenantId);
            const outcome = profile && profile.environment === received.environment
                ? await sync.deliverApprovalToIssuer(received, { profile, gateway: gatewayFor(received.environment), client, directory, now })
                : "skipped";
            if (outcome === "skipped") received.commercial.issuerDelivery.status = "skipped";
            report.approvals.push({ id: String(received._id), outcome });
        } catch (error) {
            report.errors += 1;
            received.commercial.issuerDelivery.lastError = String(error?.message || error).slice(0, 300);
        }
        received.commercial.issuerDelivery.lockedUntil = null;
        await received.save();
    }

    return report;
}

let timer = null;
let running = false;
function startEcfBackgroundJobs({ intervalMs = Number(process.env.ECF_BACKGROUND_INTERVAL_MS || 60000) } = {}) {
    if (String(process.env.ECF_BACKGROUND_JOBS || "").toLowerCase() === "off" || timer) return null;
    timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
            const report = await runOnce();
            const worked = report.status.length + report.delivery.length + report.approvals.length;
            if (worked) console.log("[ecfBackgroundJobs]", JSON.stringify(report).slice(0, 2000));
        } catch (error) {
            console.error("[ecfBackgroundJobs] error:", error?.message || error);
        } finally {
            running = false;
        }
    }, intervalMs);
    timer.unref?.();
    return timer;
}

module.exports = { runOnce, startEcfBackgroundJobs };
