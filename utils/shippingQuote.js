const mongoose = require('mongoose');
const Cart = require('../models/Cart');
const Product = require('../models/Product');
const {
  getCachedComplianceState,
  isProductAllowedByConfig
} = require('./productCompliance');
const { calculateParcelSpecs } = require('./parcelCalculator');
const { calculateQuote } = require('./shippingEngine');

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
      sku: String(productDoc.sku || '').trim(),
      quantity,
      price: unitPrice,
      image: getPrimaryOrderItemImage(productDoc)
    });
  }

  const packageSpecs = calculateParcelSpecs(
    verifiedItems.map((item) => ({ product: item.productDoc, quantity: item.quantity }))
  );

  return {
    verifiedItems,
    itemsPrice: Number(itemsPrice.toFixed(2)),
    packageSpecs
  };
}

/**
 * Fetch authoritative dynamic shipping quote from shippingEngine.
 */
async function computeShippingQuote({
  deliveryPincode,
  city,
  state,
  country = 'India',
  deliveryLat,
  deliveryLng,
  paymentMethod = 'PREPAID',
  itemsPrice,
  packageSpecs,
  items = [],
  configOverride = null,
  shiprocketClient = null,
  pincodeLookupFn = null
}) {
  const cleanPincode = String(deliveryPincode || '').trim();
  if (!/^\d{6}$/.test(cleanPincode)) {
    throw createHttpError(400, 'Please provide a valid 6-digit delivery pincode');
  }

  return calculateQuote({
    deliveryPincode: cleanPincode,
    city,
    state,
    country,
    deliveryLat,
    deliveryLng,
    paymentMethod,
    subtotal: itemsPrice,
    parcelSpecs: packageSpecs,
    items,
    configOverride,
    shiprocketClient,
    pincodeLookupFn
  });
}

/**
 * Resolve selected shipping option strictly from backend-computed quote.
 */
function pickVerifiedDeliveryOption(quote, requestedOptionOrMode = 'shiprocket_surface') {
  if (!quote) {
    throw createHttpError(400, 'Unable to determine shipping options for this order.');
  }
  if (quote.paymentMethod === 'COD' && quote.codInfo && quote.codInfo.allowed === false) {
    throw createHttpError(
      400,
      quote.codInfo.blockedReason || 'Cash on Delivery is unavailable for this address.'
    );
  }

  const options = Array.isArray(quote.options) ? quote.options : [];
  if (options.length === 0) {
    throw createHttpError(
      400,
      quote.codInfo?.blockedReason || 'No delivery options are available for this address right now.'
    );
  }

  let requestedId = '';
  let requestedLegacyMode = '';
  let requestedCourierId = '';
  if (requestedOptionOrMode && typeof requestedOptionOrMode === 'object') {
    requestedId = String(requestedOptionOrMode.selectedDeliveryOptionId || '').trim();
    requestedLegacyMode = String(requestedOptionOrMode.deliveryMode || '').trim().toLowerCase();
    if (
      requestedOptionOrMode.selectedCourierId !== undefined &&
      requestedOptionOrMode.selectedCourierId !== null &&
      String(requestedOptionOrMode.selectedCourierId).trim() !== ''
    ) {
      requestedCourierId = String(requestedOptionOrMode.selectedCourierId).trim();
    }
  } else {
    const raw = String(requestedOptionOrMode || '').trim();
    if (
      ['local_self', 'shiprocket_quick', 'shiprocket_hyperlocal', 'shiprocket_surface', 'shiprocket_air'].includes(raw) ||
      raw.startsWith('shiprocket_quick_')
    ) {
      requestedId = raw;
    } else {
      requestedLegacyMode = raw.toLowerCase();
    }
  }

  if (requestedCourierId && (requestedLegacyMode === 'quick' || requestedId.startsWith('shiprocket_quick') || requestedId === 'shiprocket_hyperlocal')) {
    const courierMatch = options.find(
      (o) => (o.mode === 'quick' || o.shippingType === 'shiprocket_hyperlocal') && String(o.courierId ?? '') === requestedCourierId
    );
    if (courierMatch) {
      return courierMatch;
    }
  }

  if (requestedId) {
    if (requestedId === 'shiprocket_hyperlocal') {
      const hyperMatch = options.find((o) => o.id === 'shiprocket_quick' || o.mode === 'quick');
      if (hyperMatch) return hyperMatch;
    }
    const exactMatch = options.find((o) => o.id === requestedId);
    if (!exactMatch) {
      throw createHttpError(
        400,
        `Selected delivery option (${requestedId}) is unavailable for this address or payment method.`
      );
    }
    return exactMatch;
  }

  if (requestedLegacyMode === 'local') {
    const localOpt = options.find((o) => o.id === 'local_self' || o.mode === 'local');
    if (!localOpt) {
      throw createHttpError(
        400,
        'Local Store Delivery is unavailable for this address. Please choose Standard Delivery.'
      );
    }
    return localOpt;
  }

  if (requestedLegacyMode === 'quick') {
    const quickOpt = options.find((o) => o.id === 'shiprocket_quick' || o.mode === 'quick');
    if (!quickOpt) {
      throw createHttpError(
        400,
        quote.quickStatus?.reason ||
          'Local Fast Delivery is unavailable for this address. Please choose Standard Delivery.'
      );
    }
    return quickOpt;
  }

  if (requestedLegacyMode === 'air') {
    const airOpt = options.find((o) => o.id === 'shiprocket_air' || o.transportMode === 'air');
    if (!airOpt) {
      throw createHttpError(400, 'Express Air Delivery is unavailable for this address.');
    }
    return airOpt;
  }

  const defaultMatch =
    options.find((o) => o.id === quote.defaultOptionId) ||
    options.find((o) => o.id === 'shiprocket_surface') ||
    options[0];
  return defaultMatch;
}

module.exports = {
  getPrimaryOrderItemImage,
  resolveVerifiedItems,
  computeShippingQuote,
  pickVerifiedDeliveryOption
};
