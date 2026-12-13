const Joi = require('joi');
const { METAL_TYPES, PRODUCT_STATUS } = require('../utils/constants');

const createProduct = {
    body: Joi.object({
        name: Joi.string().required().trim().min(3).max(100),
        description: Joi.string().required().min(10).max(2000),
        category: Joi.string().required(),
        
        // NEW STRUCTURED FIELDS
        metalDetails: Joi.object({
            metalType: Joi.string().valid(...Object.values(METAL_TYPES)).required(),
            metalColor: Joi.string().allow('', null),
            purity: Joi.string().allow('', null),
            grossWeight: Joi.number().required().min(0),
            netWeight: Joi.number().required().min(0),
        }).required(),

        stoneDetails: Joi.array().items(Joi.object({
            id: Joi.any().optional(),
            stoneType: Joi.string().allow('', null),
            synthetic: Joi.boolean().default(false),
            shape: Joi.string().allow('', null),
            netWeight: Joi.number().min(0).allow(null).optional(),
            color: Joi.string().allow('', null),
            clarity: Joi.string().allow('', null),
            carat: Joi.string().allow('', null),
            cut: Joi.string().allow('', null),
            certification: Joi.string().allow('', null),
            rate: Joi.any().optional(),
        })).default([]),

        basicDetails: Joi.object({
            gender: Joi.string().allow('', null),
            brand: Joi.string().allow('', null),
            occasion: Joi.string().allow('', null),
            isManualPrice: Joi.boolean().optional(),
        }).unknown(true).optional(),

        categoryAttributes: Joi.object().pattern(Joi.string(), Joi.any()).optional().allow(null),

        // PRICING & STOCK
        price: Joi.number().required().min(0),
        discount: Joi.number().min(0).max(100).default(0),
        stock: Joi.number().integer().min(0).default(0),
        status: Joi.string().valid(...Object.values(PRODUCT_STATUS), 'in_repair').default(PRODUCT_STATUS.ACTIVE),
        featured: Joi.boolean().default(false),
        trending: Joi.boolean().default(false),
        forHer: Joi.boolean().default(false),
        sakkjewelworld: Joi.boolean().default(false),
        makeForOrder: Joi.boolean().default(false),
        isManualPrice: Joi.boolean().optional(),
        isPriceManual: Joi.boolean().optional(),
        sku: Joi.string().allow('', null),
        specifications: Joi.object().pattern(Joi.string(), Joi.any()).optional().allow(null),

        // POS/Jewellery Specific (Maintained for legacy/internal logic if needed, but made optional)
        makingCharges: Joi.number().min(0).default(0),
        makingPercentage: Joi.number().min(0).max(100).allow(null, '').optional().default(0),
        makingChargeType: Joi.string().valid('fixed', 'per_gram').default('per_gram'),
        stoneCharges: Joi.number().min(0).default(0),
        wastage: Joi.number().min(0).default(0),
        shop_id: Joi.string().allow('', null),
        huid: Joi.string().allow('', null).optional(),
        tagId: Joi.string().allow('', null).optional(),
        hsnCode: Joi.string().allow('', null).optional().default('7113'),
        gstRate: Joi.number().min(0).optional().default(3),
        purchasePrice: Joi.number().min(0).optional().default(0),

        // Legacy root fields (Making optional to avoid errors during transition)
        metalType: Joi.string().valid(...Object.values(METAL_TYPES)).optional(),
        weight: Joi.number().min(0).optional(),
        grossWeight: Joi.number().min(0).optional(),
        netWeight: Joi.number().min(0).optional(),
        purity: Joi.string().allow('', null).optional()
    })
};

const updateProduct = {
    body: Joi.object({
        name: Joi.string().trim().min(3).max(100),
        description: Joi.string().min(10).max(2000),
        category: Joi.string(),
        
        metalDetails: Joi.object({
            metalType: Joi.string().valid(...Object.values(METAL_TYPES)),
            metalColor: Joi.string().allow('', null),
            purity: Joi.string().allow('', null),
            grossWeight: Joi.number().min(0),
            netWeight: Joi.number().min(0),
        }),

        stoneDetails: Joi.array().items(Joi.object({
            id: Joi.any().optional(),
            stoneType: Joi.string().allow('', null),
            synthetic: Joi.boolean().default(false),
            shape: Joi.string().allow('', null),
            netWeight: Joi.number().min(0).allow(null).optional(),
            color: Joi.string().allow('', null),
            clarity: Joi.string().allow('', null),
            carat: Joi.string().allow('', null),
            cut: Joi.string().allow('', null),
            certification: Joi.string().allow('', null),
            rate: Joi.any().optional(),
        })),

        basicDetails: Joi.object({
            gender: Joi.string().allow('', null),
            brand: Joi.string().allow('', null),
            occasion: Joi.string().allow('', null),
            isManualPrice: Joi.boolean().optional(),
        }).unknown(true).optional(),

        categoryAttributes: Joi.object().pattern(Joi.string(), Joi.any()).optional().allow(null),

        price: Joi.number().min(0),
        discount: Joi.number().min(0).max(100),
        stock: Joi.number().integer().min(0),
        status: Joi.string().valid(...Object.values(PRODUCT_STATUS), 'in_repair'),
        internalState: Joi.string().valid('AVAILABLE', 'IN_REPAIR', 'IN_TRANSIT').optional(),
        featured: Joi.boolean(),
        trending: Joi.boolean(),
        forHer: Joi.boolean(),
        sakkjewelworld: Joi.boolean(),
        makeForOrder: Joi.boolean(),
        isManualPrice: Joi.boolean().optional(),
        isPriceManual: Joi.boolean().optional(),
        specifications: Joi.object().pattern(Joi.string(), Joi.any()).optional().allow(null),

        makingCharges: Joi.number().min(0),
        makingPercentage: Joi.number().min(0).max(100).allow(null, '').optional(),
        makingChargeType: Joi.string().valid('fixed', 'per_gram'),
        stoneCharges: Joi.number().min(0),
        wastage: Joi.number().min(0),
        shop_id: Joi.string().allow('', null),
        huid: Joi.string().allow('', null).optional(),
        tagId: Joi.string().allow('', null).optional(),
        hsnCode: Joi.string().allow('', null).optional(),
        gstRate: Joi.number().min(0).optional(),
        purchasePrice: Joi.number().min(0).optional(),
        imagesToDelete: Joi.string().allow('', null).optional(),

        // Legacy root fields (Optional)
        metalType: Joi.string().valid(...Object.values(METAL_TYPES)).optional(),
        weight: Joi.number().min(0).optional(),
        grossWeight: Joi.number().min(0).optional(),
        netWeight: Joi.number().min(0).optional(),
        purity: Joi.string().allow('', null).optional()
    }).min(1)
};

const getProducts = {
    query: Joi.object({
        page: Joi.number().integer().min(1),
        limit: Joi.number().integer().min(1).max(100),
        sort: Joi.string(),
        category: Joi.string().allow('', null),
        metalType: Joi.string().allow('', null),
        stockStatus: Joi.string().allow('', null),
        status: Joi.string().allow('', null),
        search: Joi.string().allow('', null),
        sku: Joi.string().allow('', null),
        minPrice: Joi.number().min(0),
        maxPrice: Joi.number().min(0),
        featured: Joi.boolean(),
        trending: Joi.boolean(),
        sakkjewelworld: Joi.string().allow('', null),
        makeForOrder: Joi.alternatives().try(Joi.boolean(), Joi.string())
    }).unknown(true)
};

module.exports = {
    createProduct,
    updateProduct,
    getProducts
};
