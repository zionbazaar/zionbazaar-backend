const mongoose = require('mongoose');
const Product = require('../models/Product');
const { withSiteConfigDefaults } = require('../utils/cmsDefaults');
const { sanitizeHtml } = require('../utils/htmlSanitizer');
const { sanitizeProductSpecFields } = require('../utils/productSpecs');
const {
  escapeRegex,
  buildVisibilityProductFilter,
  isProductAllowedByConfig,
  isProductPubliclyVisible,
  getCachedComplianceState
} = require('../utils/productCompliance');

const isVerifiedAdminRequest = (req) => Boolean(req.user && req.user.role === 'admin');

function recalculateProductRatings(product) {
  const visibleReviews = (product?.reviews || []).filter((r) => r && r.isHidden !== true);
  const count = visibleReviews.length;
  const average = count > 0
    ? Number(
        (
          visibleReviews.reduce((acc, item) => acc + Number(item.rating || 0), 0) / count
        ).toFixed(2)
      )
    : 0;
  product.ratings = { average, count };
  return product.ratings;
}

exports.recalculateProductRatings = recalculateProductRatings;

exports.getProducts = async (req, res, next) => {
  try {
    const {
      category,
      minPrice,
      maxPrice,
      search,
      sort,
      isFeatured,
      featured,
      home,
      includeHidden,
      page = 1,
      limit = 12
    } = req.query;

    const isAdmin = isVerifiedAdminRequest(req);
    const wantsHidden = String(includeHidden || '').toLowerCase() === 'true';
    const canIncludeHidden = isAdmin && wantsHidden;

    let query = canIncludeHidden
      ? {}
      : await buildVisibilityProductFilter();

    const isExplicitFeaturedFlag =
      ['true', '1'].includes(String(isFeatured || '').toLowerCase()) ||
      ['true', '1'].includes(String(featured || '').toLowerCase()) ||
      ['true', '1'].includes(String(home || '').toLowerCase());
    const isHomeNewestQuery =
      !req.query.page && sort === 'newest' && req.query.limit !== undefined;
    const isFeaturedOrHomeCandidate =
      !canIncludeHidden &&
      !category &&
      !search &&
      !minPrice &&
      !maxPrice &&
      (isExplicitFeaturedFlag || isHomeNewestQuery);

    if (isFeaturedOrHomeCandidate) {
      const complianceState = await getCachedComplianceState();
      const featuredConfig = withSiteConfigDefaults(complianceState.siteConfig).featuredConfig;

      if (
        featuredConfig.mode === 'manual' &&
        Array.isArray(featuredConfig.pinnedProductIds) &&
        featuredConfig.pinnedProductIds.length > 0
      ) {
        const seenIds = new Set();
        const orderedPinnedIds = [];
        for (const rawId of featuredConfig.pinnedProductIds) {
          const idStr = String(rawId || '').trim();
          if (mongoose.Types.ObjectId.isValid(idStr) && !seenIds.has(idStr)) {
            seenIds.add(idStr);
            orderedPinnedIds.push(idStr);
          }
        }

        if (orderedPinnedIds.length > 0) {
          const pinnedQuery = { ...query, _id: { $in: orderedPinnedIds } };
          const matchingDocs = await Product.find(pinnedQuery).select('-reviews');
          const byId = new Map(matchingDocs.map((doc) => [String(doc._id), doc]));
          const orderedVisible = orderedPinnedIds
            .map((id) => byId.get(id))
            .filter((doc) => doc && isProductAllowedByConfig(doc, complianceState.siteConfig));

          const configuredLimit = Math.max(1, Number(featuredConfig.limit || 8));
          const requestedLimit =
            req.query.limit !== undefined ? Math.max(1, Number(limit) || configuredLimit) : configuredLimit;
          const effectiveLimit = Math.min(requestedLimit, configuredLimit);
          const limited = orderedVisible.slice(0, effectiveLimit);

          return res.status(200).json({
            success: true,
            count: limited.length,
            total: limited.length,
            pages: 1,
            currentPage: 1,
            products: limited
          });
        }
      }
    }

    if (category) {
        query.category = { $regex: escapeRegex(category), $options: 'i' };
    }

    if (isFeatured && String(isFeatured).toLowerCase() !== 'false') query.isFeatured = true;
    if (minPrice || maxPrice) {
      query.price = {};
      if (minPrice) query.price.$gte = Number(minPrice);
      if (maxPrice) query.price.$lte = Number(maxPrice);
    }
    if (search) {
        const escapedSearch = escapeRegex(search);
        const searchWords = escapedSearch.split(/\s+/).filter(word => word.length > 0);
        
        // Match ALL words in the search query across fields
        const searchConditions = searchWords.map(word => ({
            $or: [
                { name: { $regex: word, $options: 'i' } },
                { description: { $regex: word, $options: 'i' } },
                { category: { $regex: word, $options: 'i' } },
                { tags: { $regex: word, $options: 'i' } }
            ]
        }));

        if (searchConditions.length > 0) {
            query.$and = query.$and || [];
            query.$and.push(...searchConditions);
        }
    }
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Number(limit) || 12);
    const skip = (pageNum - 1) * limitNum;
    let sortOption = {};
    if (sort === 'price_asc') sortOption.price = 1;
    else if (sort === 'price_desc') sortOption.price = -1;
    else if (sort === 'newest') sortOption.createdAt = -1;
    else if (sort === 'popular') sortOption.sold = -1;
    else sortOption.createdAt = -1;

    const products = await Product.find(query).sort(sortOption).skip(skip).limit(limitNum).select('-reviews');
    const total = await Product.countDocuments(query);
    res.status(200).json({ success: true, count: products.length, total, pages: Math.ceil(total / limitNum), currentPage: pageNum, products });
  } catch (error) { next(error); }
};

exports.getProduct = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const product = await Product.findById(req.params.id).populate('reviews.user', 'name avatar');
    const isAdmin = isVerifiedAdminRequest(req);
    if (!product || (!isAdmin && !(await isProductPubliclyVisible(product)))) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const wantsHiddenReviews = String(req.query?.includeHidden || '').toLowerCase() === 'true';
    const includeHiddenReviews = isAdmin && wantsHiddenReviews;
    const productObj = typeof product.toObject === 'function' ? product.toObject() : { ...product };
    if (!includeHiddenReviews) {
      productObj.reviews = (productObj.reviews || []).filter((r) => r && r.isHidden !== true);
      recalculateProductRatings(productObj);
    }

    res.status(200).json({ success: true, product: productObj });
  } catch (error) { next(error); }
};

const normalizeProductShippingSpecs = (payload = {}, existing = null) => {
  const safePositive = (val, fallback) => {
    const num = Number(val);
    return Number.isFinite(num) && num > 0 ? num : fallback;
  };

  const weight = safePositive(payload.weight ?? existing?.weight, 0.5);
  const length = safePositive(payload.length ?? payload.dimensions?.length ?? existing?.length ?? existing?.dimensions?.length, 15);
  const breadth = safePositive(
    payload.breadth ?? payload.width ?? payload.dimensions?.breadth ?? payload.dimensions?.width ?? existing?.breadth ?? existing?.dimensions?.width,
    15
  );
  const height = safePositive(payload.height ?? payload.dimensions?.height ?? existing?.height ?? existing?.dimensions?.height, 10);

  return {
    ...payload,
    weight,
    length,
    breadth,
    height,
    dimensions: {
      length,
      width: breadth,
      height
    }
  };
};

exports.createProduct = async (req, res, next) => {
  try {
    const normalizedBody = normalizeProductShippingSpecs(req.body);
    Object.assign(normalizedBody, sanitizeProductSpecFields(req.body, null));
    normalizedBody.createdBy = req.user.id;
    normalizedBody.isHidden = typeof req.body?.isHidden === 'boolean' ? req.body.isHidden : false;
    const product = await Product.create(normalizedBody);
    res.status(201).json({ success: true, message: 'Product created', product });
  } catch (error) { next(error); }
};

exports.updateProduct = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    let product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    const normalizedBody = normalizeProductShippingSpecs(req.body, product);
    Object.assign(normalizedBody, sanitizeProductSpecFields(req.body, product));
    // Never overwrite existing isHidden state when omitted from the edit form
    if (typeof req.body?.isHidden === 'boolean') {
      normalizedBody.isHidden = req.body.isHidden;
    } else {
      delete normalizedBody.isHidden;
    }
    product = await Product.findByIdAndUpdate(req.params.id, normalizedBody, { new: true, runValidators: true });
    res.status(200).json({ success: true, message: 'Product updated', product });
  } catch (error) { next(error); }
};

exports.updateProductVisibility = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }

    const existingProduct = await Product.findById(req.params.id);
    if (!existingProduct) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    let nextHidden;
    const hasExplicitFlag =
      req.body &&
      Object.prototype.hasOwnProperty.call(req.body, 'isHidden') &&
      req.body.isHidden !== undefined;

    if (hasExplicitFlag) {
      if (typeof req.body.isHidden === 'boolean') {
        nextHidden = req.body.isHidden;
      } else if (req.body.isHidden === 'true') {
        nextHidden = true;
      } else if (req.body.isHidden === 'false') {
        nextHidden = false;
      } else {
        return res.status(400).json({ success: false, message: 'isHidden must be a boolean' });
      }
    } else {
      nextHidden = !Boolean(existingProduct.isHidden);
    }

    const updatedProduct = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: { isHidden: nextHidden } },
      { new: true, runValidators: true }
    );

    res.status(200).json({
      success: true,
      message: updatedProduct.isHidden
        ? 'Product hidden from storefront'
        : 'Product is now visible on storefront',
      product: updatedProduct
    });
  } catch (error) { next(error); }
};

exports.deleteProduct = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    await product.deleteOne();
    res.status(200).json({ success: true, message: 'Product deleted' });
  } catch (error) { next(error); }
};

exports.createProductReview = async (req, res, next) => {
    try {
        if (req.user?.isBlocked) {
            return res.status(403).json({
                success: false,
                code: 'ACCOUNT_BLOCKED',
                message: 'Your account has been blocked. Please contact support.'
            });
        }

        const { rating, comment } = req.body;
        const numericRating = Number(rating);
        if (!Number.isFinite(numericRating) || numericRating < 1 || numericRating > 5) {
            return res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });
        }

        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(404).json({ success: false, message: 'Product not found' });
        }
        const product = await Product.findById(req.params.id);

        if (!product || (!isVerifiedAdminRequest(req) && !(await isProductPubliclyVisible(product)))) {
            return res.status(404).json({ success: false, message: 'Product not found' });
        }

        // Check if user has already reviewed
        const alreadyReviewed = product.reviews.find(
            review => review.user && review.user.toString() === req.user._id.toString()
        );

        if (alreadyReviewed) {
            return res.status(400).json({ success: false, message: 'You have already reviewed this product' });
        }

        const review = {
            user: req.user._id,
            name: req.user.name,
            rating: numericRating,
            comment: sanitizeHtml(String(comment || '')),
            isHidden: false,
        };

        product.reviews.push(review);
        recalculateProductRatings(product);

        await product.save();

        res.status(201).json({ success: true, message: 'Review added' });
    } catch (error) {
        next(error);
    }
};
