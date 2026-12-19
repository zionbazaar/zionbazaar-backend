const mongoose = require('mongoose');
const Cart = require('../models/Cart');
const Product = require('../models/Product');
const Settings = require('../models/Settings');
const {
  getCachedComplianceState,
  isProductAllowedByConfig
} = require('./productCompliance');
const {
  calculatePackageSpecsFromItems,
  getStandardServiceability,
  getHyperlocalServiceability
} = require('./shiprocket');

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

function isVideoMediaUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  const cleanPath = trimmed.split(/[?#]/)[0];
  if (/\.(mp4|webm|mov|m4v|ogg)$/i.test(cleanPath)) return true;
  if (/\/video\/upload(?:\/|$)/i.test(cleanPath)) {
    const isImageExtension = /\.(jpg|jpeg|png|webp|gif|avif|bmp|svg)$/i.test(cleanPath);
    const hasImageFormatTransform = /(?:^|[/,])f_(?:jpg|jpeg|png|webp|gif|avif|bmp)(?:[,/]|$)/i.test(cleanPath);
    if (!isImageExtension && !hasImageFormatTransform) return true;
  }
  return false;
}

function getCloudinaryVideoPosterUrl(url) {
  if (!isVideoMediaUrl(url)) return null;
  const match = url.trim().match(/^([^?#]+)(\?[^#]*)?(?:#.*)?$/);
  if (!match) return null;
  let pathPart = match[1];
  const queryPart = match[2] || '';
  if (!/\/video\/upload\//i.test(pathPart)) return null;
  pathPart = pathPart.replace(/\/video\/upload\//i, '/video/upload/so_0,f_jpg/');
  if (/\.(mp4|webm|mov|m4v|ogg)$/i.test(pathPart)) {
    pathPart = pathPart.replace(/\.(mp4|webm|mov|m4v|ogg)$/i, '.jpg');
  } else if (!/\.(jpg|jpeg|png|webp|gif|avif)$/i.test(pathPart)) {
    pathPart = `${pathPart}.jpg`;
  }
  return `${pathPart}${queryPart}`;
}

function getPrimaryOrderItemImage(productDoc) {
  const images = Array.isArray(productDoc?.images) ? productDoc.images : [];
  const urls = images
    .map((entry) => (typeof entry === 'string' ? entry.trim() : String(entry?.url || '').trim()))
    .filter(Boolean);

  const nonVideoUrl = urls.find((u) => !isVideoMediaUrl(u));
  if (nonVideoUrl) return nonVideoUrl;

  for (const u of urls) {
    const poster = getCloudinaryVideoPosterUrl(u);
    if (poster) return poster;
  }

  return '';
}

/**
 * Resolve and verify order/cart items strictly from MongoDB Product records.
 * Never trusts client-supplied unit prices, weights, or dimensions.
 */
async function resolveVerifiedItems(rawItems, userId = null, { checkStock = false } = {}) {
  let sourceItems = Array.isArray(rawItems) ? rawItems : [];

  if (sourceItems.length === 0 && userId) {
    const cart = await Cart.findOne({ user: userId });
    if (cart && Array.isArray(cart.items) && cart.items.length > 0) {
      sourceItems = cart.items.map((item) => ({
        productId: item.product,
        quantity: item.quantity
      }));
    }
  }

  if (sourceItems.length === 0) {
    throw createHttpError(400, 'Cart or order items are required');
  }

  // Merge duplicate product entries safely
  const qtyByProductId = new Map();
  for (const item of sourceItems) {
    const id = String(item.productId || item.product?._id || item.product || '').trim();
    const qty = Math.floor(Number(item.quantity));
    if (!id || !Number.isFinite(qty) || qty < 1) {
      throw createHttpError(400, 'Each cart item must have a valid productId and quantity >= 1');
    }
    qtyByProductId.set(id, (qtyByProductId.get(id) || 0) + qty);
  }

  const productIds = Array.from(qtyByProductId.keys());
  for (const id of productIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw createHttpError(400, `Invalid product ID: ${id}`);
    }
  }
  const products = await Product.find({ _id: { $in: productIds } });
  const productMap = new Map(products.map((p) => [p._id.toString(), p]));
  const complianceState = await getCachedComplianceState();

  const verifiedItems = [];
  let itemsPrice = 0;

  for (const [productId, quantity] of qtyByProductId.entries()) {
    const productDoc = productMap.get(productId);
    if (!productDoc) {
      throw createHttpError(404, `Product not found: ${productId}`);
    }
    if (!isProductAllowedByConfig(productDoc, complianceState.siteConfig)) {
      throw createHttpError(400, 'This product is currently unavailable');
    }
    if (checkStock && productDoc.stock < quantity) {
      throw createHttpError(
        400,
        `Insufficient stock for ${productDoc.name} (available: ${productDoc.stock})`
      );
    }

    const unitPrice =
      productDoc.discountPrice > 0 && productDoc.discountPrice < productDoc.price
        ? Number(productDoc.discountPrice)
        : Number(productDoc.price);

    itemsPrice += unitPrice * quantity;
    verifiedItems.push({
      product: productDoc._id,
      productDoc,
      name: productDoc.name,
      quantity,
      price: unitPrice,
      image: getPrimaryOrderItemImage(productDoc)
    });
  }

  const packageSpecs = calculatePackageSpecsFromItems(
    verifiedItems.map((item) => ({ product: item.productDoc, quantity: item.quantity }))
  );

  return {
    verifiedItems,
    itemsPrice: Number(itemsPrice.toFixed(2)),
    packageSpecs
  };
}

/**
 * Fetch live Standard and optional Local Fast (Quick) shipping rates from Shiprocket,
 * with graceful fallback to configured Settings if Shiprocket is unavailable.
 */
async function computeShippingQuote({
  deliveryPincode,
  deliveryLat,
  deliveryLng,
  paymentMethod = 'PREPAID',
  itemsPrice,
  packageSpecs
}) {
  const cleanPincode = String(deliveryPincode || '').trim();
  if (!/^\d{6}$/.test(cleanPincode)) {
    throw createHttpError(400, 'Please provide a valid 6-digit delivery pincode');
  }

  const isCod = String(paymentMethod || '').toUpperCase() === 'COD';

  let settings = await Settings.findOne();
  if (!settings) {
    settings = await Settings.create({});
  }

  const [standardSettled, quickSettled] = await Promise.allSettled([
    getStandardServiceability({
      deliveryPincode: cleanPincode,
      weight: packageSpecs.weight,
      length: packageSpecs.length,
      breadth: packageSpecs.breadth,
      height: packageSpecs.height,
      isCod
    }),
    getHyperlocalServiceability({
      deliveryPincode: cleanPincode,
      deliveryLat,
      deliveryLng,
      weight: packageSpecs.weight,
      length: packageSpecs.length,
      breadth: packageSpecs.breadth,
      height: packageSpecs.height,
      isCod
    })
  ]);

  let standardOption;
  if (
    standardSettled.status === 'fulfilled' &&
    standardSettled.value?.available &&
    standardSettled.value.courier
  ) {
    standardOption = {
      ...standardSettled.value.courier,
      isFallback: false
    };
  } else {
    if (standardSettled.status === 'rejected') {
      console.warn('[Shipping Quote] Standard Shiprocket rate unavailable, using fallback:', standardSettled.reason?.message);
    }
    const fallbackRate =
      itemsPrice >= settings.freeShippingThreshold ? 0 : Number(settings.flatShippingRate || 40);
    standardOption = {
      available: true,
      mode: 'standard',
      label: 'Standard Delivery (All-India, 2–6 Days)',
      courierId: null,
      courierName: 'Standard Courier',
      shippingCharge: Number(fallbackRate.toFixed(2)),
      estimatedDelivery: '2–6 Days',
      etd: '2–6 Days',
      isFallback: true
    };
  }

  let quickOption;
  let quickEligibility = { eligible: false, reason: 'Unavailable' };
  if (quickSettled.status === 'fulfilled' && quickSettled.value) {
    quickEligibility = quickSettled.value.eligibility || quickEligibility;
    if (quickSettled.value.available && quickSettled.value.courier) {
      quickOption = {
        ...quickSettled.value.courier,
        isFallback: false
      };
    } else {
      quickOption = {
        available: false,
        mode: 'quick',
        label: 'Local Fast Delivery (Same-Day)',
        reason: quickSettled.value.reason || 'Local Fast Delivery is not available'
      };
    }
  } else {
    quickOption = {
      available: false,
      mode: 'quick',
      label: 'Local Fast Delivery (Same-Day)',
      reason: 'Local Fast Delivery is currently unavailable'
    };
  }

  return {
    deliveryPincode: cleanPincode,
    paymentMethod: isCod ? 'COD' : 'PREPAID',
    itemsPrice,
    packageSpecs,
    options: {
      standard: standardOption,
      quick: quickOption
    },
    quickEligibility
  };
}

/**
 * Resolve selected shipping option strictly from backend-computed quote.
 */
function pickVerifiedDeliveryOption(quote, requestedMode = 'standard') {
  const mode = String(requestedMode || 'standard').toLowerCase() === 'quick' ? 'quick' : 'standard';

  if (mode === 'quick') {
    if (!quote.options.quick?.available) {
      throw createHttpError(
        400,
        quote.options.quick?.reason ||
          'Local Fast Delivery is unavailable for this address. Please choose Standard Delivery.'
      );
    }
    return quote.options.quick;
  }

  return quote.options.standard;
}

module.exports = {
  resolveVerifiedItems,
  computeShippingQuote,
  pickVerifiedDeliveryOption
};
