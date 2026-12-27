const mongoose = require('mongoose');
const Product = require('../models/Product');
const SiteConfig = require('../models/SiteConfig');
const { buildVisibilityProductFilter } = require('./productCompliance');

const DEFAULT_SITE_URL = 'https://zionbazaar.netlify.app';

const STATIC_SITEMAP_PAGES = Object.freeze([
  { path: '/', changefreq: 'daily', priority: '1.0' },
  { path: '/shop.html', changefreq: 'daily', priority: '0.9' },
  { path: '/deals.html', changefreq: 'daily', priority: '0.8' },
  { path: '/blog.html', changefreq: 'weekly', priority: '0.7' },
  { path: '/blog-travel.html', changefreq: 'monthly', priority: '0.6' },
  { path: '/blog-gym.html', changefreq: 'monthly', priority: '0.6' },
  { path: '/blog-fashion.html', changefreq: 'monthly', priority: '0.6' },
  { path: '/blog-himalaya-diaper.html', changefreq: 'monthly', priority: '0.6' },
  { path: '/blog-tech.html', changefreq: 'monthly', priority: '0.6' },
  { path: '/blog-home-decor.html', changefreq: 'monthly', priority: '0.6' },
  { path: '/contact.html', changefreq: 'monthly', priority: '0.5' },
  { path: '/privacy-policy.html', changefreq: 'monthly', priority: '0.3' },
  { path: '/terms-conditions.html', changefreq: 'monthly', priority: '0.3' },
  { path: '/refund-and-returns-policy.html', changefreq: 'monthly', priority: '0.3' }
]);

function resolveSiteUrl(rawSiteUrl = process.env.SITE_URL) {
  const trimmed = String(rawSiteUrl || '').trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_SITE_URL;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatSitemapLastMod(dateValue) {
  if (!dateValue) return '';
  const date = dateValue instanceof Date ? dateValue : new Date(dateValue);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

function renderSitemapUrlNode({ loc, lastmod = '', changefreq = '', priority = '' }) {
  const lines = ['  <url>', `    <loc>${escapeXml(loc)}</loc>`];
  if (lastmod) {
    lines.push(`    <lastmod>${escapeXml(lastmod)}</lastmod>`);
  }
  if (changefreq) {
    lines.push(`    <changefreq>${escapeXml(changefreq)}</changefreq>`);
  }
  if (priority) {
    lines.push(`    <priority>${escapeXml(priority)}</priority>`);
  }
  lines.push('  </url>');
  return lines.join('\n');
}

async function fetchVisibleProductsForSitemap() {
  const isDbConnected = mongoose.connection && mongoose.connection.readyState === 1;
  const isProductFindMocked = Object.prototype.hasOwnProperty.call(Product, 'find');
  if (!isDbConnected && !isProductFindMocked) {
    return [];
  }

  let filter = { isActive: { $ne: false }, isHidden: { $ne: true } };
  const isSiteConfigMocked = Object.prototype.hasOwnProperty.call(SiteConfig, 'findOne');
  if (isDbConnected || isSiteConfigMocked) {
    try {
      filter = await buildVisibilityProductFilter();
    } catch (complianceErr) {
      console.warn(
        '[sitemap] Falling back to base visibility filter:',
        complianceErr && complianceErr.message ? complianceErr.message : complianceErr
      );
    }
  }

  const query = Product.find(filter);
  if (query && typeof query.select === 'function') {
    const selected = query.select('_id isActive isHidden updatedAt');
    const sorted = typeof selected.sort === 'function' ? selected.sort({ updatedAt: -1, _id: 1 }) : selected;
    const docs = typeof sorted.lean === 'function' ? await sorted.lean() : await sorted;
    return Array.isArray(docs) ? docs : [];
  }

  const docs = await query;
  return Array.isArray(docs) ? docs : [];
}

async function buildSitemapXml({ siteUrl, fetchVisibleProducts } = {}) {
  const baseUrl = resolveSiteUrl(siteUrl);
  const urlNodes = STATIC_SITEMAP_PAGES.map((page) =>
    renderSitemapUrlNode({
      loc: `${baseUrl}${page.path}`,
      changefreq: page.changefreq,
      priority: page.priority
    })
  );

  let products = [];
  try {
    const loader =
      typeof fetchVisibleProducts === 'function'
        ? fetchVisibleProducts
        : fetchVisibleProductsForSitemap;
    const loaded = await loader();
    if (Array.isArray(loaded)) {
      products = loaded;
    }
  } catch (dbErr) {
    console.warn(
      '[sitemap] Failed to fetch products for sitemap, returning static URLs:',
      dbErr && dbErr.message ? dbErr.message : dbErr
    );
  }

  const seenProductIds = new Set();
  for (const product of products) {
    if (!product || !product._id) continue;
    if (product.isHidden === true || product.isActive === false) continue;

    const idStr = String(product._id).trim();
    if (!idStr || seenProductIds.has(idStr)) continue;
    seenProductIds.add(idStr);

    urlNodes.push(
      renderSitemapUrlNode({
        loc: `${baseUrl}/product-details.html?id=${encodeURIComponent(idStr)}`,
        lastmod: formatSitemapLastMod(product.updatedAt),
        changefreq: 'daily',
        priority: '0.8'
      })
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urlNodes,
    '</urlset>'
  ].join('\n');
}

async function getSitemapXml(req, res) {
  let xml;
  try {
    xml = await buildSitemapXml();
  } catch (err) {
    console.warn('[sitemap] Unexpected error generating sitemap:', err && err.message ? err.message : err);
    xml = await buildSitemapXml({ fetchVisibleProducts: async () => [] });
  }
  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=1800');
  return res.status(200).send(xml);
}

module.exports = {
  DEFAULT_SITE_URL,
  STATIC_SITEMAP_PAGES,
  resolveSiteUrl,
  escapeXml,
  formatSitemapLastMod,
  renderSitemapUrlNode,
  fetchVisibleProductsForSitemap,
  buildSitemapXml,
  getSitemapXml
};
