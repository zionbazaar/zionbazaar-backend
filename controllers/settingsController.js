const Settings = require('../models/Settings');

// @desc    Get shipping settings
// @route   GET /api/settings/shipping
// @access  Public
exports.getShippingSettings = async (req, res, next) => {
    try {
        let settings = await Settings.findOne();
        
        // If no settings exist, create default ones
        if (!settings) {
            settings = await Settings.create({});
        }
        
        res.status(200).json({
            success: true,
            data: settings
        });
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
        
        res.status(200).json({
            success: true,
            data: settings
        });
    } catch (error) {
        next(error);
    }
};
