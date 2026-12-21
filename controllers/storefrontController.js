const mongoose = require('mongoose');
const Banner = require('../models/Banner');
const BlogPost = require('../models/BlogPost');
const FaqItem = require('../models/FaqItem');
const Product = require('../models/Product');
const { withSiteConfigDefaults } = require('../utils/cmsDefaults');
const {
  ensureSiteConfigSeeded,
  ensureBannersSeeded,
  ensureBlogsSeeded,
  ensureFaqsSeeded
} = require('../utils/cmsSeeder');
const { buildVisibilityProductFilter } = require('../utils/productCompliance');
const { buildPublicShippingRules } = require('../utils/shippingConfig');
const responseCache = require('../utils/responseCache');

const PUBLIC_CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=120';

function computeScheduledCappedTtl(baseTtlMs, dates = []) {
  const nowMs = Date.now();
  let ttlMs = baseTtlMs;
  for (const rawDate of dates) {
    if (!rawDate) continue;
    const ts = new Date(rawDate).getTime();
    if (Number.isFinite(ts) && ts > nowMs) {
      const diff = ts - nowMs;
      if (diff < ttlMs) {
        ttlMs = Math.max(1000, diff);
      }
    }
  }
  return ttlMs;
}

function sortByOrder(items = []) {
  return [...items].sort((a, b) => Number(a?.order || 0) - Number(b?.order || 0));
}

function isPopupOfferActive(popupOffer, now = new Date()) {
  if (!popupOffer || popupOffer.isVisible !== true) return false;
  const currentTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (popupOffer.startAt) {
    const startMs = new Date(popupOffer.startAt).getTime();
    if (Number.isFinite(startMs) && startMs > currentTime) return false;
  }
  if (popupOffer.endAt) {
    const endMs = new Date(popupOffer.endAt).getTime();
    if (Number.isFinite(endMs) && endMs < currentTime) return false;
  }
  return true;
}

function isFlashSaleActive(flashSale, now = new Date()) {
  if (!flashSale || flashSale.isVisible !== true || !flashSale.endAt) return false;
  const currentTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const endMs = new Date(flashSale.endAt).getTime();
  return Number.isFinite(endMs) && endMs > currentTime;
}

function pruneVisibleNavTree(navTree = []) {
  return sortByOrder(navTree)
    .filter((cat) => cat && cat.isVisible === true)
    .map((cat) => ({
      key: cat.key,
      label: cat.label,
      href: cat.href,
      icon: cat.icon || '',
      order: Number(cat.order || 0),
      matchCategory: cat.matchCategory || '',
      navType: cat.navType || 'category',
      isCustom: Boolean(cat.isCustom),
      subGroups: sortByOrder(cat.subGroups || [])
        .filter((sg) => sg && sg.isVisible === true)
        .map((sg) => ({
          key: sg.key,
          label: sg.label,
          icon: sg.icon || '',
          order: Number(sg.order || 0),
          isCustom: Boolean(sg.isCustom),
          links: sortByOrder(sg.links || [])
            .filter((link) => link && link.isVisible === true)
            .map((link) => ({
              key: link.key,
              label: link.label,
              href: link.href,
              order: Number(link.order || 0),
              matchCategory: link.matchCategory || '',
              isCustom: Boolean(link.isCustom)
            }))
        }))
    }));
}

function filterActivePublicBanners(banners = [], now = new Date()) {
  const currentTime = now instanceof Date ? now.getTime() : new Date(now).getTime();

  return sortByOrder(banners)
    .filter((banner) => {
      if (!banner || banner.isVisible !== true) return false;
      if (banner.startAt) {
        const startMs = new Date(banner.startAt).getTime();
        if (Number.isFinite(startMs) && startMs > currentTime) return false;
      }
      if (banner.endAt) {
        const endMs = new Date(banner.endAt).getTime();
        if (Number.isFinite(endMs) && endMs < currentTime) return false;
      }
      return true;
    })
    .map((banner) => ({
      _id: banner._id,
      title: banner.title,
      subtitle: banner.subtitle || '',
      badgeText: banner.badgeText || '',
      ctaText: banner.ctaText || '',
      ctaHref: banner.ctaHref || '',
      imageUrl: banner.imageUrl,
      mobileImageUrl: banner.mobileImageUrl || '',
      placement: banner.placement,
      categoryScope: banner.categoryScope || '',
      order: Number(banner.order || 0),
      bgGradient: banner.bgGradient || ''
    }));
}

/**
 * Build a strictly leak-free public storefront configuration payload.
 * Never exposes hidden nav nodes, hidden banners, hidden/expired offers, secrets, or blockedKeywords.
 */
function buildPublicStorefrontPayload(siteConfig, banners = [], now = new Date()) {
  const normalized = withSiteConfigDefaults(siteConfig);
  const rawSections = Array.isArray(normalized.homeSections) ? normalized.homeSections : [];
  const visibleSections = sortByOrder(rawSections)
    .filter((section) => section && section.isVisible === true)
    .map((section) => ({
      key: section.key,
      label: section.label,
      order: Number(section.order || 0)
    }));

  const announcementSection = rawSections.find((s) => s && s.key === 'announcement_bar');
  const rawAnnouncement = normalized.announcementBar || {};
  const announcementActive =
    rawAnnouncement.isVisible === true &&
    (!announcementSection || announcementSection.isVisible === true);

  const announcementBar = announcementActive
    ? {
        isVisible: true,
        text: rawAnnouncement.text || '',
        href: rawAnnouncement.href || '',
        bgColor: rawAnnouncement.bgColor || '#0f172a',
        textColor: rawAnnouncement.textColor || '#38bdf8'
      }
    : { isVisible: false };

  const rawFooter = normalized.footerControls || {};
  const footerControls = {
    showPaymentBadges: rawFooter.showPaymentBadges !== false,
    showSocialLinks: rawFooter.showSocialLinks !== false,
    customLinks: sortByOrder(rawFooter.customLinks || [])
      .filter((link) => link && link.isVisible === true)
      .map((link) => ({
        key: link.key,
        label: link.label,
        href: link.href,
        order: Number(link.order || 0)
      }))
  };

  const rawIdentity = normalized.storeIdentity || {};
  const whatsappEnabled = rawIdentity.whatsappEnabled === true;
  const storeIdentity = {
    storeName: rawIdentity.storeName || 'ZionBazaar',
    supportEmail: rawIdentity.supportEmail || '',
    supportPhone: rawIdentity.supportPhone || '',
    address: rawIdentity.address || '',
    copyrightText: rawIdentity.copyrightText || '',
    whatsappEnabled,
    whatsappNumber: whatsappEnabled ? (rawIdentity.whatsappNumber || '') : '',
    whatsappMessage: whatsappEnabled ? (rawIdentity.whatsappMessage || '') : '',
    socialLinks: sortByOrder(rawIdentity.socialLinks || [])
      .filter((link) => link && link.isVisible === true)
      .map((link) => ({
        key: link.key,
        label: link.label,
        icon: link.icon || '',
        href: link.href || '',
        order: Number(link.order || 0)
      }))
  };

  const rawMaintenance = normalized.maintenanceMode || {};
  const maintenanceEnabled = rawMaintenance.enabled === true;
  const maintenanceMode = {
    enabled: maintenanceEnabled,
    title: maintenanceEnabled ? (rawMaintenance.title || '') : '',
    message: maintenanceEnabled ? (rawMaintenance.message || '') : '',
    expectedBackText: maintenanceEnabled ? (rawMaintenance.expectedBackText || '') : '',
    allowCheckoutBypass: Boolean(rawMaintenance.allowCheckoutBypass)
  };

  const rawCheckout = normalized.checkoutRules || {};
  const shippingPublicRules = buildPublicShippingRules(normalized, rawCheckout);
  const checkoutRules = {
    codEnabled: shippingPublicRules.codEnabled,
    onlineEnabled: shippingPublicRules.onlineEnabled,
    minOrderAmount: shippingPublicRules.minOrderValue,
    maxCodAmount: shippingPublicRules.codMaxOrderAmount,
    codFee: 0,
    freeShippingThreshold: shippingPublicRules.allIndiaFreeDelivery?.enabled
      ? Number(shippingPublicRules.allIndiaFreeDelivery.threshold || 0)
      : Number(rawCheckout.freeShippingThreshold || 0),
    checkoutNotice: rawCheckout.checkoutNotice || ''
  };

  const trustBadges = sortByOrder(normalized.trustBadges || [])
    .filter((badge) => badge && badge.isVisible === true)
    .map((badge) => ({
      key: badge.key,
      icon: badge.icon || '',
      title: badge.title,
      subtitle: badge.subtitle || '',
      order: Number(badge.order || 0)
    }));

  const rawSeo = normalized.seoMeta || {};
  const seoMeta = {
    homeTitle: rawSeo.homeTitle || '',
    homeDescription: rawSeo.homeDescription || '',
    ogImageUrl: rawSeo.ogImageUrl || '',
    robotsIndex: rawSeo.robotsIndex !== false
  };

  const rawAppBanner = normalized.appBanner || {};
  const appBanner =
    rawAppBanner.isVisible === true
      ? {
          isVisible: true,
          title: rawAppBanner.title || '',
          subtitle: rawAppBanner.subtitle || '',
          buttonText: rawAppBanner.buttonText || '',
          playStoreUrl: rawAppBanner.playStoreUrl || '',
          minVersionNote: rawAppBanner.minVersionNote || ''
        }
      : { isVisible: false };

  const rawRewardBanner = normalized.rewardAdBanner || {};
  const rewardAdBanner =
    rawRewardBanner.isVisible === true
      ? {
          isVisible: true,
          badgeText: rawRewardBanner.badgeText || '',
          title: rawRewardBanner.title || '',
          subtitle: rawRewardBanner.subtitle || '',
          buttonText: rawRewardBanner.buttonText || 'Watch Ad & Unlock Special Coupon',
          showOnWeb: rawRewardBanner.showOnWeb !== false,
          showOnApp: rawRewardBanner.showOnApp !== false
        }
      : { isVisible: false };

  const rawPopup = normalized.popupOffer || {};
  const popupOffer = isPopupOfferActive(rawPopup, now)
    ? {
        isVisible: true,
        title: rawPopup.title || '',
        subtitle: rawPopup.subtitle || '',
        imageUrl: rawPopup.imageUrl || '',
        couponCode: rawPopup.couponCode || '',
        ctaText: rawPopup.ctaText || '',
        ctaHref: rawPopup.ctaHref || '',
        frequencyHours: Number(rawPopup.frequencyHours ?? 24),
        delaySeconds: Number(rawPopup.delaySeconds ?? 3),
        startAt: rawPopup.startAt || null,
        endAt: rawPopup.endAt || null
      }
    : { isVisible: false };

  const rawFlash = normalized.flashSale || {};
  const flashSale = isFlashSaleActive(rawFlash, now)
    ? {
        isVisible: true,
        title: rawFlash.title || '',
        badgeText: rawFlash.badgeText || '',
        endAt: rawFlash.endAt,
        ctaText: rawFlash.ctaText || '',
        ctaHref: rawFlash.ctaHref || '',
        bgColor: rawFlash.bgColor || '#0f172a',
        textColor: rawFlash.textColor || '#f8fafc',
        categoryFilter: rawFlash.categoryFilter || ''
      }
    : { isVisible: false };

  const rawFeatured = normalized.featuredConfig || {};
  const featuredMode = rawFeatured.mode === 'manual' ? 'manual' : 'auto_newest';
  const featuredConfig = {
    mode: featuredMode,
    pinnedProductIds:
      featuredMode === 'manual' && Array.isArray(rawFeatured.pinnedProductIds)
        ? rawFeatured.pinnedProductIds.map((id) => String(id))
        : [],
    limit: Number(rawFeatured.limit || 8)
  };

  const rawSpecDefaults = normalized.specDefaults || {};
  const parsedSpecRows = Number(rawSpecDefaults.defaultInitialSpecRows);
  const specDefaults = {
    defaultInitialSpecRows: Number.isFinite(parsedSpecRows)
      ? Math.max(4, Math.min(30, Math.round(parsedSpecRows)))
      : 8,
    globalShowSpecSearch: rawSpecDefaults.globalShowSpecSearch !== false,
    globalShowOriginBadge: rawSpecDefaults.globalShowOriginBadge !== false
  };

  return {
    navTree: pruneVisibleNavTree(normalized.navTree || []),
    homeSections: visibleSections,
    announcementBar,
    footerControls,
    banners: filterActivePublicBanners(banners, now),
    storeIdentity,
    maintenanceMode,
    checkoutRules,
    shippingPublicRules,
    trustBadges,
    seoMeta,
    appBanner,
    rewardAdBanner,
    specDefaults,
    popupOffer,
    flashSale,
    featuredConfig,
    configVersion: Number(normalized.configVersion || 1),
    updatedAt: normalized.updatedAt || new Date().toISOString()
  };
}

exports.isPopupOfferActive = isPopupOfferActive;
exports.isFlashSaleActive = isFlashSaleActive;
exports.pruneVisibleNavTree = pruneVisibleNavTree;
exports.filterActivePublicBanners = filterActivePublicBanners;
exports.buildPublicStorefrontPayload = buildPublicStorefrontPayload;

// @desc    Get public storefront CMS config (strictly leak-free)
// @route   GET /api/storefront/config
// @access  Public
exports.getStorefrontConfig = async (req, res, next) => {
  try {
    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    const cacheKey = `${responseCache.CACHE_PREFIXES.STOREFRONT}config`;
    const cached = responseCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const [siteConfig] = await Promise.all([
      ensureSiteConfigSeeded(),
      ensureBannersSeeded()
    ]);

    const banners = await Banner.find({ isVisible: true })
      .sort({ order: 1, createdAt: 1 })
      .lean();

    const payload = buildPublicStorefrontPayload(siteConfig, banners, new Date());

    // Never expose IDs of hidden or compliance-restricted products via pinnedProductIds
    if (
      payload.featuredConfig.mode === 'manual' &&
      payload.featuredConfig.pinnedProductIds.length > 0
    ) {
      const validIds = payload.featuredConfig.pinnedProductIds.filter((id) =>
        mongoose.Types.ObjectId.isValid(id)
      );
      if (validIds.length > 0) {
        const visFilter = await buildVisibilityProductFilter();
        const allowedProducts = await Product.find({
          ...visFilter,
          _id: { $in: validIds }
        })
          .select('_id')
          .lean();
        const allowedSet = new Set(allowedProducts.map((p) => String(p._id)));
        payload.featuredConfig.pinnedProductIds = validIds.filter((id) => allowedSet.has(id));
      } else {
        payload.featuredConfig.pinnedProductIds = [];
      }
    }

    const responseBody = {
      success: true,
      ...payload
    };
    const ttlMs = computeScheduledCappedTtl(responseCache.CACHE_TTLS_MS.STOREFRONT, [
      siteConfig?.popupOffer?.startAt,
      siteConfig?.popupOffer?.endAt,
      siteConfig?.flashSale?.endAt,
      ...banners.flatMap((b) => [b.startAt, b.endAt])
    ]);
    responseCache.set(cacheKey, responseBody, ttlMs);

    res.status(200).json(responseBody);
  } catch (error) {
    next(error);
  }
};

// @desc    Get visible public FAQs sorted by order
// @route   GET /api/faqs
// @access  Public
exports.getPublicFaqs = async (req, res, next) => {
  try {
    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    const categoryKey = String(req.query.category || '').trim();
    const cacheKey = `${responseCache.CACHE_PREFIXES.STOREFRONT}faqs:${categoryKey.toLowerCase()}`;
    const cached = responseCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    await ensureFaqsSeeded();

    const query = { isVisible: true };
    if (categoryKey) {
      query.category = categoryKey;
    }

    const faqs = await FaqItem.find(query)
      .select('_id question answerHtml category order updatedAt')
      .sort({ order: 1, createdAt: 1 })
      .lean();

    const responseBody = {
      success: true,
      count: faqs.length,
      faqs
    };
    responseCache.set(cacheKey, responseBody, responseCache.CACHE_TTLS_MS.STOREFRONT);

    res.status(200).json(responseBody);
  } catch (error) {
    next(error);
  }
};

// @desc    Get active public banners
// @route   GET /api/banners
// @access  Public
exports.getPublicBanners = async (req, res, next) => {
  try {
    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    const placement = String(req.query.placement || '').trim();
    const categoryScope = String(req.query.categoryScope || '').trim();
    const cacheKey = `${responseCache.CACHE_PREFIXES.STOREFRONT}banners:${placement}:${categoryScope}`;
    const cached = responseCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    await ensureBannersSeeded();

    const query = { isVisible: true };
    if (placement) {
      query.placement = placement;
    }
    if (categoryScope) {
      query.categoryScope = categoryScope;
    }

    const banners = await Banner.find(query).sort({ order: 1, createdAt: 1 }).lean();
    const activeBanners = filterActivePublicBanners(banners, new Date());

    const responseBody = {
      success: true,
      count: activeBanners.length,
      banners: activeBanners
    };
    const ttlMs = computeScheduledCappedTtl(
      responseCache.CACHE_TTLS_MS.STOREFRONT,
      banners.flatMap((b) => [b.startAt, b.endAt])
    );
    responseCache.set(cacheKey, responseBody, ttlMs);

    res.status(200).json(responseBody);
  } catch (error) {
    next(error);
  }
};

// @desc    Get published public blog posts (summary fields only)
// @route   GET /api/blogs
// @access  Public
exports.getPublicBlogs = async (req, res, next) => {
  try {
    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    const featuredOnly = String(req.query.featured || '').toLowerCase() === 'true';
    const categoryKey = String(req.query.category || '').trim();
    const limitNum = req.query.limit ? Math.max(1, Math.min(100, Number(req.query.limit) || 20)) : 0;
    const cacheKey = `${responseCache.CACHE_PREFIXES.STOREFRONT}blogs:list:${featuredOnly ? '1' : '0'}:${categoryKey.toLowerCase()}:${limitNum}`;
    const cached = responseCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    await ensureBlogsSeeded();

    const query = { isVisible: true };
    if (featuredOnly) {
      query.isFeatured = true;
    }
    if (categoryKey) {
      query.category = categoryKey;
    }

    let cursor = BlogPost.find(query)
      .select('_id title slug category author readTime coverImage summary contentType staticHref order isFeatured tags createdAt updatedAt')
      .sort({ order: 1, createdAt: -1 });

    if (limitNum > 0) {
      cursor = cursor.limit(limitNum);
    }

    const blogs = await cursor.lean();
    const responseBody = {
      success: true,
      count: blogs.length,
      blogs
    };
    responseCache.set(cacheKey, responseBody, responseCache.CACHE_TTLS_MS.STOREFRONT);

    res.status(200).json(responseBody);
  } catch (error) {
    next(error);
  }
};

// @desc    Get single published blog post by slug (or ID)
// @route   GET /api/blogs/:slug
// @access  Public
exports.getPublicBlogBySlug = async (req, res, next) => {
  try {
    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    const identifier = String(req.params.slug || '').trim();
    if (!identifier) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }

    const cacheKey = `${responseCache.CACHE_PREFIXES.STOREFRONT}blogs:detail:${identifier.toLowerCase()}`;
    const cached = responseCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    await ensureBlogsSeeded();

    const lookupOr = [{ slug: identifier.toLowerCase() }];
    if (mongoose.Types.ObjectId.isValid(identifier)) {
      lookupOr.push({ _id: identifier });
    }

    const blog = await BlogPost.findOne({
      isVisible: true,
      $or: lookupOr
    })
      .select('-riskTag')
      .lean();

    if (!blog) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }

    const responseBody = {
      success: true,
      blog
    };
    responseCache.set(cacheKey, responseBody, responseCache.CACHE_TTLS_MS.STOREFRONT);

    res.status(200).json(responseBody);
  } catch (error) {
    next(error);
  }
};
