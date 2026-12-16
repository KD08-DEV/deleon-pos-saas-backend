function round2(value) {
    return (
        Math.round(
            (Number(value) || 0) *
            100
        ) / 100
    );
}

function getServiceChargeConfig(
    tenant = {}
) {
    const config =
        tenant
            ?.features
            ?.serviceCharges ||
        {};

    const charges =
        Array.isArray(
            config?.charges
        )
            ? config.charges
            : [];

    return {
        enabled:
            config?.enabled ===
            true,

        charges:
            charges
                .map((charge) => ({
                    id:
                        String(
                            charge?.id ||
                            ""
                        ).trim(),

                    name:
                        String(
                            charge?.name ||
                            "Cargo"
                        ).trim(),

                    code:
                        String(
                            charge?.code ||
                            "SERVICE"
                        )
                            .trim()
                            .toUpperCase(),

                    ratePercent:
                        Number(
                            charge
                                ?.ratePercent ||
                            0
                        ),

                    active:
                        charge?.active !==
                        false,

                    calculationBase:
                        charge
                            ?.calculationBase ===
                        "AFTER_TAX"
                            ? "AFTER_TAX"
                            : "NET",

                    appliesToDeliveryOrders:
                        charge
                            ?.appliesToDeliveryOrders !==
                        false,

                    appliesToDeliveryFee:
                        charge
                            ?.appliesToDeliveryFee ===
                        true,

                    addToTotal:
                        charge
                            ?.addToTotal !==
                        false,
                }))
                .filter(
                    (charge) =>
                        charge.id
                ),
    };
}

function itemAllowsCharge(item, chargeId) {
    if (item?.serviceChargeMode !== "CUSTOM") return true;
    const ids = Array.isArray(item?.serviceChargeIds) ? item.serviceChargeIds.map(String) : [];
    return ids.includes(String(chargeId));
}

function itemNetBase(item) {
    const taxable = item?.taxSnapshot?.taxableBase;
    if (taxable !== undefined && taxable !== null && Number.isFinite(Number(taxable))) return Number(taxable);
    return Number(item?.price || 0) - Number(item?.discountAmount || 0);
}

function eligibleItemsBase(items = [], charge) {
    return round2(
        (Array.isArray(items) ? items : [])
            .filter((item) => itemAllowsCharge(item, charge.id))
            .reduce((sum, item) => sum + (
                charge.calculationBase === "AFTER_TAX"
                    ? Number(item?.lineTotalWithTax || 0)
                    : itemNetBase(item)
            ), 0)
    );
}

function calculateServiceCharges({
                                     tenant,
                                     taxResult,
                                     orderSource = "DINE_IN",
                                     legalTipEnabled = true,
                                 }) {
    const config =
        getServiceChargeConfig(
            tenant
        );

    if (
        !config.enabled ||
        !taxResult
    ) {
        return {
            total: 0,
            addedTotal: 0,
            breakdown: [],
        };
    }

    const breakdown = [];
    // Si algún producto define sus propios cargos, la base de cada cargo
    // se arma solo con los productos donde ese cargo aplica.
    const hasItemRestrictions =
        Array.isArray(taxResult.items) &&
        taxResult.items.some((item) => item?.serviceChargeMode === "CUSTOM");
    const normalizedOrderSource =
        String(
            orderSource ||
            "DINE_IN"
        )
            .trim()
            .toUpperCase();

    const DELIVERY_CHANNELS = [
        "DELIVERY",
        "PEDIDOSYA",
        "UBEREATS",
    ];

    const isDeliveryOrder =
        DELIVERY_CHANNELS.includes(
            normalizedOrderSource
        );

    for (
        const charge of
        config.charges
        ) {
        if (charge.code === "LEGAL_TIP" && legalTipEnabled === false) continue;
        // Comercios (minimarket, tienda, colmado) no cobran propina legal.
        if (charge.code === "LEGAL_TIP" && tenant?.businessType === "retail") continue;
        if (
            charge.active !==
            true
        ) {
            continue;
        }
        if (
            isDeliveryOrder &&
            charge
                .appliesToDeliveryOrders ===
            false
        ) {
            continue;
        }

        let baseAmount =
            hasItemRestrictions
                // Cargos por producto: base solo con los productos donde aplica el cargo
                // (misma base neta sin ITBIS que el cálculo general).
                ? eligibleItemsBase(taxResult.items, charge)
                : charge.calculationBase ===
            "AFTER_TAX"
                ? Number(
                    taxResult
                        .itemsTotalWithTax ||
                    0
                )
                // Base "neta": consumo sin impuesto. Con precios que ya incluyen el
                // ITBIS se usa la parte sin ITBIS (la propina legal no se calcula sobre el ITBIS).
                : Number(
                    taxResult
                        .itemsNetAmount ??
                    taxResult
                        .subtotalAfterDiscount ??
                    0
                );

        if (
            charge
                .appliesToDeliveryFee
        ) {
            baseAmount +=
                charge.calculationBase ===
                "AFTER_TAX"
                    ? Number(
                        taxResult
                            .deliveryGrossAmount ||
                        0
                    )
                    : Number(
                        taxResult
                            .deliveryNetAmount ??
                        taxResult
                            .deliveryFee ??
                        0
                    );
        }

        baseAmount =
            round2(
                Math.max(
                    baseAmount,
                    0
                )
            );

        const amount =
            round2(
                baseAmount *
                (
                    Math.max(
                        charge
                            .ratePercent,
                        0
                    ) /
                    100
                )
            );

        breakdown.push({
            chargeId:
            charge.id,

            name:
            charge.name,

            code:
            charge.code,

            ratePercent:
            charge
                .ratePercent,

            calculationBase:
            charge
                .calculationBase,

            baseAmount,

            amount,

            appliesToDeliveryOrders:
            charge
                .appliesToDeliveryOrders,

            appliesToDeliveryFee:
            charge
                .appliesToDeliveryFee,

            addToTotal:
            charge
                .addToTotal,
        });
    }

    const total =
        round2(
            breakdown.reduce(
                (
                    sum,
                    charge
                ) =>
                    sum +
                    Number(
                        charge.amount ||
                        0
                    ),
                0
            )
        );

    const addedTotal =
        round2(
            breakdown.reduce(
                (
                    sum,
                    charge
                ) =>
                    sum +
                    (
                        charge
                            .addToTotal
                            ? Number(
                                charge
                                    .amount ||
                                0
                            )
                            : 0
                    ),
                0
            )
        );

    return {
        total,
        addedTotal,
        breakdown,
    };
}

module.exports = {
    calculateServiceCharges,
    itemAllowsCharge,
    getServiceChargeConfig,
};