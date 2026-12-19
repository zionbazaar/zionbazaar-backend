const mongoose = require('mongoose');
const Wishlist = require('../models/Wishlist');
const Product = require('../models/Product');
const {
  getCachedComplianceState,
  isProductAllowedByConfig,
  isProductPubliclyVisible
} = require('../utils/productCompliance');

const WISHLIST_PRODUCT_SELECT =
  'name price discountPrice images description category ratings specialBadges stock isHidden isActive brand tags';

function serializeVisibleWishlist(wishlistDoc, siteConfig) {
  const wishlistObj =
    typeof wishlistDoc.toObject === 'function' ? wishlistDoc.toObject() : { ...wishlistDoc };
  wishlistObj.products = (wishlistObj.products || [])
    .filter((p) => isProductAllowedByConfig(p, siteConfig))
    .map((p) => {
      if (!p || typeof p !== 'object') return p;
      const { brand, tags, ...rest } = p;
      return rest;
    });
  return wishlistObj;
}

exports.getWishlist = async (req, res, next) => {
  try {
    let wishlist = await Wishlist.findOne({ user: req.user.id }).populate(
      'products',
      WISHLIST_PRODUCT_SELECT
    );
    if (!wishlist) {
      wishlist = await Wishlist.create({ user: req.user.id, products: [] });
    }
    const complianceState = await getCachedComplianceState();
    res.status(200).json({
      success: true,
      wishlist: serializeVisibleWishlist(wishlist, complianceState.siteConfig)
    });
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
    if (!(await isProductPubliclyVisible(product))) {
      return res.status(400).json({ success: false, message: 'This product is currently unavailable' });
    }

    let wishlist = await Wishlist.findOne({ user: req.user.id });
    if (!wishlist) {
      wishlist = await Wishlist.create({ user: req.user.id, products: [productId] });
    } else if (!wishlist.products.some(id => id.toString() === String(productId))) {
      wishlist.products.push(productId);
      await wishlist.save();
    }

    await wishlist.populate('products', WISHLIST_PRODUCT_SELECT);
    const complianceState = await getCachedComplianceState();

    res.status(200).json({
      success: true,
      message: 'Added to wishlist',
      wishlist: serializeVisibleWishlist(wishlist, complianceState.siteConfig)
    });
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
      await wishlist.populate('products', WISHLIST_PRODUCT_SELECT);
    }

    const complianceState = await getCachedComplianceState();
    res.status(200).json({
      success: true,
      message: 'Removed from wishlist',
      wishlist: wishlist
        ? serializeVisibleWishlist(wishlist, complianceState.siteConfig)
        : { products: [] }
    });
  } catch (error) {
    next(error);
  }
};
