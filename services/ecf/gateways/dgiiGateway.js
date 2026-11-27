const axios = require("axios");
const FormData = require("form-data");

const { getSecurityCodeFromSignedXml } = require("../signer/realSigner");
const { signEcfXml: realSignXml } = require("../signer/signerRouter");
const { generateRfceXmlFromDocument } = require("../xmlBuilder");
const { checkEcfXsd } = require("../ecfXsdValidator");

const TOKEN_CACHE = new Map();

const DEFAULT_ECF_HOST = "https://ecf.dgii.gov.do";
const DEFAULT_FC_HOST = "https://fc.dgii.gov.do";

function getEnvironmentSlug(profile) {
    const env = String(profile?.environment || "").trim();

    if (env === "dgii_pre_certification") {
        return process.env.DGII_ECF_TEST_ENV_SLUG || "testecf";
    }

    if (env === "dgii_certification") {
        return process.env.DGII_ECF_CERT_ENV_SLUG || "certecf";
    }

    if (env === "dgii_production") {
        return process.env.DGII_ECF_PROD_ENV_SLUG || "ecf";
    }


    throw new Error(`DGII_ENVIRONMENT_NOT_SUPPORTED: ${env}`);
}

function getUrls(profile) {
    const slug = getEnvironmentSlug(profile);

    const ecfHost = String(process.env.DGII_ECF_BASE_URL || DEFAULT_ECF_HOST).replace(/\/+$/, "");
    const fcHost = String(process.env.DGII_FC_BASE_URL || DEFAULT_FC_HOST).replace(/\/+$/, "");

    return {
        slug,

        seedUrl:
            `${ecfHost}/${slug}/autenticacion/api/autenticacion/semilla`,

        validateSeedUrl:
            `${ecfHost}/${slug}/autenticacion/api/autenticacion/validarsemilla`,

        receptionUrl:
            `${ecfHost}/${slug}/recepcion/api/facturaselectronicas`,

        queryStatusUrl:
            `${ecfHost}/${slug}/consultaresultado/api/consultas/estado`,

        // Para resumen de factura de consumo e32 menor a RD$250,000.
        // Ojo: tu xmlBuilder todavía genera XML extendido, no resumen FC.
        receptionFcUrl:
            `${fcHost}/${slug}/recepcionfc/api/recepcion/ecf`,
        queryRfceUrl:
            `${fcHost}/${slug}/consultarfce/api/Consultas/Consulta`,

        // Recepción de aprobaciones/rechazos comerciales (ACECF) en la DGII.
        commercialApprovalUrl:
            `${ecfHost}/${slug}/aprobacioncomercial/api/aprobacioncomercial`,

        // Solo existen en TesteCF y producción (eCF), no en CerteCF.
        hasOperationalServices: slug.toLowerCase() !== "certecf",
        trackIdsUrl:
            `${ecfHost}/${slug}/consultatrackids/api/trackids/consulta`,
        directoryByRncUrl:
            `${ecfHost}/${slug}/consultadirectorio/api/consultas/obtenerdirectorioporrnc`,
        annulmentUrl:
            `${ecfHost}/${slug}/anulacionrangos/api/operaciones/anularrango`,
    };
}

function isObject(value) {
    return value && typeof value === "object" && !Buffer.isBuffer(value);
}

function extractXmlTag(xml, tagName) {
    const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
    const match = String(xml || "").match(re);
    return match?.[1]?.trim() || null;
}

function normalizeDgiiResponse(data) {
    let payload = data;

    if (Buffer.isBuffer(payload)) {
        payload = payload.toString("utf8");
    }

    if (typeof payload === "string") {
        const trimmed = payload.trim();

        if (
            (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
            (trimmed.startsWith("[") && trimmed.endsWith("]"))
        ) {
            try {
                return JSON.parse(trimmed);
            } catch {
                return payload;
            }
        }
    }

    return payload;
}

function extractToken(data) {
    const payload = normalizeDgiiResponse(data);

    if (isObject(payload)) {
        return {
            token: payload.token || payload.Token || null,
            expira: payload.expira || payload.Expira || null,
            expedido: payload.expedido || payload.Expedido || null,
            raw: payload,
        };
    }

    const xml = String(payload || "");

    return {
        token: extractXmlTag(xml, "token"),
        expira: extractXmlTag(xml, "expira"),
        expedido: extractXmlTag(xml, "expedido"),
        raw: xml,
    };
}

function extractTrackId(data) {
    const payload = normalizeDgiiResponse(data);

    if (isObject(payload)) {
        return (
            payload.trackId ||
            payload.TrackId ||
            payload.trackID ||
            payload.TrackID ||
            null
        );
    }

    const xml = String(payload || "");
    return (
        extractXmlTag(xml, "trackId") ||
        extractXmlTag(xml, "TrackId") ||
        null
    );
}

function extractMessage(data) {
    const payload = normalizeDgiiResponse(data);

    if (isObject(payload)) {
        const messages =
            payload.mensajes ||
            payload.Mensajes ||
            null;

        if (Array.isArray(messages)) {
            const text = messages
                .map((item) => {
                    if (typeof item === "string") {
                        return item;
                    }

                    return (
                        item?.valor ||
                        item?.Valor ||
                        item?.mensaje ||
                        item?.Mensaje ||
                        item?.message ||
                        ""
                    );
                })
                .filter(Boolean)
                .join(" | ");

            if (text) {
                return text;
            }
        }

        return (
            payload.mensaje ||
            payload.Mensaje ||
            payload.message ||
            payload.error ||
            payload.Error ||
            null
        );
    }

    const xml = String(payload || "");

    return (
        extractXmlTag(xml, "valor") ||
        extractXmlTag(xml, "mensaje") ||
        extractXmlTag(xml, "Mensaje") ||
        extractXmlTag(xml, "error") ||
        extractXmlTag(xml, "Error") ||
        null
    );
}

function getStatusCode(data) {
    const payload = normalizeDgiiResponse(data);

    if (isObject(payload)) {
        return String(payload.codigo ?? payload.Codigo ?? payload.code ?? "");
    }

    const xml = String(payload || "");
    return String(
        extractXmlTag(xml, "codigo") ||
        extractXmlTag(xml, "Codigo") ||
        ""
    );
}

function getStatusText(data) {
    const payload = normalizeDgiiResponse(data);

    if (isObject(payload)) {
        return String(payload.estado || payload.Estado || payload.status || "");
    }

    const xml = String(payload || "");
    return String(
        extractXmlTag(xml, "estado") ||
        extractXmlTag(xml, "Estado") ||
        ""
    );
}

function mapDgiiStatus(data) {
    const code = getStatusCode(data);
    const estado = getStatusText(data);
    const text =
        `${estado} ${extractMessage(data) || ""}`.toLowerCase();

    if (code === "0") return "not_found";
    if (code === "1") return "accepted";
    if (code === "2") return "rejected";
    if (code === "3") return "track_received";
    if (code === "4") return "accepted_with_observation";

    if (text.includes("aceptado condicional")) {
        return "accepted_with_observation";
    }

    if (text.includes("aceptado")) {
        return "accepted";
    }

    if (text.includes("rechaz")) {
        return "rejected";
    }

    if (
        text.includes("proceso") ||
        text.includes("procesando")
    ) {
        return "track_received";
    }

    if (
        text.includes("no encontrado") ||
        text.includes("no fue encontrada")
    ) {
        return "not_found";
    }

    return "track_received";
}

function getTokenCacheKey(profile) {
    const slug = getEnvironmentSlug(profile);
    const rnc = String(profile?.issuer?.rnc || "").trim();
    return `${slug}:${rnc}`;
}

function isTokenValid(cached) {
    if (!cached?.token) {
        return false;
    }

    if (!cached?.expiresAt) {
        return false;
    }

    return Date.now() < cached.expiresAt - 120000;
}

function parseExpiryDate(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function buildXmlForm({ xml, filename }) {
    const form = new FormData();

    form.append("xml", Buffer.from(String(xml || ""), "utf8"), {
        filename,
        contentType: "text/xml",
    });

    return form;
}

async function requestSeed(profile) {
    const urls = getUrls(profile);

    const response = await axios.get(urls.seedUrl, {
        headers: {
            accept: "*/*",
        },
        responseType: "text",
        timeout: Number(process.env.DGII_ECF_TIMEOUT_MS || 30000),
    });

    if (!response.data) {
        throw new Error("DGII_SEED_EMPTY_RESPONSE");
    }

    return String(response.data);
}

async function validateSignedSeed({ profile, signedSeedXml }) {
    const urls = getUrls(profile);

    const form = buildXmlForm({
        xml: signedSeedXml,
        filename: "semilla_firmada.xml",
    });

    const response = await axios.post(urls.validateSeedUrl, form, {
        headers: {
            accept: "application/json",
            ...form.getHeaders(),
        },
        timeout: Number(process.env.DGII_ECF_TIMEOUT_MS || 30000),
        validateStatus: () => true,
    });

    if (response.status < 200 || response.status >= 300) {
        throw new Error(
            `DGII_VALIDATE_SEED_FAILED_HTTP_${response.status}: ${JSON.stringify(response.data)}`
        );
    }

    const tokenPayload = extractToken(response.data);

    if (!tokenPayload.token) {
        throw new Error(
            `DGII_TOKEN_NOT_FOUND_IN_RESPONSE: ${JSON.stringify(response.data)}`
        );
    }

    return tokenPayload;
}

async function getToken(profile) {
    const cacheKey = getTokenCacheKey(profile);
    const cached = TOKEN_CACHE.get(cacheKey);

    if (isTokenValid(cached)) {
        return cached.token;
    }

    const seedXml = await requestSeed(profile);

    const signedSeed = await realSignXml({
        xml: seedXml,
        profile,
    });

    const tokenPayload = await validateSignedSeed({
        profile,
        signedSeedXml: signedSeed.signedXml,
    });

    const expiresAt = parseExpiryDate(tokenPayload.expira);

    TOKEN_CACHE.set(cacheKey, {
        token: tokenPayload.token,
        expiresAt,
        raw: tokenPayload.raw,
    });

    return tokenPayload.token;
}

function shouldUseConsumerSummary(document) {
    const documentType = String(document?.ecf?.documentType || "").trim();
    const total = Number(document?.totals?.total || 0);

    // DGII indica que e32 menor a 250,000 va por resumen de factura de consumo.
    return documentType === "32" && total > 0 && total < 250000;
}

async function submitDocument({
                                  signedXml,
                                  profile,
                                  document,
                              }) {
    if (!signedXml) {
        throw new Error("SIGNED_XML_REQUIRED");
    }

    if (!profile) {
        throw new Error("ECF_PROFILE_REQUIRED");
    }

    if (!document?.ecf?.eNCF) {
        throw new Error("ECF_DOCUMENT_ENCF_REQUIRED");
    }

    const urls = getUrls(profile);
    const token = await getToken(profile);

    const useConsumerSummary =
        shouldUseConsumerSummary(document);

    const targetUrl = useConsumerSummary
        ? urls.receptionFcUrl
        : urls.receptionUrl;

    const issuerRnc = String(
        profile?.issuer?.rnc || ""
    ).replace(/\D/g, "");

    const eNCF = String(
        document?.ecf?.eNCF || ""
    ).trim();

    if (!issuerRnc) {
        throw new Error("ECF_ISSUER_RNC_REQUIRED");
    }

    let xmlToSend = signedXml;

    // DGII recomienda RNC + eNCF.
    let filename = `${issuerRnc}${eNCF}.xml`;

    let rawRfceXml = null;
    let rfceSecurityCode = null;

    if (useConsumerSummary) {
        // IMPORTANTE:
        // Código de seguridad del e-CF ORIGINAL,
        // no del RFCE.
        rfceSecurityCode =
            getSecurityCodeFromSignedXml(signedXml);

        rawRfceXml = generateRfceXmlFromDocument({
            profile,
            document,
            securityCode: rfceSecurityCode,
        });

        // Prevalidación del RFCE antes de firmar (aún no contiene Signature).
        await checkEcfXsd({ xml: rawRfceXml, format: "RFCE32", stage: "preflight" });

        const signedRfce = await realSignXml({
            xml: rawRfceXml,
            profile,
        });

        await checkEcfXsd({ xml: signedRfce.signedXml, format: "RFCE32", stage: "signed" });
        xmlToSend = signedRfce.signedXml;

        // También RFCE usa RNC + eNCF.
        filename = `${issuerRnc}${eNCF}.xml`;
    }

    const form = buildXmlForm({
        xml: xmlToSend,
        filename,
    });

    const response = await axios.post(
        targetUrl,
        form,
        {
            headers: {
                accept: "application/json",
                Authorization: `Bearer ${token}`,
                ...form.getHeaders(),
            },

            timeout: Number(
                process.env.DGII_ECF_TIMEOUT_MS || 30000
            ),

            validateStatus: () => true,
        }
    );

    const responsePayload =
        normalizeDgiiResponse(response.data);

    if (
        response.status < 200 ||
        response.status >= 300
    ) {
        throw new Error(
            `DGII_SUBMIT_FAILED_HTTP_${response.status}: ${JSON.stringify(
                responsePayload
            )}`
        );
    }

    const message = extractMessage(responsePayload);

    // ==============================================
    // RFCE: e32 menor de RD$250,000
    // ==============================================
    if (useConsumerSummary) {
        const code = getStatusCode(responsePayload);
        const status = mapDgiiStatus(responsePayload);

        const ok =
            status === "accepted" ||
            status === "accepted_with_observation";

        return {
            ok,
            status,
            code,

            // RFCE NO devuelve TrackId.
            trackId: null,

            message,

            eNCF:
                responsePayload?.encf ||
                responsePayload?.eNCF ||
                eNCF,

            sequenceUsed:
                responsePayload?.secuenciaUtilizada ??
                null,

            securityCode: rfceSecurityCode,

            // XML del resumen tal como se envió, para conservarlo y descargarlo.
            rfceSignedXml: xmlToSend,

            raw: {
                environment: profile.environment,
                dgiiEnvironmentSlug: urls.slug,
                endpoint: targetUrl,
                usedConsumerSummary: true,
                rfceGenerated: true,
                rfceXmlLength:
                    rawRfceXml?.length || 0,
                httpStatus: response.status,
                response: responsePayload,
            },
        };
    }

    // ==============================================
    // e-CF normal
    // ==============================================
    const trackId =
        extractTrackId(responsePayload);

    if (!trackId) {
        throw new Error(
            `DGII_TRACKID_NOT_FOUND_IN_RESPONSE: ${JSON.stringify(
                responsePayload
            )}`
        );
    }

    return {
        ok: true,
        status: "track_received",
        trackId,
        message,

        raw: {
            environment: profile.environment,
            dgiiEnvironmentSlug: urls.slug,
            endpoint: targetUrl,
            usedConsumerSummary: false,
            rfceGenerated: false,
            rfceXmlLength: 0,
            httpStatus: response.status,
            response: responsePayload,
        },
    };
}
async function queryStatus({ trackId, profile }) {
    if (!trackId) {
        throw new Error("TRACK_ID_REQUIRED");
    }

    const urls = getUrls(profile);
    const token = await getToken(profile);

    const response = await axios.get(urls.queryStatusUrl, {
        params: {
            trackid: trackId,
        },
        headers: {
            accept: "application/json",
            Authorization: `bearer ${token}`,
        },
        timeout: Number(process.env.DGII_ECF_TIMEOUT_MS || 30000),
        validateStatus: () => true,
    });

    if (response.status < 200 || response.status >= 300) {
        throw new Error(
            `DGII_QUERY_STATUS_FAILED_HTTP_${response.status}: ${JSON.stringify(response.data)}`
        );
    }

    const status = mapDgiiStatus(response.data);
    const code = getStatusCode(response.data);
    const estado = getStatusText(response.data);
    const message = extractMessage(response.data) || estado || status;

    return {
        ok: true,
        status,
        code,
        message,
        trackId,
        raw: {
            environment: profile.environment,
            dgiiEnvironmentSlug: urls.slug,
            endpoint: urls.queryStatusUrl,
            httpStatus: response.status,
            response: response.data,
        },
    };
}
async function queryRfceStatus({
                                   profile,
                                   rncEmisor,
                                   eNCF,
                                   securityCode,
                               }) {
    const finalRnc = String(
        rncEmisor ||
        profile?.issuer?.rnc ||
        ""
    ).replace(/\D/g, "");

    const finalENCF = String(
        eNCF || ""
    ).trim();

    const finalSecurityCode = String(
        securityCode || ""
    ).trim();

    if (!finalRnc) {
        throw new Error("RFCE_RNC_EMISOR_REQUIRED");
    }

    if (!finalENCF) {
        throw new Error("RFCE_ENCF_REQUIRED");
    }

    if (!finalSecurityCode) {
        throw new Error(
            "RFCE_SECURITY_CODE_REQUIRED"
        );
    }

    const urls = getUrls(profile);
    const token = await getToken(profile);

    const response = await axios.get(
        urls.queryRfceUrl,
        {
            params: {
                RNC_Emisor: finalRnc,
                ENCF: finalENCF,
                Cod_Seguridad_eCF:
                finalSecurityCode,
            },

            headers: {
                accept: "application/json",
                Authorization: `Bearer ${token}`,
            },

            timeout: Number(
                process.env.DGII_ECF_TIMEOUT_MS || 30000
            ),

            validateStatus: () => true,
        }
    );

    const responsePayload =
        normalizeDgiiResponse(response.data);

    if (
        response.status < 200 ||
        response.status >= 300
    ) {
        throw new Error(
            `DGII_QUERY_RFCE_FAILED_HTTP_${response.status}: ${JSON.stringify(
                responsePayload
            )}`
        );
    }

    const status =
        mapDgiiStatus(responsePayload);

    const code =
        getStatusCode(responsePayload);

    const message =
        extractMessage(responsePayload) ||
        getStatusText(responsePayload) ||
        status;

    return {
        ok: true,
        status,
        code,
        message,
        eNCF: finalENCF,
        securityCode: finalSecurityCode,

        raw: {
            environment: profile.environment,
            dgiiEnvironmentSlug: urls.slug,
            endpoint: urls.queryRfceUrl,
            httpStatus: response.status,
            response: responsePayload,
        },
    };
}

/**
 * Envía a la DGII una aprobación o rechazo comercial firmado (ACECF).
 * Respuesta DGII: { mensaje: [..], estado, codigo } (1 aprobada, 2 rechazada).
 */
async function submitCommercialApproval({ signedXml, profile, fileName }) {
    if (!signedXml) throw new Error("SIGNED_XML_REQUIRED");
    const urls = getUrls(profile);
    const token = await getToken(profile);
    const form = buildXmlForm({ xml: signedXml, filename: fileName || "aprobacion_comercial.xml" });
    const response = await axios.post(urls.commercialApprovalUrl, form, {
        headers: { accept: "application/json", Authorization: `bearer ${token}`, ...form.getHeaders() },
        timeout: Number(process.env.DGII_ECF_TIMEOUT_MS || 30000),
        validateStatus: () => true,
    });
    const data = normalizeDgiiResponse(response.data);
    const mensajes = [].concat(data?.mensaje || data?.mensajes || data?.Mensaje || [])
        .map((m) => (typeof m === "string" ? m : JSON.stringify(m)));
    return {
        ok: response.status >= 200 && response.status < 300,
        httpStatus: response.status,
        codigo: data?.codigo !== undefined ? String(data.codigo) : null,
        estado: data?.estado !== undefined ? String(data.estado) : null,
        mensajes,
        raw: data,
    };
}

function operationalUrls(profile) {
    const urls = getUrls(profile);
    if (!urls.hasOperationalServices) {
        const err = new Error("DGII_SERVICE_NOT_AVAILABLE_IN_CERTIFICATION");
        err.code = "DGII_SERVICE_NOT_AVAILABLE_IN_CERTIFICATION";
        throw err;
    }
    return urls;
}

/**
 * TrackIds que la DGII tiene registrados para un e-NCF (TesteCF y producción).
 * Sirve para saber si un envío que falló por red sí llegó a la DGII.
 * @returns {Array<{ trackId, estado, fechaRecepcion }>}
 */
async function queryTrackIds({ profile, eNCF }) {
    const urls = operationalUrls(profile);
    const token = await getToken(profile);
    const response = await axios.get(urls.trackIdsUrl, {
        params: { rncemisor: String(profile?.issuer?.rnc || "").replace(/\D/g, ""), encf: eNCF },
        headers: { accept: "application/json", Authorization: `bearer ${token}` },
        timeout: Number(process.env.DGII_ECF_TIMEOUT_MS || 30000),
        validateStatus: () => true,
    });
    if (response.status === 404) return [];
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`DGII_TRACKIDS_FAILED_HTTP_${response.status}`);
    }
    const data = normalizeDgiiResponse(response.data);
    const list = Array.isArray(data) ? data : (data ? [data] : []);
    return list
        .map((row) => ({
            trackId: row?.trackId || row?.TrackId || null,
            estado: String(row?.estado || row?.Estado || ""),
            fechaRecepcion: row?.fechaRecepcion || row?.FechaRecepcion || null,
        }))
        .filter((row) => row.trackId);
}

/**
 * Directorio de receptores electrónicos de la DGII por RNC.
 * @returns {null|{ nombre, rnc, urlRecepcion, urlAceptacion, urlOpcional }}
 */
async function getDirectoryByRnc({ profile, rnc }) {
    const urls = operationalUrls(profile);
    const token = await getToken(profile);
    const response = await axios.get(urls.directoryByRncUrl, {
        params: { RNC: String(rnc || "").replace(/\D/g, "") },
        headers: { accept: "application/json", Authorization: `bearer ${token}` },
        timeout: Number(process.env.DGII_ECF_TIMEOUT_MS || 30000),
        validateStatus: () => true,
    });
    if (response.status === 404 || response.status === 204) return null;
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`DGII_DIRECTORY_FAILED_HTTP_${response.status}`);
    }
    const data = normalizeDgiiResponse(response.data);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== "object") return null;
    const pick = (...keys) => keys.map((k) => row[k]).find((v) => typeof v === "string" && v.trim()) || null;
    const entry = {
        nombre: pick("nombre", "Nombre"),
        rnc: pick("rnc", "RNC", "Rnc"),
        urlRecepcion: pick("urlRecepcion", "UrlRecepcion", "URLRecepcion"),
        urlAceptacion: pick("urlAceptacion", "UrlAceptacion", "URLAceptacion"),
        urlOpcional: pick("urlOpcional", "UrlOpcional", "URLOpcional"),
    };
    return entry.urlRecepcion || entry.urlAceptacion ? entry : null;
}

/** Envía a la DGII una anulación de rangos de e-NCF (ANECF) firmada. */
async function submitAnnulment({ signedXml, profile, fileName }) {
    const urls = operationalUrls(profile);
    const token = await getToken(profile);
    const form = buildXmlForm({ xml: signedXml, filename: fileName || "anulacion.xml" });
    const response = await axios.post(urls.annulmentUrl, form, {
        headers: { accept: "application/json", Authorization: `bearer ${token}`, ...form.getHeaders() },
        timeout: Number(process.env.DGII_ECF_TIMEOUT_MS || 30000),
        validateStatus: () => true,
    });
    const data = normalizeDgiiResponse(response.data);
    const mensajes = [].concat(data?.mensajes || data?.mensaje || data?.Mensajes || [])
        .map((m) => (typeof m === "string" ? m : JSON.stringify(m)));
    return {
        ok: response.status >= 200 && response.status < 300,
        httpStatus: response.status,
        codigo: data?.codigo !== undefined ? String(data.codigo) : null,
        nombre: data?.nombre || null,
        mensajes,
        raw: data,
    };
}

module.exports = {
    queryTrackIds,
    getDirectoryByRnc,
    submitAnnulment,
    getUrls,
    submitCommercialApproval,
    submitDocument,
    queryStatus,
    queryRfceStatus,
    getToken,
    requestSeed,
};