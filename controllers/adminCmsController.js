const mongoose = require('mongoose');
const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const SiteConfig = require('../models/SiteConfig');
const Banner = require('../models/Banner');
const BlogPost = require('../models/BlogPost');
const FaqItem = require('../models/FaqItem');
const MediaAsset = require('../models/MediaAsset');
const {
  getCoreEnabledKeywords,
  withSiteConfigDefaults
} = require('../utils/cmsDefaults');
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
  slugify
} = require('../utils/htmlSanitizer');
const {
  escapeRegex,
  invalidateVisibilityCache
} = require('../utils/productCompliance');
const { logAdminAction } = require('../utils/auditLogger');
const {
  isPopupOfferActive,
  isFlashSaleActive
} = require('./storefrontController');

const VALID_RISK_TAGS = new Set(['restricted', 'ads_sensitive', 'standard']);
const VALID_BANNER_PLACEMENTS = new Set([
  'hero_slider',
  'home_mid_banner',
  'home_promo_grid',
  'category_strip'
]);
const VALID_BLOG_TYPES = new Set(['dynamic', 'static_link']);

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function bumpConfigVersion(siteConfig) {
  siteConfig.configVersion = Number(siteConfig.configVersion || 1) + 1;
}

async function bumpGlobalConfigVersion() {
  await SiteConfig.findOneAndUpdate(
    { key: 'default' },
    { $inc: { configVersion: 1 } }
  );
  invalidateVisibilityCache();
}

function parseLinkSearchCriteria(link, fallbackCategory) {
  const criteria = {
    category: '',
    searchWords: []
  };

  if (link?.href && typeof link.href === 'string' && link.href.includes('?')) {
    try {
      const parsed = new URL(link.href, 'https://zionbazaar.local');
      const catParam = parsed.searchParams.get('category');
      const searchParam = parsed.searchParams.get('search');
      if (catParam) criteria.category = catParam.trim();
      if (searchParam) {
        criteria.searchWords = searchParam
          .trim()
          .split(/\s+/)
          .filter(Boolean);
      }
    } catch (_) {
      // Ignore malformed relative query strings
    }
  }

  if (!criteria.category && fallbackCategory) {
    criteria.category = String(fallbackCategory).trim();
  }

  return criteria;
}

function productMatchesSearchWords(product, words) {
  if (!words || words.length === 0) return false;
  const fields = [
    product.name,
    product.description,
    product.category,
    product.brand,
    ...(Array.isArray(product.tags) ? product.tags : [])
  ]
    .filter(Boolean)
    .map((v) => String(v));

  return words.every((word) => {
    const regex = new RegExp(escapeRegex(word), 'i');
    return fields.some((field) => regex.test(field));
  });
}

function computeMatchingProductCounts(siteConfig, products = []) {
  const categories = {};
  const subGroups = {};
  const links = {};
  const keywords = {};

  for (const cat of siteConfig.navTree || []) {
    const catMatchName = String(cat.matchCategory || cat.label || '').trim();
    const catRegex = catMatchName
      ? new RegExp(`^\\s*${escapeRegex(catMatchName)}\\s*$`, 'i')
      : null;

    categories[cat.key] = catRegex
      ? products.filter((p) => catRegex.test(String(p.category || ''))).length
      : 0;

    for (const sg of cat.subGroups || []) {
      const sgCatName = String(sg.matchCategory || '').trim();
      const sgCatRegex = sgCatName
        ? new RegExp(`^\\s*${escapeRegex(sgCatName)}\\s*$`, 'i')
        : null;
      const sgMatchedIds = new Set();

      if (sgCatRegex) {
        for (const p of products) {
          if (sgCatRegex.test(String(p.category || ''))) {
            sgMatchedIds.add(String(p._id));
          }
        }
      }

      for (const link of sg.links || []) {
        const linkMatchCat = String(link.matchCategory || '').trim();
        const linkCatRegex = linkMatchCat
          ? new RegExp(`^\\s*${escapeRegex(linkMatchCat)}\\s*$`, 'i')
          : null;
        const criteria = parseLinkSearchCriteria(link, catMatchName);
        const criteriaCatRegex = criteria.category
          ? new RegExp(`^\\s*${escapeRegex(criteria.category)}\\s*$`, 'i')
          : null;

        let linkCount = 0;
        for (const p of products) {
          const matchesDirectCat = Boolean(linkCatRegex && linkCatRegex.test(String(p.category || '')));
          const matchesSearch =
            criteria.searchWords.length > 0 &&
            (!criteriaCatRegex || criteriaCatRegex.test(String(p.category || ''))) &&
            productMatchesSearchWords(p, criteria.searchWords);

          if (matchesDirectCat || matchesSearch) {
            linkCount += 1;
            sgMatchedIds.add(String(p._id));
          }
        }

        links[`${cat.key}:${sg.key}:${link.key}`] = linkCount;
      }

      subGroups[`${cat.key}:${sg.key}`] = sgMatchedIds.size;
    }
  }

  for (const kwEntry of siteConfig.blockedKeywords || []) {
    const kw = String(kwEntry.keyword || '').trim().toLowerCase();
    if (!kw) continue;
    const regex = new RegExp(escapeRegex(kw), 'i');
    keywords[kw] = products.filter((p) => {
      const fields = [
        p.name,
        p.description,
        p.category,
        p.brand,
        ...(Array.isArray(p.tags) ? p.tags : [])
      ];
      return fields.some((val) => val && regex.test(String(val)));
    }).length;
  }

  return { categories, subGroups, links, keywords };
}

function resolveNavTarget(siteConfig, { level, key, parentKey, subGroupKey }) {
  if (!['category', 'subgroup', 'link'].includes(level)) {
    throw createHttpError(400, 'level must be "category", "subgroup", or "link"');
  }

  const navTree = siteConfig.navTree || [];
  if (level === 'category') {
    const idx = navTree.findIndex((c) => c.key === key);
    if (idx === -1) throw createHttpError(404, 'Category node not found');
    return { siblings: navTree, index: idx, item: navTree[idx] };
  }

  const parentCat = navTree.find((c) => c.key === parentKey);
  if (!parentCat) throw createHttpError(404, 'Parent category not found');

  if (level === 'subgroup') {
    const idx = (parentCat.subGroups || []).findIndex((sg) => sg.key === key);
    if (idx === -1) throw createHttpError(404, 'Sub-group not found');
    return { siblings: parentCat.subGroups, index: idx, item: parentCat.subGroups[idx] };
  }

  const parentSg = (parentCat.subGroups || []).find((sg) => sg.key === subGroupKey);
  if (!parentSg) throw createHttpError(404, 'Parent sub-group not found');

  const idx = (parentSg.links || []).findIndex((l) => l.key === key);
  if (idx === -1) throw createHttpError(404, 'Link not found');
  return { siblings: parentSg.links, index: idx, item: parentSg.links[idx] };
}

function generateUniqueSiblingKey(rawKey, label, siblings = []) {
  const existingKeys = new Set(siblings.map((item) => item.key));
  const explicit = rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== '';
  const base = slugify(explicit ? rawKey : label);
  if (!base) {
    throw createHttpError(400, 'A valid key or label is required');
  }
  if (explicit && existingKeys.has(base)) {
    throw createHttpError(400, `Navigation key "${base}" already exists`);
  }
  let candidate = base;
  let counter = 2;
  while (existingKeys.has(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

function reindexOrder(items = []) {
  items.forEach((item, idx) => {
    item.order = idx + 1;
  });
}

// @desc    Get CMS overview KPIs
// @route   GET /api/admin/cms/overview
// @access  Private/Admin
exports.getCmsOverview = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const [siteConfigDoc] = await Promise.all([
      ensureSiteConfigSeeded(),
      ensureBannersSeeded(),
      ensureBlogsSeeded(),
      ensureFaqsSeeded()
    ]);

    const siteConfig = withSiteConfigDefaults(siteConfigDoc);
    const now = new Date();

    const [
      totalProducts,
      hiddenProducts,
      orders,
      visibleHeroSlides,
      hiddenHeroSlides,
      visibleOfferBanners,
      hiddenOfferBanners,
      publishedBlogs,
      hiddenBlogs,
      totalFaqs,
      visibleFaqs,
      hiddenFaqs,
      totalUsers,
      totalCustomers,
      blockedUsers,
      totalMediaAssets,
      reviewStats
    ] = await Promise.all([
      Product.countDocuments(),
      Product.countDocuments({ isHidden: true }),
      Order.countDocuments(),
      Banner.countDocuments({ placement: 'hero_slider', isVisible: true }),
      Banner.countDocuments({ placement: 'hero_slider', isVisible: false }),
      Banner.countDocuments({ placement: { $ne: 'hero_slider' }, isVisible: true }),
      Banner.countDocuments({ placement: { $ne: 'hero_slider' }, isVisible: false }),
      BlogPost.countDocuments({ isVisible: true }),
      BlogPost.countDocuments({ isVisible: false }),
      FaqItem.countDocuments(),
      FaqItem.countDocuments({ isVisible: true }),
      FaqItem.countDocuments({ isVisible: false }),
      User.countDocuments(),
      User.countDocuments({ role: 'user' }),
      User.countDocuments({ isBlocked: true }),
      MediaAsset.countDocuments(),
      Product.aggregate([
        { $unwind: '$reviews' },
        {
          $group: {
            _id: null,
            totalReviews: { $sum: 1 },
            hiddenReviews: {
              $sum: { $cond: [{ $eq: ['$reviews.isHidden', true] }, 1, 0] }
            }
          }
        }
      ])
    ]);

    let hiddenNavNodes = 0;
    for (const cat of siteConfig.navTree || []) {
      if (cat.isVisible === false) hiddenNavNodes += 1;
      for (const sg of cat.subGroups || []) {
        if (sg.isVisible === false) hiddenNavNodes += 1;
        for (const link of sg.links || []) {
          if (link.isVisible === false) hiddenNavNodes += 1;
        }
      }
    }

    const enabledBlockedKeywords = (siteConfig.blockedKeywords || []).filter(
      (kw) => kw && kw.enabled === true
    ).length;

    const reviewAgg = reviewStats[0] || { totalReviews: 0, hiddenReviews: 0 };

    const overview = {
      totalProducts,
      hiddenProducts,
      orders,
      visibleHeroSlides,
      hiddenHeroSlides,
      visibleOfferBanners,
      hiddenOfferBanners,
      publishedBlogs,
      hiddenBlogs,
      hiddenNavNodes,
      enabledBlockedKeywords,
      popupActive: isPopupOfferActive(siteConfig.popupOffer, now),
      flashSaleActive: isFlashSaleActive(siteConfig.flashSale, now),
      maintenanceEnabled: Boolean(siteConfig.maintenanceMode?.enabled),
      rewardAdVisible: Boolean(siteConfig.rewardAdBanner?.isVisible !== false),
      rewardAdShowOnWeb: Boolean(siteConfig.rewardAdBanner?.showOnWeb !== false),
      rewardAdShowOnApp: Boolean(siteConfig.rewardAdBanner?.showOnApp !== false),
      totalFaqs,
      visibleFaqs,
      hiddenFaqs,
      totalReviews: Number(reviewAgg.totalReviews || 0),
      hiddenReviews: Number(reviewAgg.hiddenReviews || 0),
      totalCustomers,
      totalUsers,
      blockedUsers,
      totalMediaAssets
    };

    res.status(200).json({
      success: true,
      overview,
      data: overview
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get full SiteConfig + matching product counts
// @route   GET /api/admin/cms/site-config
// @access  Private/Admin
exports.getAdminSiteConfig = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const siteConfigDoc = await ensureSiteConfigSeeded();
    const siteConfig = withSiteConfigDefaults(siteConfigDoc);
    const products = await Product.find({})
      .select('category name description brand tags isHidden isActive')
      .lean();

    const matchingProductCounts = computeMatchingProductCounts(siteConfig, products);

    res.status(200).json({
      success: true,
      siteConfig,
      matchingProductCounts
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle or set visibility on any nav category, sub-group, or link
// @route   PATCH /api/admin/cms/nav/toggle
// @access  Private/Admin
exports.toggleNavVisibility = async (req, res, next) => {
  try {
    const { level, key, parentKey, subGroupKey, isVisible } = req.body || {};
    if (!key) {
      return res.status(400).json({ success: false, message: 'key is required' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const { item } = resolveNavTarget(siteConfig, { level, key, parentKey, subGroupKey });

    if (typeof isVisible === 'boolean') {
      item.isVisible = isVisible;
    } else if (isVisible === 'true' || isVisible === 'false') {
      item.isVisible = isVisible === 'true';
    } else if (isVisible !== undefined) {
      return res.status(400).json({ success: false, message: 'isVisible must be a boolean' });
    } else {
      item.isVisible = !Boolean(item.isVisible);
    }

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('navTree');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'toggle_visibility',
      module: 'navigation',
      targetKey: String(item.key),
      summary: `${item.label} set visible=${item.isVisible}`
    });

    res.status(200).json({
      success: true,
      message: `${item.label} is now ${item.isVisible ? 'visible' : 'hidden'}`,
      item,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Add a new nav category, sub-group, or link
// @route   POST /api/admin/cms/nav/item
// @access  Private/Admin
exports.createNavItem = async (req, res, next) => {
  try {
    const {
      level,
      parentKey,
      subGroupKey,
      key,
      label,
      href,
      icon = '',
      matchCategory = '',
      riskTag = 'standard',
      isVisible = true,
      navType = 'category'
    } = req.body || {};

    if (!['category', 'subgroup', 'link'].includes(level)) {
      return res.status(400).json({ success: false, message: 'level must be "category", "subgroup", or "link"' });
    }
    if (!label || !String(label).trim()) {
      return res.status(400).json({ success: false, message: 'label is required' });
    }
    if (!VALID_RISK_TAGS.has(riskTag)) {
      return res.status(400).json({ success: false, message: 'Invalid riskTag' });
    }

    const cleanLabel = String(label).trim();
    if (level !== 'subgroup') {
      if (!href || !isSafeUrl(String(href), { allowEmpty: false })) {
        return res.status(400).json({
          success: false,
          message: 'A valid relative, http://, or https:// href URL is required'
        });
      }
    }

    const siteConfig = await ensureSiteConfigSeeded();
    let targetArray;
    if (level === 'category') {
      targetArray = siteConfig.navTree;
    } else if (level === 'subgroup') {
      const parentCat = siteConfig.navTree.find((c) => c.key === parentKey);
      if (!parentCat) {
        return res.status(404).json({ success: false, message: 'Parent category not found' });
      }
      targetArray = parentCat.subGroups;
    } else {
      const parentCat = siteConfig.navTree.find((c) => c.key === parentKey);
      if (!parentCat) {
        return res.status(404).json({ success: false, message: 'Parent category not found' });
      }
      const parentSg = parentCat.subGroups.find((sg) => sg.key === subGroupKey);
      if (!parentSg) {
        return res.status(404).json({ success: false, message: 'Parent sub-group not found' });
      }
      targetArray = parentSg.links;
    }

    const generatedKey = generateUniqueSiblingKey(key, cleanLabel, targetArray);
    const nextOrder = targetArray.length + 1;

    let newItem;
    if (level === 'category') {
      newItem = {
        key: generatedKey,
        label: cleanLabel,
        href: String(href).trim(),
        icon: String(icon || '').trim(),
        order: nextOrder,
        isVisible: Boolean(isVisible),
        matchCategory: String(matchCategory || '').trim(),
        riskTag,
        isCustom: true,
        navType: navType === 'link' ? 'link' : 'category',
        subGroups: []
      };
    } else if (level === 'subgroup') {
      newItem = {
        key: generatedKey,
        label: cleanLabel,
        icon: String(icon || '').trim(),
        order: nextOrder,
        isVisible: Boolean(isVisible),
        matchCategory: String(matchCategory || '').trim(),
        riskTag,
        isCustom: true,
        links: []
      };
    } else {
      newItem = {
        key: generatedKey,
        label: cleanLabel,
        href: String(href).trim(),
        order: nextOrder,
        isVisible: Boolean(isVisible),
        matchCategory: String(matchCategory || '').trim(),
        riskTag,
        isCustom: true
      };
    }

    targetArray.push(newItem);
    bumpConfigVersion(siteConfig);
    siteConfig.markModified('navTree');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'create',
      module: 'navigation',
      targetKey: String(newItem.key),
      summary: `Created ${level} "${newItem.label}"`
    });

    res.status(201).json({
      success: true,
      message: 'Navigation item created',
      item: newItem,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Edit an existing nav category, sub-group, or link
// @route   PUT /api/admin/cms/nav/item
// @access  Private/Admin
exports.updateNavItem = async (req, res, next) => {
  try {
    const {
      level,
      key,
      parentKey,
      subGroupKey,
      label,
      href,
      icon,
      matchCategory,
      riskTag,
      isVisible,
      navType
    } = req.body || {};

    if (!key) {
      return res.status(400).json({ success: false, message: 'key is required' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const { item } = resolveNavTarget(siteConfig, { level, key, parentKey, subGroupKey });

    if (label !== undefined) {
      const cleanLabel = String(label).trim();
      if (!cleanLabel) {
        return res.status(400).json({ success: false, message: 'label cannot be empty' });
      }
      item.label = cleanLabel;
    }

    if (href !== undefined && level !== 'subgroup') {
      if (!isSafeUrl(String(href), { allowEmpty: false })) {
        return res.status(400).json({
          success: false,
          message: 'href must be a valid relative, http://, or https:// URL'
        });
      }
      item.href = String(href).trim();
    }

    if (icon !== undefined && level !== 'link') {
      item.icon = String(icon || '').trim();
    }

    if (matchCategory !== undefined) {
      item.matchCategory = String(matchCategory || '').trim();
    }

    if (riskTag !== undefined) {
      if (!VALID_RISK_TAGS.has(riskTag)) {
        return res.status(400).json({ success: false, message: 'Invalid riskTag' });
      }
      item.riskTag = riskTag;
    }

    if (typeof isVisible === 'boolean') {
      item.isVisible = isVisible;
    }

    if (level === 'category' && navType !== undefined) {
      if (!['category', 'link'].includes(navType)) {
        return res.status(400).json({ success: false, message: 'Invalid navType' });
      }
      item.navType = navType;
    }

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('navTree');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'update',
      module: 'navigation',
      targetKey: String(item.key),
      summary: `Updated ${level} "${item.label}"`
    });

    res.status(200).json({
      success: true,
      message: 'Navigation item updated',
      item,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Reorder categories, sub-groups, or links
// @route   POST /api/admin/cms/nav/reorder
// @access  Private/Admin
exports.reorderNavItems = async (req, res, next) => {
  try {
    const { level, parentKey, subGroupKey, orderedKeys } = req.body || {};

    if (!['category', 'subgroup', 'link'].includes(level)) {
      return res.status(400).json({ success: false, message: 'level must be "category", "subgroup", or "link"' });
    }
    if (!Array.isArray(orderedKeys) || orderedKeys.length === 0) {
      return res.status(400).json({ success: false, message: 'orderedKeys array is required' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    let container;
    if (level === 'category') {
      container = siteConfig;
    } else if (level === 'subgroup') {
      const parentCat = siteConfig.navTree.find((c) => c.key === parentKey);
      if (!parentCat) return res.status(404).json({ success: false, message: 'Parent category not found' });
      container = parentCat;
    } else {
      const parentCat = siteConfig.navTree.find((c) => c.key === parentKey);
      if (!parentCat) return res.status(404).json({ success: false, message: 'Parent category not found' });
      const parentSg = parentCat.subGroups.find((sg) => sg.key === subGroupKey);
      if (!parentSg) return res.status(404).json({ success: false, message: 'Parent sub-group not found' });
      container = parentSg;
    }

    const listKey = level === 'category' ? 'navTree' : level === 'subgroup' ? 'subGroups' : 'links';
    const currentList = container[listKey] || [];
    const byKey = new Map(currentList.map((el) => [el.key, el]));
    const reordered = [];
    const seen = new Set();

    for (const k of orderedKeys) {
      if (byKey.has(k) && !seen.has(k)) {
        reordered.push(byKey.get(k));
        seen.add(k);
      }
    }
    for (const el of currentList) {
      if (!seen.has(el.key)) {
        reordered.push(el);
      }
    }

    reindexOrder(reordered);
    container[listKey] = reordered;

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('navTree');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'reorder',
      module: 'navigation',
      targetKey: String(level),
      summary: `Reordered ${level} items`
    });

    res.status(200).json({
      success: true,
      message: 'Navigation reordered',
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Safely delete a navigation item (requires confirmation for core or non-empty items)
// @route   DELETE /api/admin/cms/nav/item
// @access  Private/Admin
exports.deleteNavItem = async (req, res, next) => {
  try {
    const payload = { ...(req.query || {}), ...(req.body || {}) };
    const { level, key, parentKey, subGroupKey, confirmKey, confirm } = payload;

    if (!key) {
      return res.status(400).json({ success: false, message: 'key is required' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const { siblings, index, item } = resolveNavTarget(siteConfig, {
      level,
      key,
      parentKey,
      subGroupKey
    });

    const hasChildren =
      (Array.isArray(item.subGroups) && item.subGroups.length > 0) ||
      (Array.isArray(item.links) && item.links.length > 0);
    const isCore = item.isCustom !== true;
    const isConfirmed =
      confirmKey === key || confirm === true || String(confirm).toLowerCase() === 'true';

    if ((isCore || hasChildren) && !isConfirmed) {
      return res.status(400).json({
        success: false,
        message:
          'Deleting a core or non-empty navigation item requires confirmKey matching the item key. Consider toggling visibility off instead.'
      });
    }

    siblings.splice(index, 1);
    reindexOrder(siblings);

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('navTree');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'delete',
      module: 'navigation',
      targetKey: String(key),
      summary: `Deleted ${level} "${item.label}"`
    });

    res.status(200).json({
      success: true,
      message: 'Navigation item deleted',
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update homeSections, announcementBar, and footerControls
// @route   PATCH /api/admin/cms/sections
// @access  Private/Admin
exports.updateSectionsAndFooter = async (req, res, next) => {
  try {
    const { homeSections, announcementBar, footerControls } = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();

    if (homeSections !== undefined) {
      if (!Array.isArray(homeSections)) {
        return res.status(400).json({ success: false, message: 'homeSections must be an array' });
      }
      const existingByKey = new Map(
        (siteConfig.homeSections || []).map((s) => [s.key, s])
      );
      const nextSections = [];
      const seen = new Set();

      homeSections.forEach((entry, idx) => {
        if (!entry || !entry.key) return;
        const cleanKey = String(entry.key).trim();
        if (!cleanKey || seen.has(cleanKey)) return;
        seen.add(cleanKey);
        const existing = existingByKey.get(cleanKey);
        nextSections.push({
          key: cleanKey,
          label: String(entry.label || existing?.label || cleanKey).trim(),
          order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : idx + 1,
          isVisible:
            typeof entry.isVisible === 'boolean'
              ? entry.isVisible
              : existing?.isVisible !== false
        });
      });

      for (const existing of siteConfig.homeSections || []) {
        if (!seen.has(existing.key)) {
          nextSections.push({
            key: existing.key,
            label: existing.label,
            order: nextSections.length + 1,
            isVisible: existing.isVisible
          });
        }
      }

      nextSections.sort((a, b) => a.order - b.order);
      siteConfig.homeSections = nextSections;
    }

    if (announcementBar !== undefined) {
      if (!announcementBar || typeof announcementBar !== 'object') {
        return res.status(400).json({ success: false, message: 'announcementBar must be an object' });
      }
      if (
        announcementBar.href !== undefined &&
        !isSafeUrl(announcementBar.href, { allowEmpty: true })
      ) {
        return res.status(400).json({
          success: false,
          message: 'announcementBar.href must be a valid relative, http://, or https:// URL'
        });
      }
      if (!isSafeCssColor(announcementBar.bgColor) || !isSafeCssColor(announcementBar.textColor)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid color format in announcementBar'
        });
      }

      const current = siteConfig.announcementBar || {};
      const nextIsVisible =
        typeof announcementBar.isVisible === 'boolean'
          ? announcementBar.isVisible
          : Boolean(current.isVisible);

      siteConfig.announcementBar = {
        isVisible: nextIsVisible,
        text: announcementBar.text !== undefined ? String(announcementBar.text).trim() : current.text || '',
        href: announcementBar.href !== undefined ? String(announcementBar.href).trim() : current.href || '',
        bgColor:
          announcementBar.bgColor !== undefined
            ? String(announcementBar.bgColor).trim() || '#0f172a'
            : current.bgColor || '#0f172a',
        textColor:
          announcementBar.textColor !== undefined
            ? String(announcementBar.textColor).trim() || '#38bdf8'
            : current.textColor || '#38bdf8'
      };

      // Keep announcement_bar homeSection aligned unless caller explicitly supplied homeSections
      if (homeSections === undefined && typeof announcementBar.isVisible === 'boolean') {
        const annSection = (siteConfig.homeSections || []).find(
          (s) => s.key === 'announcement_bar'
        );
        if (annSection) {
          annSection.isVisible = announcementBar.isVisible;
        }
      }
    }

    if (footerControls !== undefined) {
      if (!footerControls || typeof footerControls !== 'object') {
        return res.status(400).json({ success: false, message: 'footerControls must be an object' });
      }
      const currentFooter = siteConfig.footerControls || {};
      let nextCustomLinks = currentFooter.customLinks || [];

      if (footerControls.customLinks !== undefined) {
        if (!Array.isArray(footerControls.customLinks)) {
          return res.status(400).json({ success: false, message: 'footerControls.customLinks must be an array' });
        }
        nextCustomLinks = [];
        for (let i = 0; i < footerControls.customLinks.length; i += 1) {
          const link = footerControls.customLinks[i];
          if (!link || !link.label || !String(link.label).trim()) {
            return res.status(400).json({ success: false, message: 'Every custom footer link must have a label' });
          }
          if (!link.href || !isSafeUrl(String(link.href), { allowEmpty: false })) {
            return res.status(400).json({
              success: false,
              message: `Invalid footer link URL for "${link.label}"`
            });
          }
          const linkKey = generateUniqueSiblingKey(link.key, link.label, nextCustomLinks);
          nextCustomLinks.push({
            key: linkKey,
            label: String(link.label).trim(),
            href: String(link.href).trim(),
            isVisible: typeof link.isVisible === 'boolean' ? link.isVisible : true,
            order: Number.isFinite(Number(link.order)) ? Number(link.order) : i + 1
          });
        }
        nextCustomLinks.sort((a, b) => a.order - b.order);
      }

      siteConfig.footerControls = {
        showPaymentBadges:
          typeof footerControls.showPaymentBadges === 'boolean'
            ? footerControls.showPaymentBadges
            : currentFooter.showPaymentBadges !== false,
        showSocialLinks:
          typeof footerControls.showSocialLinks === 'boolean'
            ? footerControls.showSocialLinks
            : currentFooter.showSocialLinks !== false,
        customLinks: nextCustomLinks
      };
    }

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('homeSections');
    siteConfig.markModified('announcementBar');
    siteConfig.markModified('footerControls');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'update',
      module: 'sections',
      targetKey: 'sections',
      summary: 'Updated storefront sections, announcement bar, or footer controls'
    });

    res.status(200).json({
      success: true,
      message: 'Storefront sections and footer updated',
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle/update a compliance keyword
// @route   PATCH /api/admin/cms/keyword
// @access  Private/Admin
exports.updateKeyword = async (req, res, next) => {
  try {
    const { keyword, enabled, note, riskTag } = req.body || {};
    const normalized = String(keyword || '').trim().toLowerCase();
    if (!normalized) {
      return res.status(400).json({ success: false, message: 'keyword is required' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const entry = (siteConfig.blockedKeywords || []).find(
      (k) => k.keyword === normalized
    );
    if (!entry) {
      return res.status(404).json({ success: false, message: 'Keyword not found' });
    }

    if (typeof enabled === 'boolean') {
      entry.enabled = enabled;
    } else if (enabled === 'true' || enabled === 'false') {
      entry.enabled = enabled === 'true';
    } else if (enabled === undefined && note === undefined && riskTag === undefined) {
      entry.enabled = !Boolean(entry.enabled);
    }

    if (note !== undefined) {
      entry.note = String(note || '').trim();
    }
    if (riskTag !== undefined) {
      if (!VALID_RISK_TAGS.has(riskTag)) {
        return res.status(400).json({ success: false, message: 'Invalid riskTag' });
      }
      entry.riskTag = riskTag;
    }

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('blockedKeywords');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'update',
      module: 'compliance',
      targetKey: String(entry.keyword),
      summary: `Keyword "${entry.keyword}" enabled=${entry.enabled}`
    });

    res.status(200).json({
      success: true,
      message: `Keyword "${entry.keyword}" ${entry.enabled ? 'enabled' : 'disabled'}`,
      keyword: entry,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Add a custom compliance keyword
// @route   POST /api/admin/cms/keyword
// @access  Private/Admin
exports.createKeyword = async (req, res, next) => {
  try {
    const {
      keyword,
      enabled = true,
      riskTag = 'restricted',
      note = ''
    } = req.body || {};

    const normalized = String(keyword || '').trim().toLowerCase();
    if (!normalized || normalized.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'keyword must be at least 2 characters'
      });
    }
    if (!VALID_RISK_TAGS.has(riskTag)) {
      return res.status(400).json({ success: false, message: 'Invalid riskTag' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const exists = (siteConfig.blockedKeywords || []).some(
      (k) => k.keyword === normalized
    );
    if (exists) {
      return res.status(400).json({
        success: false,
        message: `Keyword "${normalized}" already exists`
      });
    }

    const newEntry = {
      keyword: normalized,
      enabled: Boolean(enabled),
      riskTag,
      note: String(note || '').trim(),
      isCustom: true
    };
    siteConfig.blockedKeywords.push(newEntry);

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('blockedKeywords');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'create',
      module: 'compliance',
      targetKey: String(normalized),
      summary: `Added custom blocked keyword "${normalized}"`
    });

    res.status(201).json({
      success: true,
      message: `Custom keyword "${normalized}" added`,
      keyword: newEntry,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete a custom compliance keyword (built-in keywords cannot be deleted)
// @route   DELETE /api/admin/cms/keyword
// @access  Private/Admin
exports.deleteKeyword = async (req, res, next) => {
  try {
    const rawKeyword =
      req.params?.keyword || req.body?.keyword || req.query?.keyword || '';
    const normalized = String(rawKeyword).trim().toLowerCase();
    if (!normalized) {
      return res.status(400).json({ success: false, message: 'keyword is required' });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const idx = (siteConfig.blockedKeywords || []).findIndex(
      (k) => k.keyword === normalized
    );
    if (idx === -1) {
      return res.status(404).json({ success: false, message: 'Keyword not found' });
    }

    if (siteConfig.blockedKeywords[idx].isCustom !== true) {
      return res.status(400).json({
        success: false,
        message: 'Built-in compliance keywords cannot be deleted; disable them instead'
      });
    }

    siteConfig.blockedKeywords.splice(idx, 1);
    bumpConfigVersion(siteConfig);
    siteConfig.markModified('blockedKeywords');
    await siteConfig.save();
    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'delete',
      module: 'compliance',
      targetKey: String(normalized),
      summary: `Deleted custom blocked keyword "${normalized}"`
    });

    res.status(200).json({
      success: true,
      message: `Custom keyword "${normalized}" deleted`,
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    One-click Safe Mode preset (hides restricted & ads_sensitive nav/banners/blogs & enables core keywords)
// @route   POST /api/admin/cms/safe-mode
// @access  Private/Admin
exports.activateSafeMode = async (req, res, next) => {
  try {
    const [siteConfig] = await Promise.all([
      ensureSiteConfigSeeded(),
      ensureBannersSeeded(),
      ensureBlogsSeeded()
    ]);

    let hiddenNavCount = 0;
    const isSensitiveTag = (tag) => tag === 'restricted' || tag === 'ads_sensitive';

    for (const cat of siteConfig.navTree || []) {
      if (isSensitiveTag(cat.riskTag)) {
        cat.isVisible = false;
        hiddenNavCount += 1;
      }
      for (const sg of cat.subGroups || []) {
        if (isSensitiveTag(sg.riskTag)) {
          sg.isVisible = false;
          hiddenNavCount += 1;
        }
        for (const link of sg.links || []) {
          if (isSensitiveTag(link.riskTag)) {
            link.isVisible = false;
            hiddenNavCount += 1;
          }
        }
      }
    }

    const coreKeywordSet = new Set(getCoreEnabledKeywords().map((k) => k.keyword));
    let enabledKeywordsCount = 0;
    for (const entry of siteConfig.blockedKeywords || []) {
      if (coreKeywordSet.has(entry.keyword)) {
        entry.enabled = true;
        enabledKeywordsCount += 1;
      }
    }

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('navTree');
    siteConfig.markModified('blockedKeywords');

    const [bannerResult, blogResult] = await Promise.all([
      Banner.updateMany(
        { riskTag: { $in: ['restricted', 'ads_sensitive'] } },
        { $set: { isVisible: false } }
      ),
      BlogPost.updateMany(
        { riskTag: { $in: ['restricted', 'ads_sensitive'] } },
        { $set: { isVisible: false } }
      ),
      siteConfig.save()
    ]);

    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'safe_mode',
      module: 'compliance',
      targetKey: 'safeMode',
      summary: `Activated Safe Mode (hiddenNav=${hiddenNavCount}, keywords=${enabledKeywordsCount})`
    });

    res.status(200).json({
      success: true,
      message: 'Safe Mode activated: all restricted and ads-sensitive content hidden',
      summary: {
        hiddenNavNodes: hiddenNavCount,
        enabledCoreKeywords: enabledKeywordsCount,
        hiddenBanners: bannerResult?.modifiedCount || 0,
        hiddenBlogs: blogResult?.modifiedCount || 0
      },
      siteConfig
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Show All / Restore Original Store (opposite of Safe Mode)
// @route   POST /api/admin/cms/show-all
// @access  Private/Admin
exports.showAllStorefront = async (req, res, next) => {
  try {
    const [siteConfig] = await Promise.all([
      ensureSiteConfigSeeded(),
      ensureBannersSeeded(),
      ensureBlogsSeeded()
    ]);

    let restoredNavCount = 0;
    for (const cat of siteConfig.navTree || []) {
      if (cat.isVisible !== true) {
        cat.isVisible = true;
        restoredNavCount += 1;
      }
      for (const sg of cat.subGroups || []) {
        if (sg.isVisible !== true) {
          sg.isVisible = true;
          restoredNavCount += 1;
        }
        for (const link of sg.links || []) {
          if (link.isVisible !== true) {
            link.isVisible = true;
            restoredNavCount += 1;
          }
        }
      }
    }

    let restoredSectionsCount = 0;
    for (const section of siteConfig.homeSections || []) {
      if (section && section.isVisible !== true) {
        section.isVisible = true;
        restoredSectionsCount += 1;
      }
    }

    let restoredBadgesCount = 0;
    for (const badge of siteConfig.trustBadges || []) {
      if (badge && badge.isVisible !== true) {
        badge.isVisible = true;
        restoredBadgesCount += 1;
      }
    }

    let disabledKeywordsCount = 0;
    for (const entry of siteConfig.blockedKeywords || []) {
      if (entry && entry.enabled !== false) {
        entry.enabled = false;
        disabledKeywordsCount += 1;
      }
    }

    const currentRewardBanner = withSiteConfigDefaults(siteConfig).rewardAdBanner;
    const restoredRewardAdBanner =
      currentRewardBanner.isVisible !== true ||
      currentRewardBanner.showOnWeb !== true ||
      currentRewardBanner.showOnApp !== true;
    currentRewardBanner.isVisible = true;
    currentRewardBanner.showOnWeb = true;
    currentRewardBanner.showOnApp = true;
    siteConfig.rewardAdBanner = currentRewardBanner;

    bumpConfigVersion(siteConfig);
    siteConfig.markModified('navTree');
    siteConfig.markModified('homeSections');
    siteConfig.markModified('trustBadges');
    siteConfig.markModified('blockedKeywords');
    siteConfig.markModified('rewardAdBanner');

    const [bannerResult, blogResult] = await Promise.all([
      Banner.updateMany({}, { $set: { isVisible: true } }),
      BlogPost.updateMany(
        { riskTag: { $in: ['restricted', 'ads_sensitive'] } },
        { $set: { isVisible: true } }
      ),
      siteConfig.save()
    ]);

    invalidateVisibilityCache();
    await logAdminAction(req, {
      action: 'show_all',
      module: 'compliance',
      targetKey: 'showAll',
      summary: `Restored full original store visibility (nav=${restoredNavCount}, keywordsDisabled=${disabledKeywordsCount}, banners=${bannerResult?.modifiedCount || 0}, rewardAd=${restoredRewardAdBanner})`
    });

    res.status(200).json({
      success: true,
      message: 'Show All applied: all navigation items, banners, trust badges, sections restored and keywords disabled',
      summary: {
        restoredNavNodes: restoredNavCount,
        restoredHomeSections: restoredSectionsCount,
        restoredTrustBadges: restoredBadgesCount,
        disabledBlockedKeywords: disabledKeywordsCount,
        restoredBanners: bannerResult?.modifiedCount || 0,
        restoredBlogs: blogResult?.modifiedCount || 0,
        restoredRewardAdBanner
      },
      siteConfig: withSiteConfigDefaults(siteConfig)
    });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// Banners CRUD
// ============================================================================

function validateBannerPayload(body, { isUpdate = false, existingPlacement = 'hero_slider' } = {}) {
  const errors = [];
  if (!isUpdate && (!body.title || !String(body.title).trim())) {
    errors.push('title is required');
  }
  const effectivePlacement = body.placement || existingPlacement || 'hero_slider';
  const requireImage = effectivePlacement === 'hero_slider';
  if (!isUpdate && requireImage && (!body.imageUrl || !String(body.imageUrl).trim())) {
    errors.push('imageUrl is required');
  }
  if (body.imageUrl !== undefined) {
    const trimmedImg = String(body.imageUrl).trim();
    if (requireImage && !trimmedImg) {
      errors.push('imageUrl is required');
    } else if (!isSafeUrl(trimmedImg, { allowEmpty: !requireImage })) {
      errors.push('imageUrl must be a valid relative, http://, or https:// URL');
    }
  }
  if (
    body.mobileImageUrl !== undefined &&
    !isSafeUrl(String(body.mobileImageUrl), { allowEmpty: true })
  ) {
    errors.push('mobileImageUrl must be a valid relative, http://, or https:// URL');
  }
  if (body.ctaHref !== undefined && !isSafeUrl(String(body.ctaHref), { allowEmpty: true })) {
    errors.push('ctaHref must be a valid relative, http://, or https:// URL');
  }
  if (body.placement !== undefined && !VALID_BANNER_PLACEMENTS.has(body.placement)) {
    errors.push('Invalid banner placement');
  }
  if (body.riskTag !== undefined && !VALID_RISK_TAGS.has(body.riskTag)) {
    errors.push('Invalid riskTag');
  }

  let startAt = undefined;
  let endAt = undefined;
  if (body.startAt !== undefined) {
    if (body.startAt === null || body.startAt === '') startAt = null;
    else {
      const d = new Date(body.startAt);
      if (Number.isNaN(d.getTime())) errors.push('Invalid startAt date');
      else startAt = d;
    }
  }
  if (body.endAt !== undefined) {
    if (body.endAt === null || body.endAt === '') endAt = null;
    else {
      const d = new Date(body.endAt);
      if (Number.isNaN(d.getTime())) errors.push('Invalid endAt date');
      else endAt = d;
    }
  }
  if (startAt && endAt && endAt < startAt) {
    errors.push('endAt must be after startAt');
  }

  return { errors, startAt, endAt };
}

exports.getAdminBanners = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    await ensureBannersSeeded();
    const banners = await Banner.find({}).sort({ placement: 1, order: 1, createdAt: 1 }).lean();
    res.status(200).json({ success: true, count: banners.length, banners });
  } catch (error) {
    next(error);
  }
};

exports.createBanner = async (req, res, next) => {
  try {
    const body = req.body || {};
    const { errors, startAt, endAt } = validateBannerPayload(body, { isUpdate: false });
    if (errors.length > 0) {
      return res.status(400).json({ success: false, message: errors.join('; ') });
    }

    const placement = body.placement || 'hero_slider';
    const order =
      body.order !== undefined
        ? Number(body.order)
        : (await Banner.countDocuments({ placement })) + 1;

    const banner = await Banner.create({
      title: String(body.title).trim(),
      subtitle: String(body.subtitle || '').trim(),
      badgeText: String(body.badgeText || '').trim(),
      ctaText: String(body.ctaText || '').trim(),
      ctaHref: String(body.ctaHref || '').trim(),
      imageUrl: String(body.imageUrl || '').trim(),
      mobileImageUrl: String(body.mobileImageUrl || '').trim(),
      placement,
      categoryScope: String(body.categoryScope || '').trim(),
      order: Number.isFinite(order) ? order : 1,
      isVisible: typeof body.isVisible === 'boolean' ? body.isVisible : true,
      riskTag: body.riskTag || 'standard',
      startAt: startAt ?? null,
      endAt: endAt ?? null,
      bgGradient: String(body.bgGradient || '').trim()
    });

    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'create',
      module: 'banners',
      targetKey: String(banner._id),
      summary: `Created banner "${banner.title}"`
    });
    res.status(201).json({ success: true, message: 'Banner created', banner });
  } catch (error) {
    next(error);
  }
};

exports.updateBanner = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Banner not found' });
    }
    const existing = await Banner.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Banner not found' });
    }

    const body = req.body || {};
    const { errors, startAt, endAt } = validateBannerPayload(body, {
      isUpdate: true,
      existingPlacement: existing.placement
    });
    if (errors.length > 0) {
      return res.status(400).json({ success: false, message: errors.join('; ') });
    }

    const effectiveStart = startAt !== undefined ? startAt : existing.startAt;
    const effectiveEnd = endAt !== undefined ? endAt : existing.endAt;
    if (effectiveStart && effectiveEnd && effectiveEnd < effectiveStart) {
      return res.status(400).json({ success: false, message: 'endAt must be after startAt' });
    }

    const fields = [
      'title',
      'subtitle',
      'badgeText',
      'ctaText',
      'ctaHref',
      'imageUrl',
      'mobileImageUrl',
      'placement',
      'categoryScope',
      'riskTag',
      'bgGradient'
    ];
    for (const f of fields) {
      if (body[f] !== undefined) existing[f] = String(body[f]).trim();
    }
    if (body.order !== undefined && Number.isFinite(Number(body.order))) {
      existing.order = Number(body.order);
    }
    if (typeof body.isVisible === 'boolean') {
      existing.isVisible = body.isVisible;
    }
    if (startAt !== undefined) existing.startAt = startAt;
    if (endAt !== undefined) existing.endAt = endAt;

    await existing.save();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'update',
      module: 'banners',
      targetKey: String(existing._id),
      summary: `Updated banner "${existing.title}"`
    });

    res.status(200).json({ success: true, message: 'Banner updated', banner: existing });
  } catch (error) {
    next(error);
  }
};

exports.toggleBannerVisibility = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Banner not found' });
    }
    const banner = await Banner.findById(req.params.id);
    if (!banner) {
      return res.status(404).json({ success: false, message: 'Banner not found' });
    }

    const rawFlag = req.body?.isVisible;
    if (typeof rawFlag === 'boolean') {
      banner.isVisible = rawFlag;
    } else if (rawFlag === 'true' || rawFlag === 'false') {
      banner.isVisible = rawFlag === 'true';
    } else {
      banner.isVisible = !Boolean(banner.isVisible);
    }

    await banner.save();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'toggle_visibility',
      module: 'banners',
      targetKey: String(banner._id),
      summary: `Banner "${banner.title}" visible=${banner.isVisible}`
    });

    res.status(200).json({
      success: true,
      message: `Banner is now ${banner.isVisible ? 'visible' : 'hidden'}`,
      banner
    });
  } catch (error) {
    next(error);
  }
};

exports.reorderBanners = async (req, res, next) => {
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
        message: 'orderedIds or items array with valid banner IDs is required'
      });
    }

    await Banner.bulkWrite(
      updates.map((u) => ({
        updateOne: {
          filter: { _id: u.id },
          update: { $set: { order: u.order } }
        }
      }))
    );

    await bumpGlobalConfigVersion();
    const banners = await Banner.find({}).sort({ placement: 1, order: 1, createdAt: 1 }).lean();
    await logAdminAction(req, {
      action: 'reorder',
      module: 'banners',
      targetKey: 'banners',
      summary: `Reordered ${updates.length} banner(s)`
    });
    res.status(200).json({ success: true, message: 'Banners reordered', banners });
  } catch (error) {
    next(error);
  }
};

exports.deleteBanner = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Banner not found' });
    }
    const banner = await Banner.findById(req.params.id);
    if (!banner) {
      return res.status(404).json({ success: false, message: 'Banner not found' });
    }
    await banner.deleteOne();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'delete',
      module: 'banners',
      targetKey: String(req.params.id),
      summary: `Deleted banner "${banner.title}"`
    });
    res.status(200).json({ success: true, message: 'Banner deleted' });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// Blogs CRUD
// ============================================================================

async function resolveUniqueBlogSlug(rawSlug, title, excludeId = null) {
  const base = slugify(rawSlug || title);
  if (!base) {
    throw createHttpError(400, 'A valid title or slug is required');
  }
  const explicit = Boolean(rawSlug && String(rawSlug).trim());
  const filter = (candidate) => {
    const q = { slug: candidate };
    if (excludeId) q._id = { $ne: excludeId };
    return q;
  };

  if (explicit) {
    const conflict = await BlogPost.findOne(filter(base)).select('_id').lean();
    if (conflict) {
      throw createHttpError(400, `Blog slug "${base}" already exists`);
    }
    return base;
  }

  let candidate = base;
  let counter = 2;
  while (await BlogPost.findOne(filter(candidate)).select('_id').lean()) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

exports.getAdminBlogs = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    await ensureBlogsSeeded();
    const blogs = await BlogPost.find({}).sort({ order: 1, createdAt: -1 }).lean();
    res.status(200).json({ success: true, count: blogs.length, blogs });
  } catch (error) {
    next(error);
  }
};

exports.createBlog = async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.title || !String(body.title).trim()) {
      return res.status(400).json({ success: false, message: 'title is required' });
    }
    if (!body.category || !String(body.category).trim()) {
      return res.status(400).json({ success: false, message: 'category is required' });
    }
    if (body.coverImage !== undefined && !isSafeUrl(String(body.coverImage), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid coverImage URL' });
    }
    if (body.staticHref !== undefined && !isSafeUrl(String(body.staticHref), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid staticHref URL' });
    }
    if (body.contentType !== undefined && !VALID_BLOG_TYPES.has(body.contentType)) {
      return res.status(400).json({ success: false, message: 'Invalid contentType' });
    }
    if (body.riskTag !== undefined && !VALID_RISK_TAGS.has(body.riskTag)) {
      return res.status(400).json({ success: false, message: 'Invalid riskTag' });
    }

    const slug = await resolveUniqueBlogSlug(body.slug, body.title);
    const order =
      body.order !== undefined && Number.isFinite(Number(body.order))
        ? Number(body.order)
        : (await BlogPost.countDocuments()) + 1;

    const tags = Array.isArray(body.tags)
      ? body.tags.map((t) => String(t).trim()).filter(Boolean)
      : typeof body.tags === 'string'
        ? body.tags.split(',').map((t) => t.trim()).filter(Boolean)
        : [];

    const blog = await BlogPost.create({
      title: String(body.title).trim(),
      slug,
      category: String(body.category).trim(),
      author: String(body.author || 'ZionBazaar Editorial').trim(),
      readTime: String(body.readTime || '4 min read').trim(),
      coverImage: String(body.coverImage || '').trim(),
      summary: String(body.summary || '').trim(),
      contentHtml: sanitizeHtml(body.contentHtml || ''),
      contentType: body.contentType || 'dynamic',
      staticHref: String(body.staticHref || '').trim(),
      order,
      isVisible: typeof body.isVisible === 'boolean' ? body.isVisible : true,
      isFeatured: Boolean(body.isFeatured),
      tags,
      riskTag: body.riskTag || 'standard'
    });

    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'create',
      module: 'blogs',
      targetKey: String(blog._id),
      summary: `Created blog "${blog.title}"`
    });
    res.status(201).json({ success: true, message: 'Blog post created', blog });
  } catch (error) {
    next(error);
  }
};

exports.updateBlog = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }
    const existing = await BlogPost.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }

    const body = req.body || {};
    if (body.coverImage !== undefined && !isSafeUrl(String(body.coverImage), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid coverImage URL' });
    }
    if (body.staticHref !== undefined && !isSafeUrl(String(body.staticHref), { allowEmpty: true })) {
      return res.status(400).json({ success: false, message: 'Invalid staticHref URL' });
    }
    if (body.contentType !== undefined && !VALID_BLOG_TYPES.has(body.contentType)) {
      return res.status(400).json({ success: false, message: 'Invalid contentType' });
    }
    if (body.riskTag !== undefined && !VALID_RISK_TAGS.has(body.riskTag)) {
      return res.status(400).json({ success: false, message: 'Invalid riskTag' });
    }

    if (body.slug !== undefined && String(body.slug).trim() !== existing.slug) {
      existing.slug = await resolveUniqueBlogSlug(body.slug, body.title || existing.title, existing._id);
    }

    const stringFields = ['title', 'category', 'author', 'readTime', 'coverImage', 'summary', 'contentType', 'staticHref', 'riskTag'];
    for (const f of stringFields) {
      if (body[f] !== undefined) existing[f] = String(body[f]).trim();
    }
    if (body.contentHtml !== undefined) {
      existing.contentHtml = sanitizeHtml(body.contentHtml);
    }
    if (body.order !== undefined && Number.isFinite(Number(body.order))) {
      existing.order = Number(body.order);
    }
    if (typeof body.isVisible === 'boolean') {
      existing.isVisible = body.isVisible;
    }
    if (typeof body.isFeatured === 'boolean') {
      existing.isFeatured = body.isFeatured;
    }
    if (body.tags !== undefined) {
      existing.tags = Array.isArray(body.tags)
        ? body.tags.map((t) => String(t).trim()).filter(Boolean)
        : typeof body.tags === 'string'
          ? body.tags.split(',').map((t) => t.trim()).filter(Boolean)
          : [];
    }

    await existing.save();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'update',
      module: 'blogs',
      targetKey: String(existing._id),
      summary: `Updated blog "${existing.title}"`
    });

    res.status(200).json({ success: true, message: 'Blog post updated', blog: existing });
  } catch (error) {
    next(error);
  }
};

exports.toggleBlogVisibility = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }
    const blog = await BlogPost.findById(req.params.id);
    if (!blog) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }

    const rawFlag = req.body?.isVisible;
    if (typeof rawFlag === 'boolean') {
      blog.isVisible = rawFlag;
    } else if (rawFlag === 'true' || rawFlag === 'false') {
      blog.isVisible = rawFlag === 'true';
    } else {
      blog.isVisible = !Boolean(blog.isVisible);
    }

    await blog.save();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'toggle_visibility',
      module: 'blogs',
      targetKey: String(blog._id),
      summary: `Blog "${blog.title}" visible=${blog.isVisible}`
    });

    res.status(200).json({
      success: true,
      message: `Blog post is now ${blog.isVisible ? 'published' : 'hidden'}`,
      blog
    });
  } catch (error) {
    next(error);
  }
};

exports.deleteBlog = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }
    const blog = await BlogPost.findById(req.params.id);
    if (!blog) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }
    await blog.deleteOne();
    await bumpGlobalConfigVersion();
    await logAdminAction(req, {
      action: 'delete',
      module: 'blogs',
      targetKey: String(req.params.id),
      summary: `Deleted blog "${blog.title}"`
    });
    res.status(200).json({ success: true, message: 'Blog post deleted' });
  } catch (error) {
    next(error);
  }
};
