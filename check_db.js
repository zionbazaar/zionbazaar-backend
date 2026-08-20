const mongoose = require('mongoose');
require('dotenv').config();

const checkDB = async () => {
    try {
        await mongoose.connect(process.env.MONGODB_URI);
        const Product = require('./models/Product');
        const count = await Product.countDocuments();
        console.log(`Total Products: ${count}`);
        const featuredCount = await Product.countDocuments({ isFeatured: true });
        console.log(`Featured Products: ${featuredCount}`);
        const activeCount = await Product.countDocuments({ isActive: true });
        console.log(`Active Products: ${activeCount}`);
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
};

checkDB();
