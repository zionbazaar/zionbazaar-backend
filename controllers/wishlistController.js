const mongoose = require('mongoose');
const Wishlist = require('../models/Wishlist');
const Product = require('../models/Product');

const isVisibleProduct = (product) =>
  Boolean(product && product.isHidden !== true && product.isActive !== false);

const serializeVisibleWishlist = (wishlistDoc) => {
  const wishlistObj =
    typeof wishlistDoc.toObject === 'function' ? wishlistDoc.toObject() : { ...wishlistDoc };
  wishlistObj.products = (wishlistObj.products || []).filter(isVisibleProduct);
  return wishlistObj;
};

exports.getWishlist = async (req, res, next) => {
  try {
    let wishlist = await Wishlist.findOne({ user: req.user.id }).populate(
      'products',
      'name price discountPrice images description category ratings specialBadges stock isHidden isActive'
    );
    if (!wishlist) {
        wishlist = await Wishlist.create({ user: req.user.id, products: [] });
    }
    res.status(200).json({ success: true, wishlist: serializeVisibleWishlist(wishlist) });
  } catch (error) {
    next(error);
  }
};

exports.addToWishlist = async (req, res, next) => {
  try {
    const { productId } = req.body;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const product = await Product.findById(productId);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    if (!isVisibleProduct(product)) {
      return res.status(400).json({ success: false, message: 'This product is currently unavailable' });
    }

    let wishlist = await Wishlist.findOne({ user: req.user.id });
    if (!wishlist) {
      wishlist = await Wishlist.create({ user: req.user.id, products: [productId] });
    } else {
        // Check if product already exists
        if (!wishlist.products.some(id => id.toString() === String(productId))) {
            wishlist.products.push(productId);
            await wishlist.save();
        }
    }
    
    // Populate to return the updated list or just success message
    await wishlist.populate('products', 'name price discountPrice images isHidden isActive');

    res.status(200).json({ success: true, message: 'Added to wishlist', wishlist: serializeVisibleWishlist(wishlist) });
  } catch (error) {
    next(error);
  }
};

exports.removeFromWishlist = async (req, res, next) => {
  try {
    const { productId } = req.params;
    let wishlist = await Wishlist.findOne({ user: req.user.id });
    
    if (wishlist) {
        wishlist.products = wishlist.products.filter(id => id.toString() !== productId);
        await wishlist.save();
        await wishlist.populate('products', 'name price discountPrice images isHidden isActive');
    }

    res.status(200).json({
      success: true,
      message: 'Removed from wishlist',
      wishlist: wishlist ? serializeVisibleWishlist(wishlist) : { products: [] }
    });
  } catch (error) {
    next(error);
  }
};