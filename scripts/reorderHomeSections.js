/**
 * Non-destructive one-time migration utility to update ONLY the `order` values
 * of `SiteConfig.homeSections` in existing MongoDB documents so that
 * `footer_trust_badges` ("Why shop with us?") appears after `offer_banners`
 * and before `reward_ad_section` (if present) and `blog_section`.
 *
 * Preserves every `isVisible` flag, custom label, banners, products, orders,
 * users, blogs, FAQs, blockedKeywords, and rewardAdBanner settings untouched.
 *
 * Usage:
 *   node backend/scripts/reorderHomeSections.js
 */
const path = require('path');
const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env') });
if (!process.env.MONGODB_URI) {
  dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });
}

const connectDB = require('../config/db');
const SiteConfig = require('../models/SiteConfig');
const { getDefaultHomeSections } = require('../utils/cmsDefaults');

const TARGET_SECTION_PRIORITY = new Map([
  ['announcement_bar', 1],
  ['hero_slider', 2],
  ['category_strip', 3],
  ['featured_products', 4],
  ['offer_banners', 5],
  ['deals_section', 6],
  ['footer_trust_badges', 7],
  ['reward_ad_section', 8],
  ['blog_section', 9]
]);

function computeReorderedHomeSections(existingSections = []) {
  const source =
    Array.isArray(existingSections) && existingSections.length > 0
      ? existingSections
      : getDefaultHomeSections();

  const sorted = [...source].sort((a, b) => {
    const rankA = TARGET_SECTION_PRIORITY.has(a?.key)
      ? TARGET_SECTION_PRIORITY.get(a.key)
      : 100 + Number(a?.order || 0);
    const rankB = TARGET_SECTION_PRIORITY.has(b?.key)
      ? TARGET_SECTION_PRIORITY.get(b.key)
      : 100 + Number(b?.order || 0);
    if (rankA !== rankB) return rankA - rankB;
    return Number(a?.order || 0) - Number(b?.order || 0);
  });

  let changed = false;
  const reordered = sorted.map((sec, index) => {
    const nextOrder = index + 1;
    if (Number(sec?.order) !== nextOrder) {
      changed = true;
    }
    const plain = typeof sec?.toObject === 'function' ? sec.toObject() : { ...sec };
    return {
      ...plain,
      order: nextOrder
    };
  });

  return { reordered, changed };
}

async function reorderHomeSections() {
  await connectDB();

  const configs = await SiteConfig.find({});
  if (configs.length === 0) {
    console.log('No SiteConfig documents found; defaults will be seeded automatically.');
    return;
  }

  let updatedDocs = 0;
  for (const doc of configs) {
    const { reordered, changed } = computeReorderedHomeSections(doc.homeSections);
    if (!changed) {
      console.log(`SiteConfig "${doc.key}" already uses target homeSections order (configVersion=${doc.configVersion}).`);
      continue;
    }

    doc.homeSections = reordered;
    doc.configVersion = Number(doc.configVersion || 1) + 1;
    doc.markModified('homeSections');
    await doc.save();
    updatedDocs += 1;

    console.log(
      `Updated SiteConfig "${doc.key}" (configVersion=${doc.configVersion}):`,
      reordered.map((s) => `${s.order}:${s.key}(visible=${s.isVisible})`).join(', ')
    );
  }

  console.log(`reorderHomeSections complete. Modified ${updatedDocs} document(s).`);
}

if (require.main === module) {
  reorderHomeSections()
    .then(async () => {
      await mongoose.connection.close();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Failed to reorder homeSections:', err);
      try {
        await mongoose.connection.close();
      } catch (_) {}
      process.exit(1);
    });
}

module.exports = { computeReorderedHomeSections, reorderHomeSections };
