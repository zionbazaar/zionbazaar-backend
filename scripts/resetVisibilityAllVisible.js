/**
 * One-time safe migration utility to reset CMS visibility on existing databases
 * so all categories, sub-groups, links, home sections, trust badges, and banners
 * start visible (`isVisible: true`) and all compliance blockedKeywords start
 * disabled (`enabled: false`).
 *
 * Does NOT delete any products, orders, users, or custom entries.
 *
 * Usage:
 *   node backend/scripts/resetVisibilityAllVisible.js
 */
const path = require('path');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const connectDB = require('../config/db');
const SiteConfig = require('../models/SiteConfig');
const Banner = require('../models/Banner');
const BlogPost = require('../models/BlogPost');
const {
  ensureSiteConfigSeeded,
  ensureBannersSeeded,
  ensureBlogsSeeded
} = require('../utils/cmsSeeder');

async function resetVisibilityAllVisible() {
  await connectDB();

  const [siteConfig] = await Promise.all([
    ensureSiteConfigSeeded(),
    ensureBannersSeeded(),
    ensureBlogsSeeded()
  ]);

  let updatedNavNodes = 0;
  for (const cat of siteConfig.navTree || []) {
    if (cat.isVisible !== true) {
      cat.isVisible = true;
      updatedNavNodes += 1;
    }
    for (const sg of cat.subGroups || []) {
      if (sg.isVisible !== true) {
        sg.isVisible = true;
        updatedNavNodes += 1;
      }
      for (const link of sg.links || []) {
        if (link.isVisible !== true) {
          link.isVisible = true;
          updatedNavNodes += 1;
        }
      }
    }
  }

  let updatedSections = 0;
  for (const section of siteConfig.homeSections || []) {
    if (section && section.isVisible !== true) {
      section.isVisible = true;
      updatedSections += 1;
    }
  }

  let updatedTrustBadges = 0;
  for (const badge of siteConfig.trustBadges || []) {
    if (badge && badge.isVisible !== true) {
      badge.isVisible = true;
      updatedTrustBadges += 1;
    }
  }

  let disabledKeywords = 0;
  for (const kw of siteConfig.blockedKeywords || []) {
    if (kw && kw.enabled !== false) {
      kw.enabled = false;
      disabledKeywords += 1;
    }
  }

  siteConfig.configVersion = Number(siteConfig.configVersion || 1) + 1;
  siteConfig.markModified('navTree');
  siteConfig.markModified('homeSections');
  siteConfig.markModified('trustBadges');
  siteConfig.markModified('blockedKeywords');

  const [bannerResult, blogResult] = await Promise.all([
    Banner.updateMany({}, { $set: { isVisible: true } }),
    BlogPost.updateMany(
      { riskTag: { $in: ['restricted', 'ads_sensitive'] } },
      { $set: { isVisible: true } }
    ),
    siteConfig.save()
  ]);

  console.log('Reset visibility complete:', {
    configKey: siteConfig.key,
    configVersion: siteConfig.configVersion,
    updatedNavNodes,
    updatedSections,
    updatedTrustBadges,
    disabledKeywords,
    updatedBanners: bannerResult?.modifiedCount || 0,
    updatedFlaggedBlogs: blogResult?.modifiedCount || 0
  });

  // Explicit check in case a SiteConfig doc had unexpected key variations
  await SiteConfig.updateMany({}, { $set: { 'maintenanceMode.enabled': false } });
}

resetVisibilityAllVisible()
  .then(async () => {
    await mongoose.connection.close();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('Failed resetting CMS visibility:', err);
    try {
      await mongoose.connection.close();
    } catch (_) {
      // Ignore close error on failure exit
    }
    process.exit(1);
  });
