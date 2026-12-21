const SiteConfig = require('../models/SiteConfig');
const Banner = require('../models/Banner');
const BlogPost = require('../models/BlogPost');
const FaqItem = require('../models/FaqItem');
const Settings = require('../models/Settings');
const {
  getDefaultSiteConfigDoc,
  getDefaultBanners,
  getDefaultBlogPosts,
  getDefaultFaqs
} = require('./cmsDefaults');

const PHASE15_CONFIG_KEYS = [
  'storeIdentity',
  'popupOffer',
  'flashSale',
  'maintenanceMode',
  'checkoutRules',
  'shippingEngine',
  'trustBadges',
  'featuredConfig',
  'seoMeta',
  'appBanner'
];

let siteConfigSeedPromise = null;
let bannersSeedPromise = null;
let blogsSeedPromise = null;
let faqsSeedPromise = null;

async function readSyncedShippingThreshold() {
  try {
    const settings = await Settings.findOne().select('freeShippingThreshold').lean();
    if (settings && Number.isFinite(Number(settings.freeShippingThreshold))) {
      return Math.max(0, Number(settings.freeShippingThreshold));
    }
  } catch (_) {
    // Non-fatal if Settings isn't available yet
  }
  return null;
}

async function migratePhase15FieldsIfNeeded() {
  const rawExisting = await SiteConfig.findOne({ key: 'default' }).lean();
  if (!rawExisting) return null;

  const missingKeys = PHASE15_CONFIG_KEYS.filter((k) => rawExisting[k] === undefined);
  if (missingKeys.length === 0) {
    return null;
  }

  const defaults = getDefaultSiteConfigDoc();
  const patch = {};
  for (const k of missingKeys) {
    patch[k] = defaults[k];
  }

  if (patch.checkoutRules) {
    const syncedThreshold = await readSyncedShippingThreshold();
    if (syncedThreshold !== null) {
      patch.checkoutRules.freeShippingThreshold = syncedThreshold;
    }
  }

  return SiteConfig.findOneAndUpdate(
    { key: 'default' },
    { $set: patch },
    { new: true }
  );
}

async function ensureSiteConfigSeeded() {
  const existing = await SiteConfig.findOne({ key: 'default' });
  if (existing) {
    const migrated = await migratePhase15FieldsIfNeeded();
    return migrated || existing;
  }

  if (!siteConfigSeedPromise) {
    siteConfigSeedPromise = (async () => {
      const defaultDoc = getDefaultSiteConfigDoc();
      const syncedThreshold = await readSyncedShippingThreshold();
      if (syncedThreshold !== null) {
        defaultDoc.checkoutRules.freeShippingThreshold = syncedThreshold;
      }

      const seeded = await SiteConfig.findOneAndUpdate(
        { key: 'default' },
        { $setOnInsert: defaultDoc },
        { upsert: true, new: true }
      );
      const migrated = await migratePhase15FieldsIfNeeded();
      return migrated || seeded;
    })().finally(() => {
      siteConfigSeedPromise = null;
    });
  }

  return siteConfigSeedPromise;
}

async function ensureBannersSeeded() {
  const count = await Banner.countDocuments();
  if (count > 0) return;

  if (!bannersSeedPromise) {
    bannersSeedPromise = (async () => {
      const recheck = await Banner.countDocuments();
      if (recheck === 0) {
        await Banner.insertMany(getDefaultBanners());
      }
    })().finally(() => {
      bannersSeedPromise = null;
    });
  }

  await bannersSeedPromise;
}

async function ensureBlogsSeeded() {
  const count = await BlogPost.countDocuments();
  if (count > 0) return;

  if (!blogsSeedPromise) {
    blogsSeedPromise = (async () => {
      const recheck = await BlogPost.countDocuments();
      if (recheck === 0) {
        try {
          await BlogPost.insertMany(getDefaultBlogPosts(), { ordered: false });
        } catch (err) {
          if (err?.code !== 11000) throw err;
        }
      }
    })().finally(() => {
      blogsSeedPromise = null;
    });
  }

  await blogsSeedPromise;
}

async function ensureFaqsSeeded() {
  const count = await FaqItem.countDocuments();
  if (count > 0) return;

  if (!faqsSeedPromise) {
    faqsSeedPromise = (async () => {
      const recheck = await FaqItem.countDocuments();
      if (recheck === 0) {
        await FaqItem.insertMany(getDefaultFaqs());
      }
    })().finally(() => {
      faqsSeedPromise = null;
    });
  }

  await faqsSeedPromise;
}

module.exports = {
  ensureSiteConfigSeeded,
  ensureBannersSeeded,
  ensureBlogsSeeded,
  ensureFaqsSeeded
};
