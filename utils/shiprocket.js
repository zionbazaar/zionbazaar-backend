// Shiprocket Token cache
let token = null;
let tokenExpiry = null;

const getShiprocketToken = async () => {
    if (token && tokenExpiry && new Date() < tokenExpiry) {
        return token;
    }

    try {
        const response = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email: process.env.SHIPROCKET_EMAIL,
                password: process.env.SHIPROCKET_PASSWORD
            })
        });

        const data = await response.json();
        if (data.token) {
            token = data.token;
            // Token is valid for 10 days, let's refresh it every 9 days
            tokenExpiry = new Date();
            tokenExpiry.setDate(tokenExpiry.getDate() + 9);
            return token;
        } else {
            throw new Error(data.message || 'Shiprocket authentication failed');
        }
    } catch (error) {
        console.error('Shiprocket Auth Error:', error);
        return null;
    }
};

/**
 * Get shipping rates from Shiprocket
 * @param {string} deliveryPostcode - 6-digit delivery pincode
 * @param {number} weight - total weight in kg
 * @param {boolean} isCod - true for COD, false for Prepaid
 * @returns {Promise<Array>} - List of courier companies and their rates
 */
exports.getShippingRates = async (deliveryPostcode, weight, isCod) => {
    const authToken = await getShiprocketToken();
    if (!authToken) return null;

    try {
        const url = `https://apiv2.shiprocket.in/v1/external/courier/serviceability/?pickup_postcode=${process.env.SHIPROCKET_PICKUP_POSTCODE}&delivery_postcode=${deliveryPostcode}&weight=${weight}&cod=${isCod ? 1 : 0}`;
        
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${authToken}`
            }
        });

        const data = await response.json();
        if (data.status === 200 && data.data && data.data.available_courier_companies) {
            return data.data.available_courier_companies;
        }
        return null;
    } catch (error) {
        console.error('Shiprocket Rate Error:', error);
        return null;
    }
};

/**
 * Create an order in Shiprocket
 * @param {Object} order - Our internal order object
 * @returns {Promise<Object>} - Shiprocket order response
 */
exports.createShiprocketOrder = async (order) => {
    const authToken = await getShiprocketToken();
    if (!authToken) return null;

    try {
        const payload = {
            order_id: order._id,
            order_date: order.createdAt,
            pickup_location: "Primary", // Should match your Shiprocket panel
            billing_customer_name: (order.user && order.user.name) ? order.user.name.split(' ')[0] : 'Customer',
            billing_last_name: (order.user && order.user.name) ? order.user.name.split(' ')[1] || '' : '',
            billing_address: order.shippingAddress.street,
            billing_city: order.shippingAddress.city,
            billing_pincode: order.shippingAddress.zipCode,
            billing_state: order.shippingAddress.state,
            billing_country: "India",
            billing_email: (order.user && order.user.email) ? order.user.email : '',
            billing_phone: order.shippingAddress.phone,
            shipping_is_billing: true,
            order_items: order.orderItems.map(item => ({
                name: item.name,
                sku: item.product.toString(),
                units: item.quantity,
                selling_price: item.price
            })),
            payment_method: order.paymentMethod === 'COD' ? "COD" : "Prepaid",
            sub_total: order.itemsPrice,
            length: 10, // Default dimensions
            width: 10,
            height: 10,
            weight: 0.5
        };

        const response = await fetch('https://apiv2.shiprocket.in/v1/external/orders/create/adhoc', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${authToken}`
            },
            body: JSON.stringify(payload)
        });

        return await response.json();
    } catch (error) {
        console.error('Shiprocket Create Order Error:', error);
        return null;
    }
};
