const Settings = require('../models/Settings');
const SiteConfig = require('../models/SiteConfig');
const { ensureSiteConfigSeeded } = require('../utils/cmsSeeder');
const { invalidateVisibilityCache } = require('../utils/productCompliance');
const { logAdminAction } = require('../utils/auditLogger');
const responseCache = require('../utils/responseCache');

const PUBLIC_CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=120';

// @desc    Get shipping settings
// @route   GET /api/settings/shipping
// @access  Public
exports.getShippingSettings = async (req, res, next) => {
    try {
        res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
        const cacheKey = `${responseCache.CACHE_PREFIXES.SHIPPING}settings`;
        const cached = responseCache.get(cacheKey);
        if (cached) {
            return res.status(200).json(cached);
        }

        let settings = await Settings.findOne().lean();
        
        // If no settings exist, create default ones
        if (!settings) {
            const created = await Settings.create({});
            settings = typeof created.toObject === 'function' ? created.toObject() : created;
        }
        
        const responseBody = {
            success: true,
            data: settings
        };
        responseCache.set(cacheKey, responseBody, responseCache.CACHE_TTLS_MS.SHIPPING);

        res.status(200).json(responseBody);
    } catch (error) {
        next(error);
    }
};

// @desc    Update shipping settings
// @route   PUT /api/settings/shipping
// @access  Private/Admin
exports.updateShippingSettings = async (req, res, next) => {
    try {
        const { freeShippingThreshold, flatShippingRate } = req.body;
        
        let settings = await Settings.findOne();
        
        if (!settings) {
            settings = await Settings.create({
                freeShippingThreshold,
                flatShippingRate
            });
        } else {
            settings.freeShippingThreshold = freeShippingThreshold !== undefined ? freeShippingThreshold : settings.freeShippingThreshold;
            settings.flatShippingRate = flatShippingRate !== undefined ? flatShippingRate : settings.flatShippingRate;
            await settings.save();
        }

        // Sync freeShippingThreshold cleanly into SiteConfig.checkoutRules without breaking contract
        if (freeShippingThreshold !== undefined && Number.isFinite(Number(freeShippingThreshold))) {
            try {
                await ensureSiteConfigSeeded();
                await SiteConfig.findOneAndUpdate(
                    { key: 'default' },
                    {
                        $set: {
                            'checkoutRules.freeShippingThreshold': Math.max(0, Number(settings.freeShippingThreshold || 0))
                        },
                        $inc: { configVersion: 1 }
                    }
                );
                invalidateVisibilityCache();
            } catch (syncErr) {
                console.warn('[Settings] Failed syncing freeShippingThreshold to SiteConfig:', syncErr.message);
            }
        }

        await logAdminAction(req, {
            action: 'update',
            module: 'shipping_settings',
            targetKey: 'shipping',
            summary: `Updated shipping settings (freeShippingThreshold=${settings.freeShippingThreshold}, flatShippingRate=${settings.flatShippingRate})`
        });

        responseCache.invalidateShippingCaches({ includeStorefront: true });

        res.status(200).json({
            success: true,
            data: settings
        });
    } catch (error) {
        next(error);
    }
};
