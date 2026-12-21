const SiteConfig = require('../models/SiteConfig');
const { ensureSiteConfigSeeded } = require('./cmsSeeder');
const responseCache = require('./responseCache');

const CACHE_TTL_MS = 15 * 1000;

let cachedCompliance = null;
let cacheGeneration = 0;

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function invalidateVisibilityCache() {
  cachedCompliance = null;
  cacheGeneration += 1;
  responseCache.invalidateAllStorefrontCaches();
  try {
    const engine = require('./shippingEngine');
    if (engine && typeof engine.invalidateQuoteCache === 'function') {
      engine.invalidateQuoteCache();
    }
  } catch (_) {}
}

function collectMatchCategoriesFromSubGroups(subGroups = [], hiddenCategoriesSet) {
  for (const sg of subGroups) {
    if (sg?.matchCategory && String(sg.matchCategory).trim()) {
      hiddenCategoriesSet.add(String(sg.matchCategory).trim());
    }
    for (const link of sg?.links || []) {
      if (link?.matchCategory && String(link.matchCategory).trim()) {
        hiddenCategoriesSet.add(String(link.matchCategory).trim());
      }
    }
  }
}

function extractComplianceRules(siteConfig) {
  const hiddenCategoriesMap = new Map();
  const addHiddenCat = (val) => {
    const trimmed = String(val || '').trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (!hiddenCategoriesMap.has(lower)) {
      hiddenCategoriesMap.set(lower, trimmed);
    }
  };

  const navTree = Array.isArray(siteConfig?.navTree) ? siteConfig.navTree : [];
  for (const cat of navTree) {
    if (!cat) continue;
    if (cat.isVisible === false) {
      addHiddenCat(cat.matchCategory);
      const subHiddenSet = new Set();
      collectMatchCategoriesFromSubGroups(cat.subGroups, subHiddenSet);
      subHiddenSet.forEach(addHiddenCat);
      continue;
    }

    for (const sg of cat.subGroups || []) {
      if (!sg) continue;
      if (sg.isVisible === false) {
        addHiddenCat(sg.matchCategory);
        for (const link of sg.links || []) {
          addHiddenCat(link?.matchCategory);
        }
        continue;
      }

      for (const link of sg.links || []) {
        if (link && link.isVisible === false) {
          addHiddenCat(link.matchCategory);
        }
      }
    }
  }

  const enabledKeywordsSet = new Set();
  const blockedKeywords = Array.isArray(siteConfig?.blockedKeywords)
    ? siteConfig.blockedKeywords
    : [];
  for (const entry of blockedKeywords) {
    if (entry && entry.enabled === true && entry.keyword) {
      const normalized = String(entry.keyword).trim().toLowerCase();
      if (normalized) enabledKeywordsSet.add(normalized);
    }
  }

  return {
    hiddenCategories: Array.from(hiddenCategoriesMap.values()),
    enabledKeywords: Array.from(enabledKeywordsSet)
  };
}

function buildVisibilityFilterFromConfig(siteConfig, { includeInactive = false } = {}) {
  const filter = includeInactive
    ? { isHidden: { $ne: true } }
    : { isActive: { $ne: false }, isHidden: { $ne: true } };

  const { hiddenCategories, enabledKeywords } = extractComplianceRules(siteConfig);
  const exclusions = [];

  if (hiddenCategories.length > 0) {
    const catPattern = hiddenCategories
      .map((cat) => `\\s*${escapeRegex(cat)}\\s*`)
      .join('|');
    exclusions.push({
      category: { $regex: `^(?:${catPattern})$`, $options: 'i' }
    });
  }

  if (enabledKeywords.length > 0) {
    const kwPattern = enabledKeywords.map((kw) => escapeRegex(kw)).join('|');
    const kwRegex = { $regex: kwPattern, $options: 'i' };
    exclusions.push(
      { name: kwRegex },
      { description: kwRegex },
      { category: kwRegex },
      { brand: kwRegex },
      { tags: kwRegex }
    );
  }

  if (exclusions.length > 0) {
    filter.$nor = exclusions;
  }

  return filter;
}

async function getCachedComplianceState({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedCompliance &&
    now - cachedCompliance.cachedAt < CACHE_TTL_MS
  ) {
    return cachedCompliance;
  }

  const startGeneration = cacheGeneration;
  let siteConfig = await SiteConfig.findOne({ key: 'default' }).lean();
  if (!siteConfig) {
    const seeded = await ensureSiteConfigSeeded();
    siteConfig = typeof seeded?.toObject === 'function' ? seeded.toObject() : seeded;
  }

  const rules = extractComplianceRules(siteConfig);
  const hiddenCategoryRegex =
    rules.hiddenCategories.length > 0
      ? new RegExp(
          `^(?:${rules.hiddenCategories.map((c) => `\\s*${escapeRegex(c)}\\s*`).join('|')})$`,
          'i'
        )
      : null;
  const keywordRegex =
    rules.enabledKeywords.length > 0
      ? new RegExp(rules.enabledKeywords.map((k) => escapeRegex(k)).join('|'), 'i')
      : null;

  const state = {
    siteConfig,
    ...rules,
    hiddenCategoryRegex,
    keywordRegex,
    cachedAt: Date.now()
  };

  if (cacheGeneration === startGeneration) {
    cachedCompliance = state;
  }

  return state;
}

async function buildVisibilityProductFilter(options = {}) {
  const state = await getCachedComplianceState({
    forceRefresh: Boolean(options.forceRefresh)
  });
  return buildVisibilityFilterFromConfig(state.siteConfig, options);
}

function isProductAllowedByConfig(product, siteConfig, { includeInactive = false } = {}) {
  if (!product) return false;
  if (product.isHidden === true) return false;
  if (!includeInactive && product.isActive === false) return false;

  const { hiddenCategories, enabledKeywords } = extractComplianceRules(siteConfig);

  if (hiddenCategories.length > 0) {
    const hiddenCatRegex = new RegExp(
      `^(?:${hiddenCategories.map((c) => `\\s*${escapeRegex(c)}\\s*`).join('|')})$`,
      'i'
    );
    if (hiddenCatRegex.test(String(product.category || ''))) {
      return false;
    }
  }

  if (enabledKeywords.length > 0) {
    const kwRegex = new RegExp(enabledKeywords.map((k) => escapeRegex(k)).join('|'), 'i');
    const fields = [
      product.name,
      product.description,
      product.category,
      product.brand,
      ...(Array.isArray(product.tags) ? product.tags : [])
    ];
    for (const val of fields) {
      if (val && kwRegex.test(String(val))) {
        return false;
      }
    }
  }

  return true;
}

async function isProductPubliclyVisible(product, options = {}) {
  if (!product) return false;
  if (product.isHidden === true) return false;
  if (!options.includeInactive && product.isActive === false) return false;

  const state = await getCachedComplianceState();

  if (state.hiddenCategoryRegex && state.hiddenCategoryRegex.test(String(product.category || ''))) {
    return false;
  }

  if (state.keywordRegex) {
    const fields = [
      product.name,
      product.description,
      product.category,
      product.brand,
      ...(Array.isArray(product.tags) ? product.tags : [])
    ];
    for (const val of fields) {
      if (val && state.keywordRegex.test(String(val))) {
        return false;
      }
    }
  }

  return true;
}

module.exports = {
  CACHE_TTL_MS,
  escapeRegex,
  invalidateVisibilityCache,
  extractComplianceRules,
  buildVisibilityFilterFromConfig,
  buildVisibilityProductFilter,
  isProductAllowedByConfig,
  isProductPubliclyVisible,
  getCachedComplianceState
};
