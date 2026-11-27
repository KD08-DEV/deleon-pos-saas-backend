"use strict";
// Bloque 6: seguimiento automático, contingencia, envíos a receptores y anulación ANECF.
const test = require("node:test");
const assert = require("node:assert/strict");

const receptorClient = require("../services/ecf/operations/receptorClient");
const sync = require("../services/ecf/operations/ecfSyncService");
const { annulSequences, normalizeRanges, toENCF } = require("../services/ecf/operations/ecfAnnulmentService");
const { runOnce } = require("../jobs/ecfBackgroundJobs");

const fakeSign = async ({ xml }) => ({
    signedXml: String(xml).replace(/<\/(\w+)>\s*$/, '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"><SignatureValue>QWERTY123</SignatureValue></Signature></$1>'),
});

function makeDoc(overrides = {}) {
    return {
        _id: "doc1",
        tenantId: "t1",
        ecf: { environment: "dgii_pre_certification", documentType: "31", eNCF: "E310000000005", status: "track_received", trackId: "TRK-1", ...(overrides.ecf || {}) },
        issuer: { rnc: "131000000" },
        customer: { document: "101000000", ...(overrides.customer || {}) },
        totals: { total: 1180, ...(overrides.totals || {}) },
        xml: { signed: "<ECF><SignatureValue>ABCDEF123</SignatureValue></ECF>", ...(overrides.xml || {}) },
        dgiiResponse: {},
        dgiiSync: {},
        receptorDelivery: {},
        timestampsFlow: {},
    };
}
const profile = { tenantId: "t1", environment: "dgii_pre_certification", issuer: { rnc: "131000000" } };

test("serviceUrl: agrega la ruta estándar y exige HTTPS", () => {
    const { serviceUrl, PATHS } = receptorClient;
    assert.equal(serviceUrl("https://rx.do/", PATHS.reception), "https://rx.do/fe/recepcion/api/ecf");
    assert.equal(serviceUrl("https://rx.do/fe/recepcion/api/ecf", PATHS.reception), "https://rx.do/fe/recepcion/api/ecf");
    // La URL de aceptación del directorio puede venir completa: se cambia por la del servicio pedido.
    assert.equal(serviceUrl("https://rx.do/fe/aprobacioncomercial/api/ecf", PATHS.seed), "https://rx.do/fe/autenticacion/api/semilla");
    assert.throws(() => serviceUrl("http://rx.do", PATHS.reception), /RECEPTOR_URL_NOT_HTTPS/);
    assert.throws(() => serviceUrl("no es url", PATHS.reception), /RECEPTOR_URL_INVALID/);
});

test("sendEcfToReceptor: semilla, token y acuse ARECF", async () => {
    const calls = [];
    const http = {
        get: async (url) => { calls.push(["GET", url]); return { status: 200, data: "<SemillaModel><valor>abc</valor></SemillaModel>" }; },
        post: async (url, form, opts) => {
            calls.push(["POST", url, opts.headers.Authorization || null]);
            if (url.endsWith("validacioncertificado")) return { status: 200, data: { token: "TOK", expira: "x" } };
            return { status: 200, data: "<ARECF><DetalleAcusedeRecibo><Estado>0</Estado></DetalleAcusedeRecibo></ARECF>" };
        },
    };
    const res = await receptorClient.sendEcfToReceptor({
        entry: { urlRecepcion: "https://rx.do", urlOpcional: "https://rx.do" },
        profile, signedXml: "<ECF/>", fileName: "a.xml", http, sign: fakeSign,
    });
    assert.equal(res.estado, "0");
    assert.deepEqual(calls.map((c) => c[1]), [
        "https://rx.do/fe/autenticacion/api/semilla",
        "https://rx.do/fe/autenticacion/api/validacioncertificado",
        "https://rx.do/fe/recepcion/api/ecf",
    ]);
    assert.equal(calls[2][2], "Bearer TOK");
});

test("syncDocument: e-CF en proceso pasa a aceptado", async () => {
    const doc = makeDoc();
    const gateway = { queryStatus: async () => ({ status: "accepted", code: "1", message: "Aceptado" }) };
    const out = await sync.syncDocument(doc, { profile, gateway });
    assert.equal(out, "final_accepted");
    assert.equal(doc.ecf.status, "accepted");
    assert.ok(doc.timestampsFlow.acceptedAt);
});

test("contingencia: si la DGII ya lo tiene, se adopta el TrackId sin reenviar", async () => {
    const doc = makeDoc({ ecf: { status: "signed", trackId: null } });
    let submitted = false;
    const gateway = {
        queryTrackIds: async () => [{ trackId: "TRK-OLD", estado: "Aceptado" }],
        queryStatus: async () => ({ status: "accepted", code: "1" }),
        submitDocument: async () => { submitted = true; return {}; },
    };
    assert.equal(await sync.syncDocument(doc, { profile, gateway }), "adopted_existing");
    assert.equal(submitted, false);
    assert.equal(doc.ecf.trackId, "TRK-OLD");
    assert.equal(doc.ecf.status, "accepted");
    assert.equal(doc.ecf.securityCode, "ABCDEF");
});

test("contingencia: si la DGII no lo tiene, se reenvía el mismo XML firmado", async () => {
    const doc = makeDoc({ ecf: { status: "signed", trackId: null } });
    let sentXml = null;
    const gateway = {
        queryTrackIds: async () => [],
        submitDocument: async ({ signedXml }) => { sentXml = signedXml; return { trackId: "TRK-NEW", raw: {} }; },
    };
    assert.equal(await sync.syncDocument(doc, { profile, gateway }), "resubmitted");
    assert.equal(sentXml, doc.xml.signed);
    assert.equal(doc.ecf.status, "track_received");
    assert.ok(doc.dgiiSync.resubmittedAt);
});

test("contingencia: en CerteCF no se reenvía solo; otro ambiente no se toca", async () => {
    const cert = { ...profile, environment: "dgii_certification" };
    const doc = makeDoc({ ecf: { status: "signed", trackId: null, environment: "dgii_certification" } });
    const gateway = { submitDocument: async () => { throw new Error("no debe reenviar"); } };
    assert.equal(await sync.syncDocument(doc, { profile: cert, gateway }), "manual_review");
    assert.ok(doc.dgiiSync.gaveUpAt);

    const other = makeDoc({ ecf: { environment: "dgii_production" } });
    assert.equal(await sync.syncDocument(other, { profile, gateway }), "skipped_environment");
});

test("deliverToBuyer: receptor electrónico, duplicado, no electrónico y reintento", async () => {
    const directory = sync.createDirectoryCache();
    const gateway = { getDirectoryByRnc: async ({ rnc }) => (rnc === "101000000" ? { nombre: "Cliente SRL", urlRecepcion: "https://rx.do" } : null) };
    const ok = makeDoc({ ecf: { status: "accepted" } });
    const client = { sendEcfToReceptor: async () => ({ estado: "1", codigo: "3", acuseXml: "<ARECF/>" }) };
    assert.equal(await sync.deliverToBuyer(ok, { profile, gateway, client, directory }), "delivered");
    assert.equal(ok.receptorDelivery.receptorName, "Cliente SRL");

    const notElectronic = makeDoc({ customer: { document: "999999999" } });
    assert.equal(await sync.deliverToBuyer(notElectronic, { profile, gateway, client, directory }), "not_electronic");

    const failing = makeDoc();
    const now = new Date("2026-11-27T12:00:00Z");
    const broken = { sendEcfToReceptor: async () => { const e = new Error("x"); e.code = "RECEPTOR_RECEPTION_FAILED"; throw e; } };
    assert.equal(await sync.deliverToBuyer(failing, { profile, gateway, client: broken, directory, now }), "retry");
    assert.equal(failing.receptorDelivery.status, "pending");
    assert.equal(failing.receptorDelivery.lastError, "RECEPTOR_RECEPTION_FAILED");
    assert.ok(failing.receptorDelivery.nextAttemptAt > now);
});

test("runOnce: procesa pendientes, libera el candado y completa el intento", async () => {
    const doc = makeDoc();
    let saved = 0;
    doc.save = async () => { saved += 1; };
    let served = false;
    const Docs = { findOneAndUpdate: async (filter) => {
        if (!served && filter["ecf.status"]?.$in?.includes("track_received")) { served = true; return doc; }
        return null;
    } };
    const completed = [];
    const report = await runOnce({ deps: {
        ElectronicTaxDocument: Docs,
        ReceivedEcf: { findOneAndUpdate: async () => null },
        TenantEcfProfile: { findOne: async () => profile },
        EcfEmissionAttempt: {
            findOne: async () => ({ _id: "a1" }),
            updateOne: async (q, u) => { completed.push(u); },
        },
        getEcfGateway: () => ({ queryStatus: async () => ({ status: "rejected", code: "2" }) }),
    } });
    assert.deepEqual(report.status, [{ id: "doc1", outcome: "final_rejected" }]);
    assert.equal(doc.dgiiSync.lockedUntil, null);
    assert.equal(saved, 1);
    assert.equal(completed.length, 1);
});

test("normalizeRanges: valida tipos, orden y solapes", () => {
    const { ranges, total } = normalizeRanges([{ tipo: "E32", desde: "E320000000010", hasta: 12 }, { tipo: "31", desde: 1 }]);
    assert.equal(total, 4);
    assert.deepEqual(ranges.map((r) => [r.tipo, r.desde, r.hasta]), [["31", 1, 1], ["32", 10, 12]]);
    assert.throws(() => normalizeRanges([{ tipo: "99", desde: 1 }]), /ANNULMENT_TYPE_NOT_ALLOWED/);
    assert.throws(() => normalizeRanges([{ tipo: "32", desde: 5, hasta: 2 }]), /ANNULMENT_RANGE_INVERTED/);
    assert.throws(() => normalizeRanges([{ tipo: "32", desde: 1, hasta: 5 }, { tipo: "32", desde: 5 }]), /ANNULMENT_RANGES_OVERLAP/);
    assert.throws(() => normalizeRanges([{ tipo: "32", desde: "E310000000001" }]), /ANNULMENT_TYPE_MISMATCH/);
    assert.equal(toENCF("32", 15), "E320000000015");
});

function annulDeps({ environment = "dgii_pre_certification", next = 20, issued = null, gateway } = {}) {
    const state = { tenantId: "t1", environment, issuer: { rnc: "131000000" }, documentTypes: { e32: { preCertificationNextSequence: next, sandboxNextSequence: next, nextSequence: next, authorizedFrom: 1, authorizedTo: 100 } } };
    const created = [];
    const chain = (value) => ({ select: () => ({ lean: async () => value }) });
    return {
        state,
        created,
        deps: {
            TenantEcfProfile: {
                findOne: async () => JSON.parse(JSON.stringify(state)),
                updateOne: async (q, u) => {
                    for (const [path, value] of Object.entries(u.$max)) {
                        const [, type, field] = path.split(".");
                        state.documentTypes[type][field] = Math.max(state.documentTypes[type][field], value);
                    }
                },
            },
            ElectronicTaxDocument: { findOne: () => chain(issued) },
            EcfAnnulment: { findOne: () => chain(null), create: async (d) => { created.push(d); return { _id: "an1", ...d }; } },
            getEcfGateway: () => gateway,
            signEcfXml: fakeSign,
            now: new Date("2026-11-27T15:00:00Z"),
        },
    };
}

test("anulación: aparta la secuencia, firma el ANECF y lo envía en TesteCF", async () => {
    let sent = null;
    const { deps, state, created } = annulDeps({ gateway: { submitAnnulment: async (args) => { sent = args; return { ok: true, httpStatus: 200, codigo: "0", mensajes: [] }; } } });
    const { annulment, advanced } = await annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 18, hasta: 25 }], deps });
    assert.equal(annulment.status, "sent");
    assert.equal(annulment.total, 8);
    assert.equal(state.documentTypes.e32.preCertificationNextSequence, 26);
    assert.deepEqual(advanced, [{ tipo: "32", from: 20, to: 26 }]);
    assert.match(sent.signedXml, /<ANECF/);
    assert.match(sent.signedXml, /<SecuenciaeNCFDesde>E320000000018<\/SecuenciaeNCFDesde>/);
    assert.match(sent.signedXml, /<CantidadeNCFAnulados>8<\/CantidadeNCFAnulados>/);
    assert.equal(created.length, 1);
});

test("anulación: bloquea e-CF emitidos, huecos, CerteCF y simula en sandbox", async () => {
    const issued = annulDeps({ issued: { ecf: { eNCF: "E320000000019", status: "accepted" } } });
    await assert.rejects(annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 18, hasta: 19 }], deps: issued.deps }), /ANNULMENT_RANGE_HAS_ISSUED_DOCUMENTS/);

    const gap = annulDeps();
    await assert.rejects(annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 30, hasta: 40 }], deps: gap.deps }), /ANNULMENT_LEAVES_GAP/);

    const cert = annulDeps({ environment: "dgii_certification" });
    await assert.rejects(annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 1 }], deps: cert.deps }), /DGII_SERVICE_NOT_AVAILABLE_IN_CERTIFICATION/);

    const prod = annulDeps({ environment: "dgii_production" });
    await assert.rejects(annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 15, hasta: 150 }], deps: prod.deps }), /ANNULMENT_OUTSIDE_AUTHORIZED_RANGE/);

    const sandbox = annulDeps({ environment: "internal_sandbox", gateway: { submitAnnulment: async () => { throw new Error("no debe enviar"); } } });
    const { annulment } = await annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 5, hasta: 6 }], deps: sandbox.deps });
    assert.equal(annulment.status, "simulated");
    assert.equal(sandbox.state.documentTypes.e32.sandboxNextSequence, 20);
});

test("anulación en sandbox no usa el certificado; si la firma falla no se mueve la secuencia", async () => {
    // Sandbox sin firmador inyectado: debe usar la firma de prueba (sin descargar certificado).
    const sandbox = annulDeps({ environment: "internal_sandbox", next: 4 });
    delete sandbox.deps.signEcfXml;
    const { annulment } = await annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 4, hasta: 6 }], deps: sandbox.deps });
    assert.equal(annulment.status, "simulated");
    assert.equal(sandbox.state.documentTypes.e32.sandboxNextSequence, 7);

    // TesteCF con firma que falla (p. ej. no se pudo descargar el certificado).
    const broken = annulDeps({ next: 4 });
    broken.deps.signEcfXml = async () => { throw new Error("CERTIFICATE_DOWNLOAD_FAILED: fetch failed"); };
    await assert.rejects(annulSequences({ tenantId: "t1", ranges: [{ tipo: "32", desde: 4, hasta: 6 }], deps: broken.deps }), /CERTIFICATE_DOWNLOAD_FAILED/);
    assert.equal(broken.state.documentTypes.e32.preCertificationNextSequence, 4);
    assert.equal(broken.created.length, 0);
});
