const { getShippingRates } = require('../utils/shiprocket');
const Cart = require('../models/Cart');
const Settings = require('../models/Settings');

exports.calculateShipping = async (req, res, next) => {
    try {
        const { pincode, paymentMethod } = req.body;
        if (!pincode) return res.status(400).json({ success: false, message: 'Pincode is required' });

        const cart = await Cart.findOne({ user: req.user.id }).populate('items.product');
        if (!cart || cart.items.length === 0) {
            return res.status(400).json({ success: false, message: 'Cart is empty' });
        }

        // Get live shipping settings
        let settings = await Settings.findOne();
        if (!settings) {
            settings = await Settings.create({});
        }

        // Calculate total weight (sum of weights of all items)
        let totalWeight = 0;
        cart.items.forEach(item => {
            const weight = item.product.weight || 0.5; // Default 0.5kg
            totalWeight += weight * item.quantity;
        });

        const isCod = paymentMethod === 'COD';
        
        // Fetch rates from Shiprocket
        const couriers = await getShippingRates(pincode, totalWeight, isCod);

        if (!couriers || couriers.length === 0) {
            // Fallback to basic logic if Shiprocket fails or no service
            const itemsPrice = cart.totalAmount;
            const fallbackShipping = itemsPrice > settings.freeShippingThreshold ? 0 : settings.flatShippingRate;
            return res.json({
                success: true,
                shippingPrice: fallbackShipping,
                message: 'No Shiprocket couriers available, using fallback rates.'
            });
        }

        // Pick the cheapest courier
        const cheapestCourier = couriers.reduce((prev, curr) => (prev.rate < curr.rate ? prev : curr));

        res.json({
            success: true,
            shippingPrice: cheapestCourier.rate,
            courier: cheapestCourier.courier_company_name,
            etd: cheapestCourier.etd,
            available_couriers: couriers.length
        });

    } catch (error) {
        next(error);
    }
};
