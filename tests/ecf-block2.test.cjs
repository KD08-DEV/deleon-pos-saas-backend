"use strict";
// Bloque 2 e-CF: generador genérico para los 10 tipos de e-CF y los documentos
// de soporte de la DGII (ACECF, ARECF, ANECF), con XSD oficial y firma.
process.env.ECF_XSD_MODE = "enforce";
process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test";
process.env.ECF_FIELD_SECRET ||= "0123456789abcdef0123456789abcdef";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const forge = require("node-forge");
const { serializeEcfXml } = require("../services/ecf/generic/ecfXmlSerializer");
const { checkEcfBusinessRules } = require("../services/ecf/generic/ecfBusinessRules");
const { listLeafPaths, getSchema } = require("../services/ecf/generic/ecfSchemaRegistry");
const pipeline = require("../services/ecf/generic/ecfDocumentPipeline");
const { signXmlWithPem } = require("../services/ecf/signer/realSigner");
const { generateEcfXml } = require("../services/ecf/xmlBuilder");

// Certificado de prueba autofirmado.
const keys = forge.pki.rsa.generateKeyPair(2048);
const cert = forge.pki.createCertificate();
cert.publicKey = keys.publicKey;
cert.serialNumber = "01";
cert.validity.notBefore = new Date();
cert.validity.notAfter = new Date(Date.now() + 864e5);
const attrs = [{ name: "commonName", value: "Prueba" }];
cert.setSubject(attrs);
cert.setIssuer(attrs);
cert.sign(keys.privateKey, forge.md.sha256.create());
const privateKeyPem = forge.pki.privateKeyToPem(keys.privateKey);
const certificatePem = forge.pki.certificateToPem(cert);
const sign = async (xml) => signXmlWithPem({ xml, privateKeyPem, certificatePem });

const FIRMA = "27-11-2026 14:30:00";
const emisor = { RNCEmisor: "131234567", RazonSocialEmisor: "Restaurante Prueba SRL", DireccionEmisor: "Calle 1, Santo Domingo", FechaEmision: "27-11-2026" };

function item(n, { ind = "1", price = "100.00", qty = "1", monto, bs = "1", extra = {} } = {}) {
    return { NumeroLinea: String(n), IndicadorFacturacion: ind, ...extra.beforeName, NombreItem: `Artículo ${n}`, IndicadorBienoServicio: bs,
        CantidadItem: qty, PrecioUnitarioItem: price, ...extra.afterPrice, MontoItem: monto ?? (Number(price) * Number(qty)).toFixed(2) };
}

const FIXTURES = {
    // Crédito fiscal: dos tasas (18% y exento), dos formas de pago y otra moneda.
    31: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "31", eNCF: "E310000000001", FechaVencimientoSecuencia: "31-12-2027", IndicadorMontoGravado: "0",
                TipoIngresos: "01", TipoPago: "1",
                TablaFormasPago: { FormaDePago: [{ FormaPago: "1", MontoPago: "186.00" }, { FormaPago: "3", MontoPago: "100.00" }] } },
            Emisor: emisor,
            Comprador: { RNCComprador: "101672919", RazonSocialComprador: "Cliente Empresa SRL" },
            Totales: { MontoGravadoTotal: "200.00", MontoGravadoI1: "200.00", MontoExento: "50.00", ITBIS1: "18",
                TotalITBIS: "36.00", TotalITBIS1: "36.00", MontoTotal: "286.00" },
            OtraMoneda: { TipoMoneda: "USD", TipoCambio: "59.5000", MontoTotalOtraMoneda: "4.81" },
        },
        DetallesItems: { Item: [item(1, { price: "100.00", qty: "2" }), item(2, { ind: "4", price: "50.00" })] },
        FechaHoraFirma: FIRMA,
    },
    // Consumo: propina legal (impuesto adicional 001) y descuento en la línea.
    32: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "32", eNCF: "E320000000001", TipoIngresos: "01", TipoPago: "1",
                TablaFormasPago: { FormaDePago: { FormaPago: "1", MontoPago: "115.20" } } },
            Emisor: emisor,
            Comprador: {},
            Totales: { MontoGravadoTotal: "90.00", MontoGravadoI1: "90.00", ITBIS1: "18", TotalITBIS: "16.20", TotalITBIS1: "16.20",
                MontoImpuestoAdicional: "9.00",
                ImpuestosAdicionales: { ImpuestoAdicional: { TipoImpuesto: "001", TasaImpuestoAdicional: "10.00", OtrosImpuestosAdicionales: "9.00" } },
                MontoTotal: "115.20" },
        },
        DetallesItems: { Item: [item(1, { price: "100.00", monto: "90.00",
            extra: { afterPrice: { DescuentoMonto: "10.00" } } })] },
        FechaHoraFirma: FIRMA,
    },
    33: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "33", eNCF: "E330000000001", FechaVencimientoSecuencia: "31-12-2027", TipoPago: "1" },
            Emisor: emisor,
            Comprador: { RNCComprador: "101672919", RazonSocialComprador: "Cliente Empresa SRL" },
            Totales: { MontoGravadoTotal: "100.00", MontoGravadoI1: "100.00", ITBIS1: "18", TotalITBIS: "18.00", TotalITBIS1: "18.00", MontoTotal: "118.00" },
        },
        DetallesItems: { Item: [item(1)] },
        InformacionReferencia: { NCFModificado: "E310000000001", FechaNCFModificado: "27-11-2026", CodigoModificacion: "3" },
        FechaHoraFirma: FIRMA,
    },
    34: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "34", eNCF: "E340000000001", IndicadorNotaCredito: "0", TipoPago: "1" },
            Emisor: emisor,
            Comprador: { RNCComprador: "101672919", RazonSocialComprador: "Cliente Empresa SRL" },
            Totales: { MontoGravadoTotal: "100.00", MontoGravadoI1: "100.00", ITBIS1: "18", TotalITBIS: "18.00", TotalITBIS1: "18.00", MontoTotal: "118.00" },
        },
        DetallesItems: { Item: [item(1)] },
        InformacionReferencia: { NCFModificado: "E310000000001", FechaNCFModificado: "27-11-2026", CodigoModificacion: "1" },
        FechaHoraFirma: FIRMA,
    },
    // Compras a un proveedor informal: retención de ITBIS e ISR.
    41: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "41", eNCF: "E410000000001", FechaVencimientoSecuencia: "31-12-2027", TipoPago: "1" },
            Emisor: emisor,
            Comprador: { RNCComprador: "40229447988", RazonSocialComprador: "Proveedor Informal" },
            Totales: { MontoGravadoTotal: "1000.00", MontoGravadoI1: "1000.00", ITBIS1: "18", TotalITBIS: "180.00", TotalITBIS1: "180.00",
                MontoTotal: "1180.00", TotalITBISRetenido: "180.00", TotalISRRetencion: "100.00" },
        },
        DetallesItems: { Item: [item(1, { price: "1000.00", bs: "2",
            extra: { beforeName: { Retencion: { IndicadorAgenteRetencionoPercepcion: "1", MontoITBISRetenido: "180.00", MontoISRRetenido: "100.00" } } } })] },
        FechaHoraFirma: FIRMA,
    },
    43: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "43", eNCF: "E430000000001", FechaVencimientoSecuencia: "31-12-2027" },
            Emisor: emisor,
            Totales: { MontoExento: "350.00", MontoTotal: "350.00" },
        },
        DetallesItems: { Item: [item(1, { ind: "4", price: "350.00" })] },
        FechaHoraFirma: FIRMA,
    },
    44: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "44", eNCF: "E440000000001", FechaVencimientoSecuencia: "31-12-2027", TipoIngresos: "01", TipoPago: "1" },
            Emisor: emisor,
            Comprador: { RNCComprador: "101672919", RazonSocialComprador: "Zona Franca SA" },
            Totales: { MontoExento: "500.00", MontoTotal: "500.00" },
        },
        DetallesItems: { Item: [item(1, { ind: "4", price: "500.00" })] },
        FechaHoraFirma: FIRMA,
    },
    45: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "45", eNCF: "E450000000001", FechaVencimientoSecuencia: "31-12-2027", TipoIngresos: "01", TipoPago: "2" },
            Emisor: emisor,
            Comprador: { RNCComprador: "401007551", RazonSocialComprador: "Ministerio de Prueba" },
            Totales: { MontoGravadoTotal: "200.00", MontoGravadoI1: "200.00", ITBIS1: "18", TotalITBIS: "36.00", TotalITBIS1: "36.00", MontoTotal: "236.00" },
        },
        DetallesItems: { Item: [item(1, { price: "200.00" })] },
        FechaHoraFirma: FIRMA,
    },
    46: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "46", eNCF: "E460000000001", FechaVencimientoSecuencia: "31-12-2027", TipoIngresos: "01", TipoPago: "1" },
            Emisor: emisor,
            Comprador: { RazonSocialComprador: "Foreign Buyer LLC" },
            Totales: { MontoGravadoTotal: "1000.00", MontoGravadoI3: "1000.00", ITBIS3: "0", TotalITBIS: "0.00", TotalITBIS3: "0.00", MontoTotal: "1000.00" },
        },
        DetallesItems: { Item: [item(1, { ind: "3", price: "1000.00" })] },
        FechaHoraFirma: FIRMA,
    },
    // Pago a un proveedor del exterior: servicio exento con retención de ISR.
    47: {
        Encabezado: {
            Version: "1.0",
            IdDoc: { TipoeCF: "47", eNCF: "E470000000001", FechaVencimientoSecuencia: "31-12-2027", TipoPago: "1" },
            Emisor: emisor,
            Totales: { MontoExento: "1000.00", MontoTotal: "1000.00", TotalISRRetencion: "270.00" },
        },
        DetallesItems: { Item: [item(1, { ind: "4", price: "1000.00", bs: "2",
            extra: { beforeName: { Retencion: { IndicadorAgenteRetencionoPercepcion: "1", MontoISRRetenido: "270.00" } } } })] },
        FechaHoraFirma: FIRMA,
    },
};

test("Los 14 esquemas DGII están registrados con su estructura", () => {
    for (const key of ["31", "32", "33", "34", "41", "43", "44", "45", "46", "47", "RFCE32", "ACECF", "ARECF", "ANECF"]) {
        const schema = getSchema(key);
        assert.ok(schema.root.c.length > 0, key);
        assert.ok(listLeafPaths(key).length > 0, key);
    }
    assert.equal(getSchema("E41").key, "41");
    assert.equal(getSchema("rfce").key, "RFCE32");
    assert.throws(() => getSchema("99"), /ECF_SCHEMA_NOT_SUPPORTED/);
});

for (const [type, data] of Object.entries(FIXTURES)) {
    test(`e-CF ${type}: genera, cumple reglas, valida XSD, firma y da código de seguridad`, async () => {
        const out = await pipeline.buildDgiiDocument({ schemaKey: type, data, sign });
        assert.equal(out.xsd.preflight, true);
        assert.equal(out.xsd.signed, true);
        assert.match(out.securityCode, /^.{6}$/);
        assert.ok(!/>\s+</.test(out.xml), "XML compacto");
        assert.ok(out.signedXml.includes("<Signature"), "firmado");
        // Sin avisos: ni de cuadre ni de formato.
        assert.deepEqual(out.warnings, [], JSON.stringify(out.warnings));
    });
}

test("El orden del XML sigue el XSD aunque los datos vengan en otro orden", () => {
    const data = FIXTURES[41];
    const reversed = {
        FechaHoraFirma: data.FechaHoraFirma,
        DetallesItems: { Item: data.DetallesItems.Item.map((it) => Object.fromEntries(Object.entries(it).reverse())) },
        Encabezado: Object.fromEntries(Object.entries(data.Encabezado).reverse()),
    };
    assert.equal(serializeEcfXml("41", reversed).xml, serializeEcfXml("41", data).xml);
    const xml = serializeEcfXml("41", data).xml;
    assert.ok(xml.indexOf("<Retencion>") < xml.indexOf("<NombreItem>"), "Retencion va antes de NombreItem");
});

test("Errores claros: campo inexistente, obligatorio, repeticiones, formato", () => {
    const bad = JSON.parse(JSON.stringify(FIXTURES[31]));
    bad.Encabezado.IdDoc.NCF = "B0100000001"; // no existe en el formato
    delete bad.Encabezado.Emisor.RazonSocialEmisor; // obligatorio
    bad.Encabezado.IdDoc.TipoPago = "9"; // fuera de la lista
    bad.Encabezado.Emisor.DireccionEmisor = "x".repeat(200); // largo máximo
    bad.Encabezado.IdDoc.TablaFormasPago.FormaDePago = Array.from({ length: 8 }, () => ({ FormaPago: "1", MontoPago: "1.00" }));
    const { errors } = serializeEcfXml("31", bad);
    const codes = errors.map((e) => e.code);
    for (const code of ["UNKNOWN_FIELD", "REQUIRED", "VALUE_NOT_ALLOWED", "MAX_LENGTH", "TOO_MANY"]) {
        assert.ok(codes.includes(code), `${code} en ${JSON.stringify(errors)}`);
    }
    assert.ok(errors.find((e) => e.code === "REQUIRED").path.endsWith("Emisor/RazonSocialEmisor"));
    assert.ok(errors.every((e) => typeof e.message === "string" && e.message.length > 5));
});

test("Grupos vacíos se omiten y grupos obligatorios sin datos quedan vacíos", () => {
    const data = JSON.parse(JSON.stringify(FIXTURES[32]));
    data.Encabezado.InformacionesAdicionales = { FechaEmbarque: "", NumeroEmbarque: null };
    data.Encabezado.Transporte = {};
    const { xml, errors } = serializeEcfXml("32", data);
    assert.deepEqual(errors, []);
    assert.ok(!xml.includes("InformacionesAdicionales"));
    assert.ok(!xml.includes("Transporte"));
    assert.ok(xml.includes("<Comprador></Comprador>"));
});

test("Reglas por tipo de la DGII", async () => {
    const bad43 = JSON.parse(JSON.stringify(FIXTURES[43]));
    bad43.DetallesItems.Item[0].IndicadorFacturacion = "1";
    assert.ok(checkEcfBusinessRules("43", bad43).errors.some((e) => e.code === "INDICATOR_NOT_ALLOWED"));

    const bad46 = JSON.parse(JSON.stringify(FIXTURES[46]));
    bad46.DetallesItems.Item[0].IndicadorFacturacion = "1";
    assert.ok(checkEcfBusinessRules("46", bad46).errors.some((e) => e.code === "INDICATOR_NOT_ALLOWED"));

    const bad47 = JSON.parse(JSON.stringify(FIXTURES[47]));
    bad47.DetallesItems.Item[0].IndicadorBienoServicio = "1";
    assert.ok(checkEcfBusinessRules("47", bad47).errors.some((e) => e.code === "SERVICE_REQUIRED"));

    const wrongType = JSON.parse(JSON.stringify(FIXTURES[31]));
    wrongType.Encabezado.IdDoc.eNCF = "E320000000001";
    await assert.rejects(pipeline.buildDgiiDocument({ schemaKey: "31", data: wrongType }), (err) => {
        assert.equal(err.code, "ECF_BUSINESS_RULES_FAILED");
        assert.ok(err.details.errors.some((e) => e.code === "ENCF_FORMAT"));
        return true;
    });
});

test("Avisos de cuadre: línea, gravado, ITBIS, total y formas de pago", () => {
    const data = JSON.parse(JSON.stringify(FIXTURES[31]));
    data.DetallesItems.Item[0].MontoItem = "250.00"; // 100 x 2 = 200
    data.Encabezado.Totales.MontoTotal = "300.00";
    const { warnings, errors } = checkEcfBusinessRules("31", data);
    assert.deepEqual(errors, []);
    const paths = warnings.map((w) => w.path);
    assert.ok(paths.some((p) => p.endsWith("Item[1]/MontoItem")));
    assert.ok(paths.some((p) => p.endsWith("Totales/MontoGravadoI1")));
    assert.ok(paths.some((p) => p.endsWith("Totales/MontoTotal")));
    assert.ok(paths.some((p) => p.endsWith("TablaFormasPago")));
});

test("Precios con ITBIS incluido (IndicadorMontoGravado = 1)", () => {
    const data = JSON.parse(JSON.stringify(FIXTURES[45]));
    data.Encabezado.IdDoc.IndicadorMontoGravado = "1";
    data.DetallesItems.Item[0].PrecioUnitarioItem = "236.00";
    data.DetallesItems.Item[0].MontoItem = "236.00";
    assert.deepEqual(checkEcfBusinessRules("45", data).warnings, []);
});

test("ACECF, ARECF y ANECF: generan, validan XSD y firman", async () => {
    const acecf = await pipeline.buildDgiiDocument({ schemaKey: "ACECF", sign, data: pipeline.acecfData({
        rncEmisor: "131234567", eNCF: "E310000000001", fechaEmision: "27-11-2026", montoTotal: "286.00",
        rncComprador: "101672919", aprobado: true, fechaHora: FIRMA }) });
    assert.equal(acecf.xsd.signed, true);
    assert.ok(!acecf.xml.includes("DetalleMotivoRechazo"));

    const rechazo = await pipeline.buildDgiiDocument({ schemaKey: "ACECF", sign, data: pipeline.acecfData({
        rncEmisor: "131234567", eNCF: "E310000000001", fechaEmision: "27-11-2026", montoTotal: "286.00",
        rncComprador: "101672919", aprobado: false, motivoRechazo: "Monto no coincide con la orden", fechaHora: FIRMA }) });
    assert.ok(rechazo.xml.includes("<Estado>2</Estado><DetalleMotivoRechazo>Monto no coincide"));

    const arecf = await pipeline.buildDgiiDocument({ schemaKey: "ARECF", sign, data: pipeline.arecfData({
        rncEmisor: "131234567", rncComprador: "101672919", eNCF: "E310000000001", fechaHora: FIRMA }) });
    assert.equal(arecf.xsd.signed, true);

    const anecf = await pipeline.buildDgiiDocument({ schemaKey: "ANECF", sign, data: pipeline.anecfData({
        rncEmisor: "131234567", fechaHora: FIRMA, rangos: [
            { tipo: "31", desde: "E310000000010", hasta: "E310000000020" },
            { tipo: "32", desde: "E320000000100", hasta: "E320000000100" },
            { tipo: "31", desde: "E310000000050", hasta: "E310000000051" }] }) });
    assert.equal(anecf.xsd.signed, true);
    assert.ok(anecf.xml.includes("<CantidadeNCFAnulados>14</CantidadeNCFAnulados>"), "11 + 2 + 1");

    assert.equal(pipeline.dgiiFileName("ACECF", { rncEmisor: "131234567", rncComprador: "101-67291-9", eNCF: "E310000000001" }),
        "101672919E310000000001.xml");
    assert.equal(pipeline.dgiiFileName("31", { rncEmisor: "131234567", eNCF: "E310000000001" }), "131234567E310000000001.xml");
});

// Paridad: el generador genérico reproduce exactamente el XML del POS.
function xmlToData(xml) {
    const { DOMParser } = require("@xmldom/xmldom");
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const toValue = (el) => {
        const kids = Array.from(el.childNodes).filter((n) => n.nodeType === 1);
        if (!kids.length) return el.textContent;
        const obj = {};
        for (const kid of kids) {
            const value = toValue(kid);
            if (obj[kid.nodeName] === undefined) obj[kid.nodeName] = value;
            else obj[kid.nodeName] = [].concat(obj[kid.nodeName], value);
        }
        return obj;
    };
    return toValue(doc.documentElement);
}

test("Paridad con el generador actual del POS (E31, E32 con propina, E34)", () => {
    const taxItem = (name, p) => ({ name, quantity: 1, unitPrice: p, price: p, taxAmount: p * 0.18,
        taxSnapshot: { ratePercent: 18, code: "ITBIS18", taxableBase: p, amount: p * 0.18, includedInPrice: false } });
    const order = { _id: "x", invoicedAt: new Date("2026-11-27T15:00:00Z"), paymentMethod: "Efectivo",
        items: [taxItem("Plato", 100), taxItem("Jugo & limón", 50)],
        bills: { subtotal: 150, discount: 0, tax: 27, tipAmount: 0, deliveryFee: 0, serviceChargeTotal: 15,
            serviceChargeBreakdown: [{ code: "LEGAL_TIP", ratePercent: 10, amount: 15 }], totalWithTax: 192 },
        customerDetails: { rnc: "101672919", name: "Cliente SRL" } };
    const profile = { documentTypes: { e31: { validUntil: "2027-12-31" } },
        issuer: { rnc: "131234567", legalName: "Prueba SRL", taxAddress: "Calle 1", commercialName: "Prueba" } };
    const cases = [
        ["31", generateEcfXml({ profile, order, documentType: "31", sequenceNumber: 1, eNCF: "E310000000001" })],
        ["32", generateEcfXml({ profile, order: { ...order, customerDetails: {} }, documentType: "32", sequenceNumber: 1, eNCF: "E320000000001" })],
        ["34", generateEcfXml({ profile, order, documentType: "34", sequenceNumber: 1, eNCF: "E340000000001",
            reference: { modifiedENCF: "E310000000001", modifiedDate: "27-11-2026", modificationCode: "1", reason: "Devolución" } })],
    ];
    for (const [type, posXml] of cases) {
        const data = xmlToData(posXml);
        const out = serializeEcfXml(type, data);
        assert.deepEqual(out.errors, [], `${type}: ${JSON.stringify(out.errors)}`);
        assert.equal(out.xml, posXml, `e-CF ${type} distinto`);
    }
});
