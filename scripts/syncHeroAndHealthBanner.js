/**
 * Non-destructive one-time sync utility to restore the 3 default Hero Slider
 * banners (exact titles, subtitles, badges, CTAs, images, order, and visible state)
 * and update the "Flat 30% Off on Health Products" offer banner (removing the old
 * white placehold.co placeholder or referencing ./images/health-banner.png if present,
 * while preserving any custom non-placeholder uploaded image).
 *
 * Does NOT delete products, orders, users, blogs, FAQs, or custom banners.
 *
 * Usage:
 *   node backend/scripts/syncHeroAndHealthBanner.js
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env') });
if (!process.env.MONGODB_URI) {
  dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });
}

const connectDB = require('../config/db');
const Banner = require('../models/Banner');
const SiteConfig = require('../models/SiteConfig');
const { getDefaultBanners } = require('../utils/cmsDefaults');
const { ensureSiteConfigSeeded } = require('../utils/cmsSeeder');

const HERO_TITLE_PATTERNS = [
  /mega\s+festive\s+sale/i,
  /latest\s+fashion\s+trends/i,
  /home\s*&\s*kitchen\s+essentials/i
];

function isLegacyPlaceholderUrl(url) {
  return /placehold\.co/i.test(String(url || '').trim());
}

async function syncHeroAndHealthBanner() {
  await connectDB();
  await ensureSiteConfigSeeded();

  const localHealthImgPath = path.join(
    __dirname,
    '..',
    '..',
    'frontend',
    'images',
    'health-banner.png'
  );
  const localHealthBannerExists = fs.existsSync(localHealthImgPath);
  const defaultBanners = getDefaultBanners();
  const heroDefaults = defaultBanners.filter((b) => b.placement === 'hero_slider');
  const healthDefault = defaultBanners.find((b) => b.placement === 'home_mid_banner');

  const existingBanners = await Banner.find({}).sort({ order: 1, createdAt: 1 });
  const matchedIds = new Set();

  let heroUpdated = 0;
  let heroInserted = 0;

  for (let i = 0; i < heroDefaults.length; i += 1) {
    const def = heroDefaults[i];
    const titlePattern = HERO_TITLE_PATTERNS[i];

    let doc = existingBanners.find(
      (b) =>
        !matchedIds.has(String(b._id)) &&
        b.placement === 'hero_slider' &&
        titlePattern &&
        titlePattern.test(String(b.title || ''))
    );

    if (!doc) {
      doc = existingBanners.find((b) => {
        if (matchedIds.has(String(b._id)) || b.placement !== 'hero_slider') return false;
        const title = String(b.title || '').trim();
        const isGenericOrBlank = !title || /^slide\s*\d+$/i.test(title);
        return isGenericOrBlank && Number(b.order) === Number(def.order);
      });
    }

    if (doc) {
      matchedIds.add(String(doc._id));
      doc.title = def.title;
      doc.subtitle = def.subtitle;
      doc.badgeText = def.badgeText;
      doc.ctaText = def.ctaText;
      doc.ctaHref = def.ctaHref;
      doc.imageUrl = def.imageUrl;
      doc.mobileImageUrl = def.mobileImageUrl || '';
      doc.placement = 'hero_slider';
      doc.categoryScope = def.categoryScope || '';
      doc.order = def.order;
      doc.isVisible = true;
      doc.riskTag = def.riskTag || 'standard';
      doc.bgGradient = def.bgGradient || '';
      await doc.save();
      heroUpdated += 1;
    } else {
      const created = await Banner.create({ ...def, isVisible: true });
      matchedIds.add(String(created._id));
      heroInserted += 1;
    }
  }

  let healthUpdated = 0;
  let healthInserted = 0;

  if (healthDefault) {
    let healthDoc = existingBanners.find(
      (b) =>
        !matchedIds.has(String(b._id)) &&
        b.placement === 'home_mid_banner' &&
        /flat\s*30%\s*off\s*on\s*health/i.test(String(b.title || ''))
    );

    if (!healthDoc) {
      healthDoc = existingBanners.find(
        (b) =>
          !matchedIds.has(String(b._id)) &&
          b.placement === 'home_mid_banner' &&
          (String(b.categoryScope || '').toLowerCase() === 'health & fitness' ||
            /health/i.test(String(b.title || '')))
      );
    }

    const nextHealthImageUrl = localHealthBannerExists
      ? './images/health-banner.png'
      : healthDoc && healthDoc.imageUrl && !isLegacyPlaceholderUrl(healthDoc.imageUrl)
        ? healthDoc.imageUrl
        : '';

    if (healthDoc) {
      matchedIds.add(String(healthDoc._id));
      healthDoc.title = healthDefault.title;
      healthDoc.subtitle = healthDefault.subtitle;
      healthDoc.badgeText = healthDefault.badgeText;
      healthDoc.ctaText = healthDefault.ctaText;
      healthDoc.ctaHref = healthDefault.ctaHref;
      healthDoc.imageUrl = nextHealthImageUrl;
      healthDoc.placement = 'home_mid_banner';
      healthDoc.categoryScope = healthDefault.categoryScope;
      healthDoc.order = healthDefault.order;
      healthDoc.isVisible = true;
      healthDoc.riskTag = 'ads_sensitive';
      healthDoc.bgGradient = healthDefault.bgGradient;
      await healthDoc.save();
      healthUpdated += 1;
    } else {
      const created = await Banner.create({
        ...healthDefault,
        imageUrl: nextHealthImageUrl,
        isVisible: true
      });
      matchedIds.add(String(created._id));
      healthInserted += 1;
    }
  }

  const updatedConfig = await SiteConfig.findOneAndUpdate(
    { key: 'default' },
    { $inc: { configVersion: 1 } },
    { new: true }
  );

  console.log('Hero & Health banner sync complete:', {
    localHealthBannerExists,
    heroUpdated,
    heroInserted,
    healthUpdated,
    healthInserted,
    configVersion: updatedConfig?.configVersion || null
  });
}

syncHeroAndHealthBanner()
  .then(async () => {
    await mongoose.connection.close();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('Failed syncing hero and health banners:', err);
    try {
      await mongoose.connection.close();
    } catch (_) {
      // Ignore close error on failure exit
    }
    process.exit(1);
  });
