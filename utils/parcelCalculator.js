/**
 * Centralized 3D Parcel & Smart Weight Calculator
 * Prevents linear height stacking (5-foot box bug) and overrides stale 0.5kg
 * schema defaults on lightweight items (<= 350g) when title/netQuantity states weight.
 */

const DEFAULT_ITEM_WEIGHT_KG = 0.2;
const LEGACY_DEFAULT_WEIGHT_KG = 0.5;
const DEFAULT_ITEM_LENGTH_CM = 10;
const DEFAULT_ITEM_BREADTH_CM = 10;
const DEFAULT_ITEM_HEIGHT_CM = 5;

const WEIGHT_UNIT_FACTORS_TO_KG = {
  kg: 1,
  kgs: 1,
  kilogram: 1,
  kilograms: 1,
  g: 0.001,
  gm: 0.001,
  gms: 0.001,
  gram: 0.001,
  grams: 0.001,
  ml: 0.001,
  l: 1,
  ltr: 1,
  ltrs: 1,
  liter: 1,
  liters: 1,
  litre: 1,
  litres: 1
};

function parseFinitePositive(val) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function convertUnitToKg(rawVal, rawUnit) {
  const num = Number(rawVal);
  const factor = WEIGHT_UNIT_FACTORS_TO_KG[String(rawUnit || '').trim().toLowerCase()];
  if (!Number.isFinite(num) || num <= 0 || !factor) return null;
  const kg = num * factor;
  if (!Number.isFinite(kg) || kg <= 0 || kg > 500) return null;
  return Number(kg.toFixed(4));
}

function parseWeightKgFromText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const unitAlt = '(kg|kgs|kilograms?|gm|gms|grams?|g|ml|ltr|ltrs|liters?|litres?|l)';

  // Handle multipack forms like "4 x 130 g" or "130g x 4" or "Pack of 3 (130 g)"
  const multiPrefix = text.match(new RegExp(`\\b(\\d{1,3})\\s*[x×*]\\s*(\\d+(?:\\.\\d+)?)\\s*${unitAlt}\\b`, 'i'));
  if (multiPrefix) {
    const count = Number(multiPrefix[1]);
    const unitKg = convertUnitToKg(multiPrefix[2], multiPrefix[3]);
    if (count > 0 && count <= 100 && unitKg !== null) {
      return Number((count * unitKg).toFixed(4));
    }
  }

  const multiSuffix = text.match(new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${unitAlt}\\s*[x×*]\\s*(\\d{1,3})\\b`, 'i'));
  if (multiSuffix) {
    const unitKg = convertUnitToKg(multiSuffix[1], multiSuffix[2]);
    const count = Number(multiSuffix[3]);
    if (count > 0 && count <= 100 && unitKg !== null) {
      return Number((count * unitKg).toFixed(4));
    }
  }

  const packOf = text.match(new RegExp(`\\bpack\\s+of\\s+(\\d{1,3})\\s*[-–—:,(]*\\s*(\\d+(?:\\.\\d+)?)\\s*${unitAlt}\\b`, 'i'));
  if (packOf) {
    const count = Number(packOf[1]);
    const unitKg = convertUnitToKg(packOf[2], packOf[3]);
    if (count > 0 && count <= 100 && unitKg !== null) {
      return Number((count * unitKg).toFixed(4));
    }
  }

  // Standard weight token
  const singleRe = new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${unitAlt}\\b`, 'gi');
  let match;
  while ((match = singleRe.exec(text)) !== null) {
    if (/^[2-5]G$/i.test(match[0]) && /^[2-5]G$/.test(match[0])) {
      continue;
    }
    const kg = convertUnitToKg(match[1], match[2]);
    if (kg !== null) return kg;
  }

  return null;
}

function extractParsedWeightKg(product) {
  if (!product || typeof product !== 'object') return null;

  const netQty = String(product.netQuantity || '').trim();
  const unit = String(product.unit || '').trim();
  const combinedNetQty = netQty && unit && /^\d+(?:\.\d+)?$/.test(netQty) ? `${netQty} ${unit}` : netQty;

  const candidates = [combinedNetQty, product.name, product.title, product.size, unit];
  for (const candidate of candidates) {
    const kg = parseWeightKgFromText(candidate);
    if (kg !== null) return kg;
  }

  const weightKeyRegex = /(?:net\s*(?:weight|wt|qty|quantity|volume)|weight|quantity|pack\s*size)/i;
  if (Array.isArray(product.specHighlights)) {
    for (const h of product.specHighlights) {
      if (h && weightKeyRegex.test(String(h.label || ''))) {
        const kg = parseWeightKgFromText(h.value);
        if (kg !== null) return kg;
      }
    }
  }
  if (Array.isArray(product.specGroups)) {
    for (const g of product.specGroups) {
      for (const item of g?.items || []) {
        if (item && weightKeyRegex.test(String(item.key || ''))) {
          const kg = parseWeightKgFromText(item.value);
          if (kg !== null) return kg;
        }
      }
    }
  }
  if (product.specifications && typeof product.specifications === 'object' && !Array.isArray(product.specifications)) {
    for (const [k, v] of Object.entries(product.specifications)) {
      if (weightKeyRegex.test(String(k))) {
        const kg = parseWeightKgFromText(v);
        if (kg !== null) return kg;
      }
    }
  }

  return null;
}

function resolveUnitWeightKgWithMeta(product = {}) {
  const dbWeight = parseFinitePositive(product?.weight);
  const parsedKg = extractParsedWeightKg(product);

  if (parsedKg !== null && parsedKg > 0) {
    if (dbWeight === null) {
      return { weightKg: parsedKg, hasExplicitWeight: true };
    }
    // Override stale 0.5 kg schema default when item label explicitly states weight
    if (Math.abs(dbWeight - LEGACY_DEFAULT_WEIGHT_KG) < 0.0001) {
      return { weightKg: parsedKg, hasExplicitWeight: true };
    }
    // Guard if grams were accidentally stored in kg field while title explicitly declares grams/ml
    if (
      dbWeight >= 10 &&
      Math.abs(dbWeight / 1000 - parsedKg) <= Math.max(0.05, parsedKg * 0.25)
    ) {
      return { weightKg: parsedKg, hasExplicitWeight: true };
    }
    // Guard against implausibly inflated DB weight relative to product label
    if (dbWeight > Math.max(parsedKg * 2.5, parsedKg + 0.3) || dbWeight < parsedKg * 0.5) {
      return { weightKg: parsedKg, hasExplicitWeight: true };
    }
    return { weightKg: dbWeight, hasExplicitWeight: true };
  }

  if (dbWeight !== null) {
    const unitLower = String(product?.unit || '').trim().toLowerCase();
    if (/^(?:g|gm|gms|grams?|ml)$/.test(unitLower) && dbWeight >= 10) {
      return { weightKg: Number((dbWeight / 1000).toFixed(4)), hasExplicitWeight: true };
    }
    return { weightKg: dbWeight, hasExplicitWeight: true };
  }

  return { weightKg: DEFAULT_ITEM_WEIGHT_KG, hasExplicitWeight: false };
}

function resolveUnitWeightKg(product = {}) {
  return resolveUnitWeightKgWithMeta(product).weightKg;
}

function resolveItemDimensionsCm(product = {}, unitWeightKg = DEFAULT_ITEM_WEIGHT_KG) {
  let l = parseFinitePositive(product?.length ?? product?.dimensions?.length);
  let b = parseFinitePositive(product?.breadth ?? product?.width ?? product?.dimensions?.breadth ?? product?.dimensions?.width);
  let h = parseFinitePositive(product?.height ?? product?.dimensions?.height);

  if (!l || !b || !h) {
    return {
      length: DEFAULT_ITEM_LENGTH_CM,
      breadth: DEFAULT_ITEM_BREADTH_CM,
      height: DEFAULT_ITEM_HEIGHT_CM
    };
  }

  // Old Product schema defaulted to 15x15x10 cm; use compact 10x10x5 cm on standard items <= 0.5 kg
  const isLegacyDefaultDims =
    Math.abs(l - 15) < 0.01 && Math.abs(b - 15) < 0.01 && Math.abs(h - 10) < 0.01;
  if (isLegacyDefaultDims && unitWeightKg <= 0.5) {
    return {
      length: DEFAULT_ITEM_LENGTH_CM,
      breadth: DEFAULT_ITEM_BREADTH_CM,
      height: DEFAULT_ITEM_HEIGHT_CM
    };
  }

  return { length: l, breadth: b, height: h };
}

/**
 * Calculate 3D packed box dimensions & actual cart weight.
 * Uses realistic dimensions without artificial buffers and falls back to 0.5 kg only when weight is missing.
 */
function calculateParcelSpecs(items = []) {
  let totalActualWeight = 0;
  let anyExplicitWeight = false;
  let totalVolCm3 = 0;
  let totalQty = 0;
  let maxL = DEFAULT_ITEM_LENGTH_CM;
  let maxB = DEFAULT_ITEM_BREADTH_CM;
  let maxH = DEFAULT_ITEM_HEIGHT_CM;
  let singleDims = null;

  if (!Array.isArray(items) || items.length === 0) {
    const length = DEFAULT_ITEM_LENGTH_CM;
    const breadth = DEFAULT_ITEM_BREADTH_CM;
    const height = DEFAULT_ITEM_HEIGHT_CM;
    const volumetricWeightKg = Number(((length * breadth * height) / 5000).toFixed(2));
    return {
      actualWeightKg: 0.5,
      billableWeightKg: 0.5,
      weight: 0.5,
      length,
      breadth,
      height,
      volumetricWeightKg
    };
  }

  for (const item of items) {
    const product = item?.product && typeof item.product === 'object' ? item.product : (item || {});
    const qty = Math.max(1, Math.floor(Number(item?.quantity ?? 1) || 1));
    const { weightKg: unitWeightKg, hasExplicitWeight } = resolveUnitWeightKgWithMeta(product);
    if (hasExplicitWeight) {
      anyExplicitWeight = true;
    }
    const dims = resolveItemDimensionsCm(product, unitWeightKg);

    totalQty += qty;
    singleDims = dims;
    totalActualWeight += unitWeightKg * qty;
    totalVolCm3 += dims.length * dims.breadth * dims.height * qty;
    maxL = Math.max(maxL, Math.min(45, Math.ceil(dims.length)));
    maxB = Math.max(maxB, Math.min(40, Math.ceil(dims.breadth)));
    maxH = Math.max(maxH, Math.min(35, Math.ceil(dims.height)));
  }

  let length;
  let breadth;
  let height;
  if (items.length === 1 && totalQty === 1 && singleDims) {
    length = Math.min(45, Math.max(1, Math.ceil(singleDims.length)));
    breadth = Math.min(40, Math.max(1, Math.ceil(singleDims.breadth)));
    height = Math.min(35, Math.max(1, Math.ceil(singleDims.height)));
  } else {
    const side = Math.cbrt(Math.max(1, totalVolCm3));
    length = Math.max(maxL, Math.min(45, Math.ceil(side)));
    breadth = Math.max(maxB, Math.min(40, Math.ceil(side)));
    height = Math.max(maxH, Math.min(35, Math.ceil(totalVolCm3 / (length * breadth))));
  }

  // Use actual cart weight when available; apply 0.5 kg minimum only when weight metadata is missing.
  const actualWeightKg = anyExplicitWeight && totalActualWeight > 0
    ? Number(Math.max(0.05, totalActualWeight).toFixed(2))
    : 0.5;
  const billableWeightKg = actualWeightKg;
  const volumetricWeightKg = Number(((length * breadth * height) / 5000).toFixed(2));

  return {
    actualWeightKg,
    billableWeightKg,
    weight: billableWeightKg,
    length,
    breadth,
    height,
    volumetricWeightKg
  };
}

module.exports = {
  DEFAULT_ITEM_WEIGHT_KG,
  DEFAULT_ITEM_LENGTH_CM,
  DEFAULT_ITEM_BREADTH_CM,
  DEFAULT_ITEM_HEIGHT_CM,
  parseWeightKgFromText,
  extractParsedWeightKg,
  resolveUnitWeightKg,
  resolveItemDimensionsCm,
  calculateParcelSpecs
};
