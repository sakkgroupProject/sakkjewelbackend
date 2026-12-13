const prisma = require('../../config/prisma');
const { cacheHelper } = require('../../config');
const { CACHE_KEYS } = require('../../utils/constants');
const { forEachChunk } = require('../../utils/pagination');

const roundTo2 = (num) => Number((Math.round((num + Number.EPSILON) * 100) / 100).toFixed(2));
const roundTo3 = (num) => Number((Math.round((num + Number.EPSILON) * 1000) / 1000).toFixed(3));

/**
 * Calculate dynamic pricing for a product
 * Takes in product data (including nested relations data) and computes the final price
 */
const calculateProductPrice = async (productData, metalDetails, stoneDetails, tenantId = null) => {
    const resolvedTenantId = tenantId || productData?.tenantId || null;
    let price = productData.price ? Number(productData.price) : 0;
    let finalPrice = productData.finalPrice ? Number(productData.finalPrice) : price;

    const grossWeight = metalDetails?.grossWeight ? Number(metalDetails.grossWeight) : 0;
    let totalStoneWeight = 0;
    let dynamicStoneValue = 0;

    // 1. Calculate Stone Weight and Value Dynamically
    if (stoneDetails && stoneDetails.length > 0) {
        for (let stone of stoneDetails) {
            let caratVal = stone.carat ? parseFloat(stone.carat) : 0;
            if (caratVal > 0) {
                stone.netWeight = roundTo3(caratVal * 0.200);
            }

            const stoneWeightGrams = (stone.netWeight !== undefined && stone.netWeight !== null && String(stone.netWeight).trim() !== '') 
                ? Number(stone.netWeight) 
                : 0;
            stone.netWeight = stoneWeightGrams;
            totalStoneWeight += stoneWeightGrams;

            let rate = (stone.rate !== undefined && stone.rate !== null && String(stone.rate).trim() !== '') 
                ? Number(stone.rate) 
                : 0;
            stone.rate = rate;

            if ((stone.stoneType || '').trim().toLowerCase() === 'diamond') {
                const query = {
                    ...(resolvedTenantId ? { tenantId: resolvedTenantId } : {}),
                    cut: stone.cut || 'All',
                    color: stone.color || 'All',
                    clarity: stone.clarity || 'All'
                };
                let diamondRateDoc = await prisma.diamondRate.findFirst({
                    where: query,
                    orderBy: { effectiveDate: 'desc' }
                });

                if (!diamondRateDoc) {
                    diamondRateDoc = await prisma.diamondRate.findFirst({
                        where: {
                            ...(resolvedTenantId ? { tenantId: resolvedTenantId } : {}),
                            cut: 'All',
                            color: 'All',
                            clarity: 'All'
                        },
                        orderBy: { effectiveDate: 'desc' }
                    });
                }

                if (diamondRateDoc) {
                    rate = Number(diamondRateDoc.ratePerCarat);
                    stone.rate = rate;
                }
                const calculationCarat = caratVal > 0 ? caratVal : (stoneWeightGrams / 0.200);
                dynamicStoneValue += calculationCarat * rate;
            } else {
                if (caratVal > 0) {
                    dynamicStoneValue += caratVal * rate;
                } else {
                    dynamicStoneValue += stoneWeightGrams * rate;
                }
            }
        }
    }

    const manualStoneCharges = productData.stoneCharges ? Number(productData.stoneCharges) : 0;
    // Manual stone charges override dynamic rates when provided
    const stoneValue = roundTo2(manualStoneCharges > 0 ? manualStoneCharges : dynamicStoneValue);

    // 2. Net Gold Weight
    const netWeight = roundTo3(Math.max(0, grossWeight - totalStoneWeight));
    if (metalDetails) {
        metalDetails.netWeight = netWeight;
    }

    let metalValue = 0;
    let latestRate = null;

    // 3. Fetch latest metal rate
    if (metalDetails && metalDetails.metalType && metalDetails.purity) {
        latestRate = await prisma.goldRate.findFirst({
            where: {
                ...(resolvedTenantId ? { tenantId: resolvedTenantId } : {}),
                metal: metalDetails.metalType.toLowerCase(),
                purity: {
                    equals: metalDetails.purity,
                    mode: 'insensitive'
                }
            },
            orderBy: [
                { effectiveDate: 'desc' },
                { createdAt: 'desc' }
            ]
        });

        if (latestRate) {
            const ratePerGram = Number(latestRate.ratePerGram);
            const wastagePercent = productData.wastage ? Number(productData.wastage) : 0;
            const wastageWeight = netWeight * (wastagePercent / 100);
            const finalGoldWeight = netWeight + wastageWeight;
            metalValue = roundTo2(finalGoldWeight * ratePerGram);
        }
    }

    // 5. Calculate Making Charges & Apply Discount
    let makingValue = 0;
    let makingCharges = productData.makingCharges ? Number(productData.makingCharges) : 0;
    const makingPercentage = productData.makingPercentage ? Number(productData.makingPercentage) : 0;

    // Dynamically recalculate making charges whenever makingPercentage is set
    if (makingPercentage > 0) {
        if (latestRate) {
            const ratePerGram = Number(latestRate.ratePerGram);
            if (productData.makingChargeType === 'per_gram') {
                makingCharges = roundTo2((makingPercentage / 100) * ratePerGram);
                makingValue = roundTo2(makingCharges * netWeight);
            } else {
                makingValue = roundTo2(metalValue * (makingPercentage / 100));
                makingCharges = makingValue;
            }
        } else if (metalValue > 0) {
            if (productData.makingChargeType === 'per_gram' && netWeight > 0) {
                const effectiveRate = metalValue / netWeight;
                makingCharges = roundTo2((makingPercentage / 100) * effectiveRate);
                makingValue = roundTo2(makingCharges * netWeight);
            } else {
                makingValue = roundTo2(metalValue * (makingPercentage / 100));
                makingCharges = makingValue;
            }
        } else if (productData.makingChargeType === 'per_gram') {
            makingValue = roundTo2(makingCharges * netWeight);
        } else {
            makingValue = roundTo2(makingCharges);
        }
    } else if (productData.makingChargeType === 'per_gram') {
        makingValue = roundTo2(makingCharges * netWeight);
    } else {
        makingValue = roundTo2(makingCharges);
    }

    const discount = productData.discount ? Number(productData.discount) : 0;
    let discountedMakingValue = makingValue - (makingValue * (discount / 100));
    discountedMakingValue = roundTo2(discountedMakingValue);

    // 6. Subtotal
    const subtotal = roundTo2(metalValue + discountedMakingValue + stoneValue);

    // 7. GST (Dynamic per-product GST rate defaulting to 3% for jewellery)
    const gstRatePct = (productData.gstRate !== undefined && productData.gstRate !== null && productData.gstRate !== '')
        ? Number(productData.gstRate)
        : 3;
    const gst = roundTo2(subtotal * (gstRatePct / 100));

    // 8. Totals
    const totalCalculatedPrice = roundTo2(subtotal + gst);

    const isManual = Boolean(
        productData.isManualPrice || 
        productData.isPriceManual || 
        productData.basicDetails?.isManualPrice
    );

    if (isManual && Number(productData.price) > 0) {
        price = Number(productData.price);
        finalPrice = Number(productData.price);
    } else if (subtotal > 0) {
        price = Math.round(totalCalculatedPrice);
        finalPrice = Math.round(totalCalculatedPrice);
    }

    return {
        price,
        finalPrice,
        metalDetails,
        stoneDetails,
        makingCharges,
        makingValue
    };
};

/**
 * Process product price updates in bounded parallel chunks so large catalogues
 * (1,000+ tenant SKUs) recalculate without sequential HTTP stalls.
 */
const processInBatches = async (items, batchSize, worker) => {
    for (let i = 0; i < items.length; i += batchSize) {
        const chunk = items.slice(i, i + batchSize);
        await Promise.allSettled(chunk.map((item) => worker(item)));
    }
};

/**
 * Called by gold-rate service when rates are updated
 */
const recalculatePricesForMetal = async (metal, purity, tenantId = null) => {
    const totalCount = await forEachChunk(
        prisma.product,
        {
            batchSize: 200,
            maxBatches: 250,
            orderBy: { id: 'asc' },
            where: {
                ...(tenantId ? { tenantId } : {}),
                deletedAt: null,
                metalDetails: {
                    metalType: { equals: metal, mode: 'insensitive' },
                    purity: { equals: purity, mode: 'insensitive' }
                }
            },
            include: { metalDetails: true, stoneDetails: true }
        },
        async (products) => {
            await processInBatches(products, 20, async (product) => {
                const { price, finalPrice, metalDetails, makingCharges } = await calculateProductPrice(
                    product,
                    product.metalDetails,
                    product.stoneDetails,
                    product.tenantId
                );
                const updateData = {
                    price,
                    finalPrice
                };

                if (makingCharges !== undefined && product.makingPercentage && Number(product.makingPercentage) > 0) {
                    updateData.makingCharges = makingCharges;
                }

                if (metalDetails) {
                    updateData.metalDetails = {
                        update: {
                            netWeight: metalDetails.netWeight
                        }
                    };
                }

                await prisma.product.update({
                    where: { id: product.id },
                    data: updateData
                });
            });
        }
    );

    if (cacheHelper && CACHE_KEYS && CACHE_KEYS.PRODUCT_DETAIL) {
        await cacheHelper.delPattern(`${CACHE_KEYS.PRODUCT_DETAIL}*`).catch(() => {});
    }

    console.log(`Recalculated prices and making charges for ${totalCount} products with ${metal} ${purity}`);
};

/**
 * Called by diamond-rate service when rates are updated
 */
const recalculatePricesForDiamond = async (diamondRate, tenantId = null) => {
    const resolvedTenantId = tenantId || diamondRate?.tenantId || null;
    const totalCount = await forEachChunk(
        prisma.product,
        {
            batchSize: 200,
            maxBatches: 250,
            orderBy: { id: 'asc' },
            where: {
                ...(resolvedTenantId ? { tenantId: resolvedTenantId } : {}),
                deletedAt: null,
                stoneDetails: {
                    some: {
                        stoneType: { in: ['Diamond', 'diamond', 'DIAMOND'] }
                    }
                }
            },
            include: { metalDetails: true, stoneDetails: true }
        },
        async (products) => {
            await processInBatches(products, 20, async (product) => {
                const { price, finalPrice, metalDetails, stoneDetails, makingCharges } = await calculateProductPrice(
                    product,
                    product.metalDetails,
                    product.stoneDetails,
                    product.tenantId
                );
                const updateData = {
                    price,
                    finalPrice
                };

                if (makingCharges !== undefined && product.makingPercentage && Number(product.makingPercentage) > 0) {
                    updateData.makingCharges = makingCharges;
                }

                if (metalDetails) {
                    updateData.metalDetails = {
                        update: {
                            netWeight: metalDetails.netWeight
                        }
                    };
                }

                if (stoneDetails && stoneDetails.length > 0) {
                    updateData.stoneDetails = {
                        update: stoneDetails.map(stone => ({
                            where: { id: stone.id },
                            data: {
                                netWeight: stone.netWeight,
                                rate: stone.rate
                            }
                        }))
                    };
                }

                await prisma.product.update({
                    where: { id: product.id },
                    data: updateData
                });
            });
        }
    );

    if (cacheHelper && CACHE_KEYS && CACHE_KEYS.PRODUCT_DETAIL) {
        await cacheHelper.delPattern(`${CACHE_KEYS.PRODUCT_DETAIL}*`).catch(() => {});
    }

    console.log(`Recalculated prices and making charges for ${totalCount} diamond products`);
};

module.exports = {
    calculateProductPrice,
    recalculatePricesForMetal,
    recalculatePricesForDiamond
};
