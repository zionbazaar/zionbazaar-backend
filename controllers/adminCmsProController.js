const mongoose = require('mongoose');
const cloudinary = require('cloudinary').v2;
const SiteConfig = require('../models/SiteConfig');
const Banner = require('../models/Banner');
const BlogPost = require('../models/BlogPost');
const FaqItem = require('../models/FaqItem');
const MediaAsset = require('../models/MediaAsset');
const AdminAuditLog = require('../models/AdminAuditLog');
const Product = require('../models/Product');
const User = require('../models/User');
const Order = require('../models/Order');
const Cart = require('../models/Cart');
const Wishlist = require('../models/Wishlist');
const Settings = require('../models/Settings');
const { withSiteConfigDefaults } = require('../utils/cmsDefaults');
const {
  ensureSiteConfigSeeded,
  ensureBannersSeeded,
  ensureBlogsSeeded,
  ensureFaqsSeeded
} = require('../utils/cmsSeeder');
const {
  isSafeUrl,
  isSafeCssColor,
  sanitizeHtml,
  stripHtmlTags,
  slugify
} = require('../utils/htmlSanitizer');
const {
  escapeRegex,
  invalidateVisibilityCache
} = require('../utils/productCompliance');
const { logAdminAction } = require('../utils/auditLogger');
const { recalculateProductRatings } = require('./productController');
const responseCache = require('../utils/responseCache');

const VALID_RISK_TAGS = new Set(['restricted', 'ads_sensitive', 'standard']);

function parseOptionalDate(raw, fieldName) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    const err = new Error(`Invalid ${fieldName} date`);
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function parseNonNegativeNumber(raw, fieldName) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    const err = new Error(`${fieldName} must be a non-negative number`);
    err.statusCode = 400;
    throw err;
  }
  return Number(num.toFixed(2));
}

function parseBooleanInput(raw, fallback) {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}

function parseDeleteOrdersFlag(req) {
  const hasBodyFlag =
    req.body &&
    typeof req.body === 'object' &&
    Object.prototype.hasOwnProperty.call(req.body, 'deleteOrders') &&
    req.body.deleteOrders !== undefined;
  const raw = hasBodyFlag ? req.body.deleteOrders : req.query?.deleteOrders;
  if (raw === undefined || raw === null || raw === '') return true;
  if (typeof raw === 'boolean') return raw;
  if (raw === 0) return false;
  if (raw === 1) return true;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') return false;
  if (normalized === 'true' || normalized === '1') return true;
  return true;
}

function generateUniqueKey(rawKey, label, existingItems = []) {
  const existing = new Set(existingItems.map((item) => item.key));
  const explicit = rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== '';
  const base = slugify(explicit ? rawKey : label);
  if (!base) {
    const err = new Error('A valid key or title/label is required');
    err.statusCode = 400;
    throw err;
  }
  if (explicit && existing.has(base)) {
    const err = new Error(`Duplicate key "${base}"`);
    err.statusCode = 400;
    throw err;
  }
  let candidate = base;
  let idx = 2;
  while (existing.has(candidate)) {
    candidate = `${base}-${idx}`;
    idx += 1;
  }
  return candidate;
}

async function saveSiteConfigSection(siteConfig, sectionKey, req, auditMeta) {
  siteConfig.configVersion = Number(siteConfig.configVersion || 1) + 1;
  siteConfig.markModified(sectionKey);
  await siteConfig.save();
  invalidateVisibilityCache();
  await logAdminAction(req, auditMeta);
  return siteConfig;
}

function projectSafeCustomer(userDoc, stats = { orderCount: 0, totalSpend: 0 }) {
  return {
    _id: userDoc._id,
    name: userDoc.name,
    email: userDoc.email,
    phone: userDoc.phone || '',
    role: userDoc.role || 'user',
    isAdmin: userDoc.role === 'admin',
    isBlocked: Boolean(userDoc.isBlocked),
    blockReason: userDoc.blockReason || '',
    orderCount: Number(stats.orderCount || 0),
    totalSpend: Number(Number(stats.totalSpend || 0).toFixed(2)),
    createdAt: userDoc.createdAt
  };
}

exports.projectSafeCustomer = projectSafeCustomer;

// ============================================================================
// SiteConfig Phase 1.5 Delta Endpoints
// ============================================================================

// @route   PATCH /api/admin/cms/store-identity
exports.updateStoreIdentity = async (req, res, next) => {
  try {
    const body = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).storeIdentity;

    if (body.supportEmail !== undefined) {
      const cleanEmail = String(body.supportEmail || '').trim();
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ success: false, message: 'Invalid supportEmail format' });
      }
      current.supportEmail = cleanEmail;
    }

    if (body.storeName !== undefined) current.storeName = sanitizeHtml(String(body.storeName || ''));
    if (body.supportPhone !== undefined) current.supportPhone = sanitizeHtml(String(body.supportPhone || ''));
    if (body.address !== undefined) current.address = sanitizeHtml(String(body.address || ''));
    if (body.copyrightText !== undefined) current.copyrightText = sanitizeHtml(String(body.copyrightText || ''));
    if (body.whatsappEnabled !== undefined) {
      current.whatsappEnabled = parseBooleanInput(body.whatsappEnabled, current.whatsappEnabled);
    }
    if (body.whatsappNumber !== undefined) {
      current.whatsappNumber = String(body.whatsappNumber || '').replace(/[^\d+]/g, '').trim();
    }
    if (body.whatsappMessage !== undefined) {
      current.whatsappMessage = sanitizeHtml(String(body.whatsappMessage || ''));
    }

    if (body.socialLinks !== undefined) {
      if (!Array.isArray(body.socialLinks)) {
        return res.status(400).json({ success: false, message: 'socialLinks must be an array' });
      }
      const nextLinks = [];
      for (let i = 0; i < body.socialLinks.length; i += 1) {
        const entry = body.socialLinks[i];
        if (!entry || !entry.label || !String(entry.label).trim()) {
          return res.status(400).json({ success: false, message: 'Every social link must have a label' });
        }
        const href = String(entry.href || '').trim();
        if (!isSafeUrl(href, { allowEmpty: true })) {
          return res.status(400).json({ success: false, message: `Invalid URL for social link "${entry.label}"` });
        }
        const key = generateUniqueKey(entry.key, entry.label, nextLinks);
        nextLinks.push({
          key,
          label: sanitizeHtml(String(entry.label)),
          icon: String(entry.icon || '').trim(),
          href,
          isVisible: parseBooleanInput(entry.isVisible, true),
          order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : i + 1
        });
      }
      nextLinks.sort((a, b) => a.order - b.order);
      current.socialLinks = nextLinks;
    }

    siteConfig.storeIdentity = current;
    await saveSiteConfigSection(siteConfig, 'storeIdentity', req, {
      action: 'update',
      module: 'store_identity',
      targetKey: 'storeIdentity',
      summary: `Updated store identity (${current.storeName})`
    });

    res.status(200).json({
      success: true,
      message: 'Store identity updated',
      storeIdentity: siteConfig.storeIdentity,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/popup
exports.updatePopupOffer = async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.imageUrl !== undefined && !isSafeUrl(String(body.imageUrl), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid popup imageUrl' });
    }
    if (body.ctaHref !== undefined && !isSafeUrl(String(body.ctaHref), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid popup ctaHref' });
    }
    if (body.riskTag !== undefined && !VALID_RISK_TAGS.has(body.riskTag)) {
      return res.status(400).json({ success: false, message: 'Invalid riskTag' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).popupOffer;

    const startAt = body.startAt !== undefined ? parseOptionalDate(body.startAt, 'startAt') : current.startAt;
    const endAt = body.endAt !== undefined ? parseOptionalDate(body.endAt, 'endAt') : current.endAt;
    if (startAt && endAt && new Date(endAt) < new Date(startAt)) {
      return res.status(400).json({ success: false, message: 'endAt must be after startAt' });
    }

    if (body.isVisible !== undefined) current.isVisible = parseBooleanInput(body.isVisible, current.isVisible);
    if (body.title !== undefined) current.title = sanitizeHtml(String(body.title || ''));
    if (body.subtitle !== undefined) current.subtitle = sanitizeHtml(String(body.subtitle || ''));
    if (body.imageUrl !== undefined) current.imageUrl = String(body.imageUrl || '').trim();
    if (body.couponCode !== undefined) current.couponCode = String(body.couponCode || '').trim().toUpperCase();
    if (body.ctaText !== undefined) current.ctaText = sanitizeHtml(String(body.ctaText || ''));
    if (body.ctaHref !== undefined) current.ctaHref = String(body.ctaHref || '').trim();
    if (body.frequencyHours !== undefined) current.frequencyHours = parseNonNegativeNumber(body.frequencyHours, 'frequencyHours');
    if (body.delaySeconds !== undefined) current.delaySeconds = parseNonNegativeNumber(body.delaySeconds, 'delaySeconds');
    if (body.riskTag !== undefined) current.riskTag = body.riskTag;
    current.startAt = startAt;
    current.endAt = endAt;

    siteConfig.popupOffer = current;
    await saveSiteConfigSection(siteConfig, 'popupOffer', req, {
      action: 'update',
      module: 'popup_offer',
      targetKey: 'popupOffer',
      summary: `Updated popup offer (visible=${current.isVisible})`
    });

    res.status(200).json({
      success: true,
      message: 'Popup offer updated',
      popupOffer: siteConfig.popupOffer,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/flash-sale
exports.updateFlashSale = async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.ctaHref !== undefined && !isSafeUrl(String(body.ctaHref), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid flash sale ctaHref' });
    }
    if (!isSafeCssColor(body.bgColor) || !isSafeCssColor(body.textColor)) {
      return res.status(400).json({ success: false, message: 'Invalid CSS color in flashSale' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).flashSale;

    if (body.endAt !== undefined) {
      current.endAt = parseOptionalDate(body.endAt, 'endAt');
    }
    if (body.isVisible !== undefined) current.isVisible = parseBooleanInput(body.isVisible, current.isVisible);
    if (body.title !== undefined) current.title = sanitizeHtml(String(body.title || ''));
    if (body.badgeText !== undefined) current.badgeText = sanitizeHtml(String(body.badgeText || ''));
    if (body.ctaText !== undefined) current.ctaText = sanitizeHtml(String(body.ctaText || ''));
    if (body.ctaHref !== undefined) current.ctaHref = String(body.ctaHref || '').trim();
    if (body.bgColor !== undefined) current.bgColor = String(body.bgColor || '').trim() || '#0f172a';
    if (body.textColor !== undefined) current.textColor = String(body.textColor || '').trim() || '#f8fafc';
    if (body.categoryFilter !== undefined) current.categoryFilter = sanitizeHtml(String(body.categoryFilter || ''));

    siteConfig.flashSale = current;
    await saveSiteConfigSection(siteConfig, 'flashSale', req, {
      action: 'update',
      module: 'flash_sale',
      targetKey: 'flashSale',
      summary: `Updated flash sale (visible=${current.isVisible})`
    });

    res.status(200).json({
      success: true,
      message: 'Flash sale updated',
      flashSale: siteConfig.flashSale,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/maintenance
exports.updateMaintenanceMode = async (req, res, next) => {
  try {
    const body = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).maintenanceMode;

    if (body.enabled !== undefined) current.enabled = parseBooleanInput(body.enabled, current.enabled);
    if (body.allowCheckoutBypass !== undefined) {
      current.allowCheckoutBypass = parseBooleanInput(body.allowCheckoutBypass, current.allowCheckoutBypass);
    }
    if (body.title !== undefined) current.title = sanitizeHtml(String(body.title || ''));
    if (body.message !== undefined) current.message = sanitizeHtml(String(body.message || ''));
    if (body.expectedBackText !== undefined) {
      current.expectedBackText = sanitizeHtml(String(body.expectedBackText || ''));
    }

    siteConfig.maintenanceMode = current;
    await saveSiteConfigSection(siteConfig, 'maintenanceMode', req, {
      action: 'update',
      module: 'maintenance_mode',
      targetKey: 'maintenanceMode',
      summary: `Maintenance mode ${current.enabled ? 'ENABLED' : 'DISABLED'}`
    });

    res.status(200).json({
      success: true,
      message: `Maintenance mode ${current.enabled ? 'enabled' : 'disabled'}`,
      maintenanceMode: siteConfig.maintenanceMode,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/checkout-rules
exports.updateCheckoutRules = async (req, res, next) => {
  try {
    const body = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).checkoutRules;

    if (body.codEnabled !== undefined) current.codEnabled = parseBooleanInput(body.codEnabled, current.codEnabled);
    if (body.onlineEnabled !== undefined) current.onlineEnabled = parseBooleanInput(body.onlineEnabled, current.onlineEnabled);
    if (body.minOrderAmount !== undefined) current.minOrderAmount = parseNonNegativeNumber(body.minOrderAmount, 'minOrderAmount');
    if (body.maxCodAmount !== undefined) current.maxCodAmount = parseNonNegativeNumber(body.maxCodAmount, 'maxCodAmount');
    if (body.codFee !== undefined) current.codFee = parseNonNegativeNumber(body.codFee, 'codFee');
    if (body.freeShippingThreshold !== undefined) {
      current.freeShippingThreshold = parseNonNegativeNumber(body.freeShippingThreshold, 'freeShippingThreshold');
    }
    if (body.checkoutNotice !== undefined) {
      current.checkoutNotice = sanitizeHtml(String(body.checkoutNotice || ''));
    }

    siteConfig.checkoutRules = current;

    // Keep shippingEngine aligned with Checkout & Store Rules edits
    const engine = siteConfig.shippingEngine && typeof siteConfig.shippingEngine === 'object'
      ? { ...siteConfig.shippingEngine }
      : {};
    if (body.minOrderAmount !== undefined) {
      engine.minOrderValue = current.minOrderAmount;
      engine.minOrderValueEnabled = current.minOrderAmount > 0;
    }
    if (body.codEnabled !== undefined) {
      engine.codRules = { ...(engine.codRules || {}), enabled: current.codEnabled };
    }
    if (body.maxCodAmount !== undefined) {
      engine.codMaxOrderAmount = current.maxCodAmount;
    }
    if (body.freeShippingThreshold !== undefined) {
      engine.allIndiaFreeDelivery = {
        ...(engine.allIndiaFreeDelivery || {}),
        threshold: current.freeShippingThreshold,
        enabled: current.freeShippingThreshold > 0
      };
    }
    siteConfig.shippingEngine = engine;
    siteConfig.markModified('shippingEngine');

    // Sync freeShippingThreshold back to Settings so /api/settings/shipping & shippingQuote stay consistent
    if (body.freeShippingThreshold !== undefined) {
      let settings = await Settings.findOne();
      if (!settings) {
        await Settings.create({ freeShippingThreshold: current.freeShippingThreshold });
      } else {
        settings.freeShippingThreshold = current.freeShippingThreshold;
        await settings.save();
      }
    }

    await saveSiteConfigSection(siteConfig, 'checkoutRules', req, {
      action: 'update',
      module: 'checkout_rules',
      targetKey: 'checkoutRules',
      summary: `Updated checkout rules (cod=${current.codEnabled}, online=${current.onlineEnabled}, min=${current.minOrderAmount}, codFee=${current.codFee})`
    });

    res.status(200).json({
      success: true,
      message: 'Checkout rules updated',
      checkoutRules: siteConfig.checkoutRules,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/trust-badges
exports.updateTrustBadges = async (req, res, next) => {
  try {
    const rawBadges = Array.isArray(req.body) ? req.body : req.body?.trustBadges;
    if (!Array.isArray(rawBadges)) {
      return res.status(400).json({ success: false, message: 'trustBadges array is required' });
    }

    const nextBadges = [];
    for (let i = 0; i < rawBadges.length; i += 1) {
      const entry = rawBadges[i];
      if (!entry || !entry.title || !String(entry.title).trim()) {
        return res.status(400).json({ success: false, message: 'Every trust badge must have a title' });
      }
      const key = generateUniqueKey(entry.key, entry.title, nextBadges);
      nextBadges.push({
        key,
        icon: String(entry.icon || '').trim(),
        title: sanitizeHtml(String(entry.title)),
        subtitle: sanitizeHtml(String(entry.subtitle || '')),
        order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : i + 1,
        isVisible: parseBooleanInput(entry.isVisible, true)
      });
    }
    nextBadges.sort((a, b) => a.order - b.order);

    const siteConfig = await ensureSiteConfigSeeded();
    siteConfig.trustBadges = nextBadges;

    await saveSiteConfigSection(siteConfig, 'trustBadges', req, {
      action: 'update',
      module: 'trust_badges',
      targetKey: 'trustBadges',
      summary: `Updated trust badges (${nextBadges.length} items)`
    });

    res.status(200).json({
      success: true,
      message: 'Trust badges updated',
      trustBadges: siteConfig.trustBadges,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/featured
exports.updateFeaturedConfig = async (req, res, next) => {
  try {
    const body = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).featuredConfig;

    if (body.mode !== undefined) {
      if (!['auto_newest', 'manual'].includes(body.mode)) {
        return res.status(400).json({ success: false, message: 'mode must be "auto_newest" or "manual"' });
      }
      current.mode = body.mode;
    }

    if (body.limit !== undefined) {
      const limitNum = Math.floor(Number(body.limit));
      if (!Number.isFinite(limitNum) || limitNum < 1 || limitNum > 50) {
        return res.status(400).json({ success: false, message: 'limit must be between 1 and 50' });
      }
      current.limit = limitNum;
    }

    if (body.pinnedProductIds !== undefined) {
      if (!Array.isArray(body.pinnedProductIds)) {
        return res.status(400).json({ success: false, message: 'pinnedProductIds must be an array' });
      }
      const seen = new Set();
      const cleaned = [];
      for (const rawId of body.pinnedProductIds) {
        const idStr = String(rawId || '').trim();
        if (!mongoose.Types.ObjectId.isValid(idStr)) {
          return res.status(400).json({ success: false, message: `Invalid product ID: ${idStr}` });
        }
        if (!seen.has(idStr)) {
          seen.add(idStr);
          cleaned.push(idStr);
        }
      }
      current.pinnedProductIds = cleaned;
    }

    siteConfig.featuredConfig = current;
    await saveSiteConfigSection(siteConfig, 'featuredConfig', req, {
      action: 'update',
      module: 'featured_products',
      targetKey: 'featuredConfig',
      summary: `Updated featured mode=${current.mode}, pinned=${current.pinnedProductIds.length}, limit=${current.limit}`
    });

    res.status(200).json({
      success: true,
      message: 'Featured product configuration updated',
      featuredConfig: siteConfig.featuredConfig,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/seo
exports.updateSeoMeta = async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.ogImageUrl !== undefined && !isSafeUrl(String(body.ogImageUrl), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid ogImageUrl' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).seoMeta;

    if (body.homeTitle !== undefined) current.homeTitle = sanitizeHtml(String(body.homeTitle || ''));
    if (body.homeDescription !== undefined) {
      current.homeDescription = sanitizeHtml(String(body.homeDescription || ''));
    }
    if (body.ogImageUrl !== undefined) current.ogImageUrl = String(body.ogImageUrl || '').trim();
    if (body.robotsIndex !== undefined) {
      current.robotsIndex = parseBooleanInput(body.robotsIndex, current.robotsIndex);
    }

    siteConfig.seoMeta = current;
    await saveSiteConfigSection(siteConfig, 'seoMeta', req, {
      action: 'update',
      module: 'seo_meta',
      targetKey: 'seoMeta',
      summary: `Updated SEO meta (robotsIndex=${current.robotsIndex})`
    });

    res.status(200).json({
      success: true,
      message: 'SEO meta updated',
      seoMeta: siteConfig.seoMeta,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/app-banner
exports.updateAppBanner = async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.playStoreUrl !== undefined && !isSafeUrl(String(body.playStoreUrl), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid playStoreUrl' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).appBanner;

    if (body.isVisible !== undefined) current.isVisible = parseBooleanInput(body.isVisible, current.isVisible);
    if (body.title !== undefined) current.title = sanitizeHtml(String(body.title || ''));
    if (body.subtitle !== undefined) current.subtitle = sanitizeHtml(String(body.subtitle || ''));
    if (body.buttonText !== undefined) current.buttonText = sanitizeHtml(String(body.buttonText || ''));
    if (body.playStoreUrl !== undefined) current.playStoreUrl = String(body.playStoreUrl || '').trim();
    if (body.minVersionNote !== undefined) current.minVersionNote = sanitizeHtml(String(body.minVersionNote || ''));

    siteConfig.appBanner = current;
    await saveSiteConfigSection(siteConfig, 'appBanner', req, {
      action: 'update',
      module: 'app_banner',
      targetKey: 'appBanner',
      summary: `Updated app banner (visible=${current.isVisible})`
    });

    res.status(200).json({
      success: true,
      message: 'App banner updated',
      appBanner: siteConfig.appBanner,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/reward-ad
exports.updateRewardAdBanner = async (req, res, next) => {
  try {
    const body = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).rewardAdBanner;

    if (body.isVisible !== undefined) {
      current.isVisible = parseBooleanInput(body.isVisible, current.isVisible);
    }
    if (body.showOnWeb !== undefined) {
      current.showOnWeb = parseBooleanInput(body.showOnWeb, current.showOnWeb);
    }
    if (body.showOnApp !== undefined) {
      current.showOnApp = parseBooleanInput(body.showOnApp, current.showOnApp);
    }
    if (body.badgeText !== undefined) {
      current.badgeText = stripHtmlTags(body.badgeText).slice(0, 60);
    }
    if (body.title !== undefined) {
      current.title = stripHtmlTags(body.title).slice(0, 120);
    }
    if (body.subtitle !== undefined) {
      current.subtitle = stripHtmlTags(body.subtitle).slice(0, 240);
    }
    if (body.buttonText !== undefined) {
      current.buttonText = stripHtmlTags(body.buttonText).slice(0, 80);
    }

    siteConfig.rewardAdBanner = current;
    await saveSiteConfigSection(siteConfig, 'rewardAdBanner', req, {
      action: 'update',
      module: 'reward_ad',
      targetKey: 'rewardAdBanner',
      summary: `Updated reward ad card (visible=${current.isVisible}, web=${current.showOnWeb}, app=${current.showOnApp})`
    });

    res.status(200).json({
      success: true,
      message: 'Reward card settings saved',
      rewardAdBanner: siteConfig.rewardAdBanner,
      siteConfig: withSiteConfigDefaults(siteConfig)
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/spec-defaults
exports.updateSpecDefaults = async (req, res, next) => {
  try {
    const body = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();
    const current = withSiteConfigDefaults(siteConfig).specDefaults;

    if (body.defaultInitialSpecRows !== undefined) {
      const parsed = Number(body.defaultInitialSpecRows);
      if (!Number.isFinite(parsed)) {
        return res.status(400).json({
          success: false,
          message: 'defaultInitialSpecRows must be a valid number'
        });
      }
      current.defaultInitialSpecRows = Math.max(4, Math.min(30, Math.round(parsed)));
    }
    if (body.globalShowSpecSearch !== undefined) {
      current.globalShowSpecSearch = parseBooleanInput(
        body.globalShowSpecSearch,
        current.globalShowSpecSearch
      );
    }
    if (body.globalShowOriginBadge !== undefined) {
      current.globalShowOriginBadge = parseBooleanInput(
        body.globalShowOriginBadge,
        current.globalShowOriginBadge
      );
    }

    siteConfig.specDefaults = current;
    await saveSiteConfigSection(siteConfig, 'specDefaults', req, {
      action: 'update',
      module: 'spec_defaults',
      targetKey: 'specDefaults',
      summary: `Updated global spec defaults (rows=${current.defaultInitialSpecRows}, search=${current.globalShowSpecSearch}, origin=${current.globalShowOriginBadge})`
    });

    res.status(200).json({
      success: true,
      message: 'Global specification defaults updated',
      specDefaults: siteConfig.specDefaults,
      siteConfig: withSiteConfigDefaults(siteConfig)
    });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// FAQs CRUD
// ============================================================================

async function bumpGlobalConfigVersion() {
  await SiteConfig.findOneAndUpdate(
    { key: 'default' },
    { $inc: { configVersion: 1 } }
  );
  invalidateVisibilityCache();
}

exports.getAdminFaqs = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    await ensureFaqsSeeded();
    const faqs = await FaqItem.find({}).sort({ order: 1, createdAt: 1 }).lean();
    res.status(200).json({ success: true, count: faqs.length, faqs });
  } catch (error) {
    next(error);
  }
};

exports.createFaq = async (req, res, next) => {
  try {
    const body = req.body || {};
    const question = sanitizeHtml(String(body.question || ''));
    if (!question) {
      return res.status(400).json({ success: false, message: 'question is required' });
    }

    const order =
      body.order !== undefined && Number.isFinite(Number(body.order))
        ? Number(body.order)
        : (await FaqItem.countDocuments()) + 1;

    const faq = await FaqItem.create({
      question,
      answerHtml: sanitizeHtml(String(body.answerHtml || '')),
      category: sanitizeHtml(String(body.category || 'General')) || 'General',
      order,
      isVisible: parseBooleanInput(body.isVisible, true)
    });

    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'create',
      module: 'faqs',
      targetKey: String(faq._id),
      summary: `Created FAQ: ${faq.question.slice(0, 80)}`
    });

    res.status(201).json({ success: true, message: 'FAQ created', faq });
  } catch (error) {
    next(error);
  }
};

exports.updateFaq = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'FAQ not found' });
    }
    const existing = await FaqItem.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'FAQ not found' });
    }

    const body = req.body || {};
    if (body.question !== undefined) {
      const cleanQuestion = sanitizeHtml(String(body.question || ''));
      if (!cleanQuestion) {
        return res.status(400).json({ success: false, message: 'question cannot be empty' });
      }
      existing.question = cleanQuestion;
    }
    if (body.answerHtml !== undefined) {
      existing.answerHtml = sanitizeHtml(String(body.answerHtml || ''));
    }
    if (body.category !== undefined) {
      existing.category = sanitizeHtml(String(body.category || 'General')) || 'General';
    }
    if (body.order !== undefined && Number.isFinite(Number(body.order))) {
      existing.order = Number(body.order);
    }
    if (body.isVisible !== undefined) {
      existing.isVisible = parseBooleanInput(body.isVisible, existing.isVisible);
    }

    await existing.save();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'update',
      module: 'faqs',
      targetKey: String(existing._id),
      summary: `Updated FAQ: ${existing.question.slice(0, 80)}`
    });

    res.status(200).json({ success: true, message: 'FAQ updated', faq: existing });
  } catch (error) {
    next(error);
  }
};

exports.toggleFaqVisibility = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'FAQ not found' });
    }
    const faq = await FaqItem.findById(req.params.id);
    if (!faq) {
      return res.status(404).json({ success: false, message: 'FAQ not found' });
    }

    const rawFlag = req.body?.isVisible;
    if (rawFlag !== undefined) {
      faq.isVisible = parseBooleanInput(rawFlag, faq.isVisible);
    } else {
      faq.isVisible = !Boolean(faq.isVisible);
    }

    await faq.save();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'toggle_visibility',
      module: 'faqs',
      targetKey: String(faq._id),
      summary: `Set FAQ "${faq.question.slice(0, 60)}" visible=${faq.isVisible}`
    });

    res.status(200).json({
      success: true,
      message: `FAQ is now ${faq.isVisible ? 'visible' : 'hidden'}`,
      faq
    });
  } catch (error) {
    next(error);
  }
};

exports.reorderFaqs = async (req, res, next) => {
  try {
    const { orderedIds, items } = req.body || {};

    let updates = [];
    if (Array.isArray(orderedIds) && orderedIds.length > 0) {
      updates = orderedIds
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id, idx) => ({ id, order: idx + 1 }));
    } else if (Array.isArray(items) && items.length > 0) {
      updates = items
        .filter((item) => item && mongoose.Types.ObjectId.isValid(item.id))
        .map((item, idx) => ({
          id: item.id,
          order: Number.isFinite(Number(item.order)) ? Number(item.order) : idx + 1
        }));
    }

    if (updates.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'orderedIds or items array with valid FAQ IDs is required'
      });
    }

    await FaqItem.bulkWrite(
      updates.map((u) => ({
        updateOne: {
          filter: { _id: u.id },
          update: { $set: { order: u.order } }
        }
      }))
    );

    await bumpGlobalConfigVersion();
    const faqs = await FaqItem.find({}).sort({ order: 1, createdAt: 1 }).lean();
    await logAdminAction(req, {
      action: 'reorder',
      module: 'faqs',
      targetKey: 'faqs',
      summary: `Reordered ${updates.length} FAQ item(s)`
    });

    res.status(200).json({ success: true, message: 'FAQs reordered', faqs });
  } catch (error) {
    next(error);
  }
};

exports.deleteFaq = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'FAQ not found' });
    }
    const faq = await FaqItem.findById(req.params.id);
    if (!faq) {
      return res.status(404).json({ success: false, message: 'FAQ not found' });
    }
    await faq.deleteOne();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'delete',
      module: 'faqs',
      targetKey: String(req.params.id),
      summary: `Deleted FAQ: ${faq.question.slice(0, 80)}`
    });

    res.status(200).json({ success: true, message: 'FAQ deleted' });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// Reviews Moderation (embedded Product.reviews)
// ============================================================================

async function findProductWithReview(reviewId, productId = null) {
  if (!mongoose.Types.ObjectId.isValid(reviewId)) return null;
  const query = { 'reviews._id': reviewId };
  if (productId) {
    if (!mongoose.Types.ObjectId.isValid(productId)) return null;
    query._id = productId;
  }
  return Product.findOne(query);
}

// @route   GET /api/admin/cms/reviews
exports.getAdminReviews = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const statusParam = String(req.query.status || req.query.visibility || req.query.filter || 'all')
      .trim()
      .toLowerCase();
    const productId = req.query.productId ? String(req.query.productId).trim() : '';
    const search = String(req.query.search || '').trim().toLowerCase();

    const productQuery = { 'reviews.0': { $exists: true } };
    if (productId) {
      if (!mongoose.Types.ObjectId.isValid(productId)) {
        return res.status(400).json({ success: false, message: 'Invalid productId filter' });
      }
      productQuery._id = productId;
    }

    const products = await Product.find(productQuery)
      .select('name category images reviews ratings')
      .lean();

    let total = 0;
    let visibleCount = 0;
    let hiddenCount = 0;
    const flattened = [];

    for (const product of products) {
      const productImage = product.images?.[0]?.url || '';
      for (const rev of product.reviews || []) {
        if (!rev) continue;
        const isHidden = rev.isHidden === true;
        total += 1;
        if (isHidden) hiddenCount += 1;
        else visibleCount += 1;

        if (statusParam === 'visible' && isHidden) continue;
        if (statusParam === 'hidden' && !isHidden) continue;

        if (search) {
          const hay = `${product.name || ''} ${rev.name || ''} ${rev.comment || ''}`.toLowerCase();
          if (!hay.includes(search)) continue;
        }

        flattened.push({
          _id: rev._id,
          reviewId: rev._id,
          productId: product._id,
          productName: product.name,
          productCategory: product.category,
          productImage,
          user: rev.user || null,
          name: rev.name || 'Customer',
          rating: Number(rev.rating || 0),
          comment: rev.comment || '',
          isHidden,
          createdAt: rev.createdAt
        });
      }
    }

    flattened.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    res.status(200).json({
      success: true,
      count: flattened.length,
      counts: {
        total,
        visible: visibleCount,
        hidden: hiddenCount
      },
      reviews: flattened
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/reviews/:id/visibility
// @route   PATCH /api/admin/cms/reviews/:productId/:id/visibility
exports.toggleReviewVisibility = async (req, res, next) => {
  try {
    const reviewId = req.params.id;
    const productId = req.params.productId || req.body?.productId || req.query?.productId || null;

    const product = await findProductWithReview(reviewId, productId);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Review not found' });
    }

    const review = product.reviews.id(reviewId);
    if (!review) {
      return res.status(404).json({ success: false, message: 'Review not found' });
    }

    const rawFlag = req.body?.isHidden;
    if (rawFlag !== undefined) {
      review.isHidden = parseBooleanInput(rawFlag, Boolean(review.isHidden));
    } else {
      review.isHidden = !Boolean(review.isHidden);
    }

    recalculateProductRatings(product);
    await product.save();
    responseCache.invalidateProductCaches();

    await logAdminAction(req, {
      action: 'moderate_visibility',
      module: 'reviews',
      targetKey: String(reviewId),
      summary: `${review.isHidden ? 'Hid' : 'Unhid'} review on "${product.name}"`
    });

    res.status(200).json({
      success: true,
      message: review.isHidden ? 'Review hidden from storefront' : 'Review is now visible on storefront',
      review,
      ratings: product.ratings
    });
  } catch (error) {
    next(error);
  }
};

// @route   DELETE /api/admin/cms/reviews/:id
// @route   DELETE /api/admin/cms/reviews/:productId/:id
exports.deleteAdminReview = async (req, res, next) => {
  try {
    const reviewId = req.params.id;
    const productId = req.params.productId || req.body?.productId || req.query?.productId || null;

    const product = await findProductWithReview(reviewId, productId);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Review not found' });
    }

    const review = product.reviews.id(reviewId);
    if (!review) {
      return res.status(404).json({ success: false, message: 'Review not found' });
    }

    product.reviews.pull({ _id: reviewId });
    recalculateProductRatings(product);
    await product.save();
    responseCache.invalidateProductCaches();

    await logAdminAction(req, {
      action: 'delete',
      module: 'reviews',
      targetKey: String(reviewId),
      summary: `Deleted review on "${product.name}"`
    });

    res.status(200).json({
      success: true,
      message: 'Review deleted',
      ratings: product.ratings
    });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// Customer Directory & Block/Unblock
// ============================================================================

// @route   GET /api/admin/cms/customers
exports.getAdminCustomers = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || 'all').trim().toLowerCase();
    const roleFilter = String(req.query.role || 'all').trim().toLowerCase();

    const userFilter = {};
    if (status === 'blocked') userFilter.isBlocked = true;
    else if (status === 'active') userFilter.isBlocked = { $ne: true };

    if (roleFilter === 'user' || roleFilter === 'admin') {
      userFilter.role = roleFilter;
    }

    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' };
      userFilter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
    }

    const [users, orderAgg] = await Promise.all([
      User.find(userFilter)
        .select('_id name email phone role isBlocked blockReason createdAt')
        .sort({ createdAt: -1 })
        .lean(),
      Order.aggregate([
        {
          $group: {
            _id: '$user',
            orderCount: { $sum: 1 },
            totalSpend: {
              $sum: {
                $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, '$totalPrice', 0]
              }
            }
          }
        }
      ])
    ]);

    const statsByUserId = new Map(
      orderAgg
        .filter((row) => row && row._id)
        .map((row) => [
          String(row._id),
          {
            orderCount: Number(row.orderCount || 0),
            totalSpend: Number(row.totalSpend || 0)
          }
        ])
    );

    const customers = users.map((u) =>
      projectSafeCustomer(u, statsByUserId.get(String(u._id)))
    );

    res.status(200).json({
      success: true,
      count: customers.length,
      customers
    });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/admin/cms/customers/:id/block
exports.toggleCustomerBlock = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }

    const customer = await User.findById(req.params.id)
      .select('_id name email phone role isBlocked blockReason createdAt')
      .lean();
    if (!customer) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }

    const actorId = String(req.user?._id || req.user?.id || '');
    if (actorId && String(customer._id) === actorId) {
      return res.status(400).json({
        success: false,
        message: 'You cannot block your own admin account'
      });
    }
    if (customer.role === 'admin') {
      return res.status(400).json({
        success: false,
        message: 'Admin accounts cannot be blocked'
      });
    }

    const rawBlocked = req.body?.isBlocked;
    const nextBlocked =
      rawBlocked !== undefined
        ? parseBooleanInput(rawBlocked, !Boolean(customer.isBlocked))
        : !Boolean(customer.isBlocked);

    const nextBlockReason = nextBlocked
      ? req.body?.blockReason !== undefined
        ? sanitizeHtml(String(req.body.blockReason || ''))
        : customer.blockReason || ''
      : '';

    const updatedCustomer = await User.findByIdAndUpdate(
      customer._id,
      {
        $set: {
          isBlocked: nextBlocked,
          blockReason: nextBlockReason
        }
      },
      { new: true }
    )
      .select('_id name email phone role isBlocked blockReason createdAt')
      .lean();

    if (!updatedCustomer) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }

    const orderStats = await Order.aggregate([
      { $match: { user: updatedCustomer._id } },
      {
        $group: {
          _id: '$user',
          orderCount: { $sum: 1 },
          totalSpend: {
            $sum: {
              $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, '$totalPrice', 0]
            }
          }
        }
      }
    ]);

    const safeCustomer = projectSafeCustomer(updatedCustomer, orderStats[0]);

    await logAdminAction(req, {
      action: nextBlocked ? 'block_customer' : 'unblock_customer',
      module: 'customers',
      targetKey: String(updatedCustomer._id),
      summary: `${nextBlocked ? 'Blocked' : 'Unblocked'} ${updatedCustomer.email}${updatedCustomer.blockReason ? ` (${updatedCustomer.blockReason})` : ''}`
    });

    res.status(200).json({
      success: true,
      message: nextBlocked ? 'Customer account restricted' : 'Customer account unblocked',
      customer: safeCustomer
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Permanently delete a customer account and clean up related history
// @route   DELETE /api/admin/cms/customers/:id
// @route   DELETE /api/admin/users/:userId
// @access  Private/Admin
exports.deleteCustomer = async (req, res, next) => {
  try {
    const targetId = String(req.params.userId || req.params.id || '').trim();
    if (!mongoose.Types.ObjectId.isValid(targetId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid customer ID'
      });
    }

    const targetUser = await User.findById(targetId)
      .select('_id name email phone role isBlocked +avatarPublicId')
      .lean();

    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: 'Customer not found'
      });
    }

    const actorId = String(req.user?._id || req.user?.id || '');
    if (actorId && String(targetUser._id) === actorId) {
      return res.status(403).json({
        success: false,
        message: 'You cannot delete your own account'
      });
    }

    if (String(targetUser.role || '').trim().toLowerCase() === 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Admin accounts are protected and cannot be deleted'
      });
    }

    const shouldDeleteOrders = parseDeleteOrdersFlag(req);

    // Delete the User record first with a non-admin guard to block concurrent double-deletes and ghost sessions
    const userDelRes = await User.deleteOne({
      _id: targetUser._id,
      role: { $nin: ['admin', 'ADMIN'] }
    });
    const deletedUserCount = Number(userDelRes?.deletedCount || 0);
    if (deletedUserCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Customer not found'
      });
    }

    const [
      cartDelRes,
      wishlistDelRes,
      referralClearRes,
      walletRefClearRes,
      productsWithReviews,
      orderDelRes
    ] = await Promise.all([
      Cart.deleteMany({ user: targetUser._id }),
      Wishlist.deleteMany({ user: targetUser._id }),
      User.updateMany(
        { referredBy: targetUser._id },
        { $set: { referredBy: null } }
      ),
      User.updateMany(
        { 'walletTransactions.relatedUserId': targetUser._id },
        { $set: { 'walletTransactions.$[tx].relatedUserId': null } },
        { arrayFilters: [{ 'tx.relatedUserId': targetUser._id }] }
      ),
      Product.find({ 'reviews.user': targetUser._id }),
      shouldDeleteOrders
        ? Order.deleteMany({ user: targetUser._id })
        : Promise.resolve({ deletedCount: 0 })
    ]);

    let deletedReviewsCount = 0;
    for (const product of productsWithReviews || []) {
      const prevLen = Array.isArray(product.reviews) ? product.reviews.length : 0;
      product.reviews = (product.reviews || []).filter(
        (rev) => !rev?.user || String(rev.user) !== String(targetUser._id)
      );
      const removedHere = prevLen - product.reviews.length;
      if (removedHere > 0) {
        deletedReviewsCount += removedHere;
        recalculateProductRatings(product);
        await product.save();
      }
    }

    if (deletedReviewsCount > 0) {
      responseCache.invalidateProductCaches();
    }

    const hasCloudinaryConfig = Boolean(
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    );
    if (hasCloudinaryConfig && isSafeCloudinaryPublicId(targetUser.avatarPublicId)) {
      cloudinary.uploader
        .destroy(targetUser.avatarPublicId, { resource_type: 'image' })
        .catch((cloudErr) => {
          console.warn('[DeleteCustomer] Cloudinary avatar cleanup warning:', cloudErr.message);
        });
    }

    const deletedOrdersCount = Number(orderDelRes?.deletedCount || 0);
    const deletedCartsCount = Number(cartDelRes?.deletedCount || 0);
    const deletedWishlistsCount = Number(wishlistDelRes?.deletedCount || 0);
    const clearedReferralLinksCount = Number(
      referralClearRes?.modifiedCount ?? referralClearRes?.nModified ?? 0
    );
    const clearedWalletRefsCount = Number(
      walletRefClearRes?.modifiedCount ?? walletRefClearRes?.nModified ?? 0
    );

    await logAdminAction(req, {
      action: 'delete_customer',
      module: 'customers',
      targetKey: String(targetUser._id),
      summary: `Permanently deleted customer ${targetUser.email} (ordersDeleted=${deletedOrdersCount}, deleteOrders=${shouldDeleteOrders})`
    });

    res.status(200).json({
      success: true,
      message: 'Customer permanently deleted',
      deleteOrders: shouldDeleteOrders,
      deletedCounts: {
        user: deletedUserCount,
        orders: deletedOrdersCount,
        carts: deletedCartsCount,
        wishlists: deletedWishlistsCount,
        reviews: deletedReviewsCount,
        referredByCleared: clearedReferralLinksCount,
        walletRefsCleared: clearedWalletRefsCount
      }
    });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// Media Library
// ============================================================================

// @route   GET /api/admin/cms/media
exports.getAdminMedia = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const query = {};
    if (req.query.folder) {
      query.folder = String(req.query.folder).trim();
    }
    if (req.query.search) {
      const rx = { $regex: escapeRegex(String(req.query.search).trim()), $options: 'i' };
      query.$or = [{ label: rx }, { publicId: rx }, { url: rx }];
    }

    const media = await MediaAsset.find(query)
      .populate('uploadedBy', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({
      success: true,
      count: media.length,
      media
    });
  } catch (error) {
    next(error);
  }
};

// @route   POST /api/admin/cms/media
exports.registerMediaAsset = async (req, res, next) => {
  try {
    const body = req.body || {};
    const url = String(body.url || '').trim();
    if (!url || url.startsWith('#') || !isSafeUrl(url, { allowEmpty: false, allowHash: false })) {
      return res.status(400).json({
        success: false,
        message: 'A valid relative, http://, or https:// media URL is required'
      });
    }

    const asset = await MediaAsset.create({
      url,
      publicId: String(body.publicId || '').trim(),
      folder: String(body.folder || 'zionbazaar/external').trim() || 'zionbazaar/external',
      label: sanitizeHtml(String(body.label || '')),
      uploadedBy: req.user?._id || req.user?.id || null
    });

    await logAdminAction(req, {
      action: 'create',
      module: 'media',
      targetKey: String(asset._id),
      summary: `Registered external media asset (${asset.folder})`
    });

    res.status(201).json({
      success: true,
      message: 'Media asset registered',
      asset
    });
  } catch (error) {
    next(error);
  }
};

function isSafeCloudinaryPublicId(publicId) {
  if (!publicId || typeof publicId !== 'string') return false;
  const trimmed = publicId.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.startsWith('/')) return false;
  return /^[a-zA-Z0-9_./-]+$/.test(trimmed);
}

// @route   DELETE /api/admin/cms/media/:id
exports.deleteMediaAsset = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Media asset not found' });
    }
    const asset = await MediaAsset.findById(req.params.id);
    if (!asset) {
      return res.status(404).json({ success: false, message: 'Media asset not found' });
    }

    const hasCloudinaryConfig = Boolean(
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    );

    if (hasCloudinaryConfig && isSafeCloudinaryPublicId(asset.publicId)) {
      try {
        const result = await cloudinary.uploader.destroy(asset.publicId, { resource_type: 'image' });
        if (result?.result === 'not found') {
          await cloudinary.uploader.destroy(asset.publicId, { resource_type: 'video' });
        }
      } catch (cloudErr) {
        console.warn('[MediaAsset] Cloudinary destroy warning:', cloudErr.message);
      }
    }

    await asset.deleteOne();
    await logAdminAction(req, {
      action: 'delete',
      module: 'media',
      targetKey: String(req.params.id),
      summary: `Deleted media asset${asset.label ? `: ${asset.label}` : ''}`
    });

    res.status(200).json({ success: true, message: 'Media asset deleted' });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// Audit Log & JSON Config Export
// ============================================================================

// @route   GET /api/admin/cms/audit-logs
exports.getAdminAuditLogs = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const query = {};
    if (req.query.module) {
      query.module = String(req.query.module).trim();
    }
    const limitNum = Math.max(1, Math.min(100, Number(req.query.limit) || 100));

    const logs = await AdminAuditLog.find(query)
      .sort({ createdAt: -1 })
      .limit(limitNum)
      .lean();

    res.status(200).json({
      success: true,
      count: logs.length,
      logs
    });
  } catch (error) {
    next(error);
  }
};

// @route   GET /api/admin/cms/export-config
exports.exportCmsConfig = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const [siteConfigDoc] = await Promise.all([
      ensureSiteConfigSeeded(),
      ensureBannersSeeded(),
      ensureBlogsSeeded(),
      ensureFaqsSeeded()
    ]);

    const [banners, blogs, faqs] = await Promise.all([
      Banner.find({}).sort({ placement: 1, order: 1, createdAt: 1 }).lean(),
      BlogPost.find({}).sort({ order: 1, createdAt: -1 }).lean(),
      FaqItem.find({}).sort({ order: 1, createdAt: 1 }).lean()
    ]);

    const normalizedSiteConfig = withSiteConfigDefaults(siteConfigDoc);
    // Explicitly pick non-secret CMS configuration fields only
    const safeSiteConfig = {
      key: normalizedSiteConfig.key || 'default',
      navTree: normalizedSiteConfig.navTree || [],
      homeSections: normalizedSiteConfig.homeSections || [],
      announcementBar: normalizedSiteConfig.announcementBar || {},
      footerControls: normalizedSiteConfig.footerControls || {},
      blockedKeywords: normalizedSiteConfig.blockedKeywords || [],
      storeIdentity: normalizedSiteConfig.storeIdentity || {},
      popupOffer: normalizedSiteConfig.popupOffer || {},
      flashSale: normalizedSiteConfig.flashSale || {},
      maintenanceMode: normalizedSiteConfig.maintenanceMode || {},
      checkoutRules: normalizedSiteConfig.checkoutRules || {},
      shippingEngine: normalizedSiteConfig.shippingEngine || {},
      trustBadges: normalizedSiteConfig.trustBadges || [],
      featuredConfig: normalizedSiteConfig.featuredConfig || {},
      seoMeta: normalizedSiteConfig.seoMeta || {},
      appBanner: normalizedSiteConfig.appBanner || {},
      rewardAdBanner: normalizedSiteConfig.rewardAdBanner || {},
      specDefaults: normalizedSiteConfig.specDefaults || {},
      configVersion: Number(normalizedSiteConfig.configVersion || 1),
      updatedAt: normalizedSiteConfig.updatedAt || null
    };

    await logAdminAction(req, {
      action: 'export',
      module: 'export_config',
      targetKey: 'default',
      summary: 'Exported CMS JSON config snapshot'
    });

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="zionbazaar-cms-config-export.json"'
    );

    res.status(200).json({
      success: true,
      exportedAt: new Date().toISOString(),
      version: safeSiteConfig.configVersion,
      siteConfig: safeSiteConfig,
      banners,
      blogs,
      faqs
    });
  } catch (error) {
    next(error);
  }
};
