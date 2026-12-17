"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { preflightDgiiAuth, assertDgiiAuth, classifyAuthError, dgiiReason } = require("../services/ecf/ecfAuthPreflight");

const delegationError = new Error('DGII_VALIDATE_SEED_FAILED_HTTP_400: "El RNC 40210393829 del certificado no está delegado para realizar transacciones."');
const profile = { enabled: true, environment: "dgii_pre_certification", issuer: { rnc: "101000001" } };
const gw = (impl) => ({ getEcfGateway: () => ({ getToken: impl }) });

test("rechazo de la DGII (no delegado) bloquea antes de cobrar, con mensaje claro", async () => {
    const r = await preflightDgiiAuth(profile, gw(async () => { throw delegationError; }));
    assert.equal(r.ok, false);
    assert.equal(r.code, "ECF_DGII_AUTH_REJECTED");
    assert.match(r.reason, /no está delegado/);
    assert.match(r.message, /Usuario Administrador/);
});

test("DGII caída, timeout o 5xx NO bloquea las ventas (sigue el flujo de contingencia)", async () => {
    for (const msg of ["timeout of 30000ms exceeded", "getaddrinfo ENOTFOUND ecf.dgii.gov.do", "DGII_VALIDATE_SEED_FAILED_HTTP_503: \"x\"", "DGII_VALIDATE_SEED_FAILED_HTTP_429: \"x\"", "DGII_SEED_EMPTY_RESPONSE"]) {
        const r = await preflightDgiiAuth(profile, gw(async () => { throw new Error(msg); }));
        assert.equal(r.ok, true, msg);
        assert.equal(r.unavailable, true, msg);
    }
    assert.equal(classifyAuthError(new Error("DGII_VALIDATE_SEED_FAILED_HTTP_401: {}")), "rejected");
});

test("sandbox interno, e-CF apagado o token correcto: no bloquea", async () => {
    let calls = 0;
    const ok = gw(async () => { calls += 1; return "token"; });
    assert.equal((await preflightDgiiAuth({ ...profile, environment: "internal_sandbox" }, ok)).skipped, true);
    assert.equal((await preflightDgiiAuth({ ...profile, enabled: false }, ok)).skipped, true);
    assert.deepEqual(await preflightDgiiAuth(profile, ok), { ok: true });
    assert.equal(calls, 1);
});

test("assertDgiiAuth lanza 424 sin secuencia usada; lee mensajes JSON de la DGII", async () => {
    await assert.rejects(assertDgiiAuth(profile, gw(async () => { throw delegationError; })), (e) => {
        assert.equal(e.statusCode, 424);
        assert.equal(e.details.sequenceUsed, false);
        return true;
    });
    assert.equal(dgiiReason(new Error('DGII_VALIDATE_SEED_FAILED_HTTP_400: {"mensaje":"Certificado vencido"}')), "Certificado vencido");
});
