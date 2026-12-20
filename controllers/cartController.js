const mongoose = require('mongoose');
const Cart = require('../models/Cart');
const Product = require('../models/Product');
const {
  getCachedComplianceState,
  isProductAllowedByConfig,
  isProductPubliclyVisible
} = require('../utils/productCompliance');

const CART_PRODUCT_SELECT = 'name price images stock isHidden isActive category brand tags description';

function rejectIfUserBlocked(req, res) {
  if (req.user?.isBlocked) {
    res.status(403).json({
      success: false,
      code: 'ACCOUNT_BLOCKED',
      message: 'Your account has been blocked. Please contact support.'
    });
    return true;
  }
  return false;
}

function serializeVisibleCart(cartDoc, siteConfig) {
  const cartObj = typeof cartDoc.toObject === 'function' ? cartDoc.toObject() : { ...cartDoc };
  const visibleItems = (cartObj.items || [])
    .filter((item) => isProductAllowedByConfig(item?.product, siteConfig))
    .map((item) => ({
      ...item,
      product: item.product
        ? {
            _id: item.product._id,
            name: item.product.name,
            price: item.product.price,
            images: item.product.images,
            stock: item.product.stock,
            isHidden: item.product.isHidden,
            isActive: item.product.isActive
          }
        : item.product
    }));

  cartObj.items = visibleItems;
  cartObj.totalAmount = Number(
    visibleItems
      .reduce((total, item) => total + Number(item.price || 0) * Number(item.quantity || 0), 0)
      .toFixed(2)
  );
  return cartObj;
}

exports.getCart = async (req, res, next) => {
  try {
    let cart = await Cart.findOne({ user: req.user.id }).populate(
      'items.product',
      CART_PRODUCT_SELECT
    );
    if (!cart) {
      cart = await Cart.create({ user: req.user.id, items: [] });
    } else {
      const originalItemCount = cart.items.length;
      cart.items = cart.items.filter(item => item.product !== null);
      if (cart.items.length < originalItemCount) {
        cart.totalAmount = cart.items.reduce((total, item) => total + (item.price * item.quantity), 0);
        await cart.save();
      }
    }
    const complianceState = await getCachedComplianceState();
    res.json({ success: true, cart: serializeVisibleCart(cart, complianceState.siteConfig) });
  } catch (error) {
    next(error);
  }
};

exports.addToCart = async (req, res, next) => {
  try {
    if (rejectIfUserBlocked(req, res)) return;
    const { productId, quantity = 1 } = req.body;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const product = await Product.findById(productId);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    if (!(await isProductPubliclyVisible(product))) {
      return res.status(400).json({ success: false, message: 'This product is currently unavailable' });
    }
    if (product.stock < quantity) return res.status(400).json({ success: false, message: 'Insufficient stock' });

    let cart = await Cart.findOne({ user: req.user.id });
    if (!cart) cart = new Cart({ user: req.user.id, items: [] });

    const existingItem = cart.items.find(item => item.product.toString() === productId);
    if (existingItem) existingItem.quantity += quantity;
    else cart.items.push({ product: productId, quantity, price: product.discountPrice || product.price });

    cart.totalAmount = cart.items.reduce((total, item) => total + (item.price * item.quantity), 0);
    await cart.save();
    await cart.populate('items.product', CART_PRODUCT_SELECT);
    const complianceState = await getCachedComplianceState();
    res.json({
      success: true,
      message: 'Item added to cart',
      cart: serializeVisibleCart(cart, complianceState.siteConfig)
    });
  } catch (error) {
    next(error);
  }
};

exports.updateCartItem = async (req, res, next) => {
  try {
    if (rejectIfUserBlocked(req, res)) return;
    const { quantity } = req.body;
    const { productId } = req.params;

    const cart = await Cart.findOne({ user: req.user.id });
    if (!cart) return res.status(404).json({ success: false, message: 'Cart not found' });

    const item = cart.items.find(i => i.product.toString() === productId);
    if (!item) return res.status(404).json({ success: false, message: 'Item not in cart' });

    if (quantity <= 0) {
      cart.items = cart.items.filter(i => i.product.toString() !== productId);
    } else {
      const product = mongoose.Types.ObjectId.isValid(productId)
        ? await Product.findById(productId)
        : null;
      if (!(await isProductPubliclyVisible(product))) {
        return res.status(400).json({ success: false, message: 'This product is currently unavailable' });
      }
      if (product.stock < quantity) {
        return res.status(400).json({ success: false, message: 'Insufficient stock' });
      }
      item.quantity = quantity;
    }

    cart.totalAmount = cart.items.reduce((total, item) => total + (item.price * item.quantity), 0);
    await cart.save();
    await cart.populate('items.product', CART_PRODUCT_SELECT);
    const complianceState = await getCachedComplianceState();
    res.json({ success: true, cart: serializeVisibleCart(cart, complianceState.siteConfig) });
  } catch (error) {
    next(error);
  }
};

exports.removeFromCart = async (req, res, next) => {
  try {
    if (rejectIfUserBlocked(req, res)) return;
    const cart = await Cart.findOne({ user: req.user.id });
    if (!cart) return res.status(404).json({ success: false, message: 'Cart not found' });
    cart.items = cart.items.filter(item => item.product.toString() !== req.params.productId);
    cart.totalAmount = cart.items.reduce((total, item) => total + (item.price * item.quantity), 0);
    await cart.save();
    await cart.populate('items.product', CART_PRODUCT_SELECT);
    const complianceState = await getCachedComplianceState();
    res.json({
      success: true,
      message: 'Item removed from cart',
      cart: serializeVisibleCart(cart, complianceState.siteConfig)
    });
  } catch (error) {
    next(error);
  }
};

exports.clearCart = async (req, res, next) => {
  try {
    if (rejectIfUserBlocked(req, res)) return;
    const cart = await Cart.findOne({ user: req.user.id });
    if (cart) {
      cart.items = [];
      cart.totalAmount = 0;
      await cart.save();
    }
    res.json({ success: true, message: 'Cart cleared' });
  } catch (error) {
    next(error);
  }
};
