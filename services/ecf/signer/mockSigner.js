const crypto = require("crypto");
const { compactXml } = require("../helpers/compactXml");

async function mockSignXml(xml) {
    xml = compactXml(xml);
    const hash = crypto.createHash("sha256").update(xml).digest("hex");

    return {
        signedXml: xml,
        hash,
        certificateInfo: {
            mock: true,
        },
    };
}

module.exports = {
    mockSignXml,
};