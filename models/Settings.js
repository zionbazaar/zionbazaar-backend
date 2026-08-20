const mongoose = require('mongoose');

const settingsSchema = new mongoose.Schema({
    freeShippingThreshold: {
        type: Number,
        required: true,
        default: 500
    },
    flatShippingRate: {
        type: Number,
        required: true,
        default: 40
    }
}, { timestamps: true });

module.exports = mongoose.model('Settings', settingsSchema);
