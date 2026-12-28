const CONTROL_CHARS_SINGLELINE_REGEX = /[\u0000-\u001F\u007F]/g;
const CONTROL_CHARS_MULTILINE_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const VALID_DIET_TYPES = new Set(['none', 'veg', 'non-veg', 'egg']);
const VALID_TEMPLATE_TAGS = new Set(['', 'grocery', 'electronics', 'fashion', 'general']);

const MAX_SPEC_GROUPS = 20;
const MAX_ITEMS_PER_GROUP = 40;
const MAX_TOTAL_SPEC_ITEMS = 250;
const MAX_SPEC_HIGHLIGHTS = 6;
const MAX_KEY_FEATURES = 15;
const MAX_IN_THE_BOX = 20;

const COPYABLE_KEY_HINT_REGEX =
  /\b(sku|model(?:\s*(?:no|number|name|code))?|ean|upc|isbn|gtin|barcode|fssai|part\s*(?:no|number)|serial)\b/i;

function sanitizeSpecText(raw, maxLength = 600, { multiline = false } = {}) {
  if (raw === undefined || raw === null) return '';
  let str = String(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (multiline) {
    str = str.replace(CONTROL_CHARS_MULTILINE_REGEX, '');
  } else {
    str = str.replace(CONTROL_CHARS_SINGLELINE_REGEX, ' ').replace(/\s+/g, ' ');
  }
  return str.trim().slice(0, maxLength);
}

function parseBool(raw, fallback) {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === 'false' || raw === 0 || raw === '0') return false;
  return fallback;
}

function clampInt(raw, min, max, fallback) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function sanitizeSpecGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  const groups = [];
  let totalItems = 0;

  for (let gIdx = 0; gIdx < rawGroups.length && groups.length < MAX_SPEC_GROUPS; gIdx += 1) {
    const rawGroup = rawGroups[gIdx];
    if (!rawGroup || typeof rawGroup !== 'object') continue;

    const rawItems = Array.isArray(rawGroup.items) ? rawGroup.items : [];
    const items = [];

    for (
      let iIdx = 0;
      iIdx < rawItems.length && items.length < MAX_ITEMS_PER_GROUP && totalItems < MAX_TOTAL_SPEC_ITEMS;
      iIdx += 1
    ) {
      const rawItem = rawItems[iIdx];
      if (!rawItem || typeof rawItem !== 'object') continue;

      const key = sanitizeSpecText(rawItem.key ?? rawItem.label ?? rawItem.name, 80);
      const value = sanitizeSpecText(rawItem.value, 600, { multiline: true });
      if (!key || !value) continue;

      const sortOrder = clampInt(rawItem.sortOrder, 0, 10000, items.length);
      items.push({
        key,
        value,
        copyable: parseBool(rawItem.copyable, COPYABLE_KEY_HINT_REGEX.test(key)),
        highlight: parseBool(rawItem.highlight, false),
        sortOrder
      });
      totalItems += 1;
    }

    const name = sanitizeSpecText(rawGroup.name, 80) || (items.length > 0 ? 'General' : '');
    if (!name) continue;
    if (items.length === 0) continue;

    groups.push({
      name,
      sortOrder: clampInt(rawGroup.sortOrder, 0, 10000, groups.length),
      items
    });
  }

  return groups;
}

function sanitizeSpecHighlights(rawHighlights) {
  if (!Array.isArray(rawHighlights)) return [];
  const out = [];
  const seen = new Set();

  for (const raw of rawHighlights) {
    if (out.length >= MAX_SPEC_HIGHLIGHTS) break;
    if (!raw || typeof raw !== 'object') continue;
    const label = sanitizeSpecText(raw.label, 60);
    const value = sanitizeSpecText(raw.value, 160);
    if (!label || !value) continue;

    const dedupeKey = `${label.toLowerCase()}::${value.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const icon = sanitizeSpecText(raw.icon, 48).replace(/[^a-zA-Z0-9 _-]/g, '');
    out.push({ label, value, icon });
  }

  return out;
}

function sanitizeStringList(rawList, maxItems, maxItemLen) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();

  for (const raw of rawList) {
    if (out.length >= maxItems) break;
    const val = sanitizeSpecText(raw, maxItemLen);
    if (!val) continue;
    const lower = val.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(val);
  }

  return out;
}

function sanitizeSpecCompliance(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawDiet = sanitizeSpecText(src.dietType, 20).toLowerCase();
  const dietType = VALID_DIET_TYPES.has(rawDiet) ? rawDiet : 'none';

  return {
    dietType,
    fssaiLicense: sanitizeSpecText(src.fssaiLicense, 80),
    shelfLife: sanitizeSpecText(src.shelfLife, 120),
    countryOfOrigin: sanitizeSpecText(src.countryOfOrigin, 100),
    manufacturer: sanitizeSpecText(src.manufacturer, 500, { multiline: true }),
    packer: sanitizeSpecText(src.packer, 500, { multiline: true }),
    importer: sanitizeSpecText(src.importer, 500, { multiline: true }),
    warrantySummary: sanitizeSpecText(src.warrantySummary, 300),
    warrantyServiceType: sanitizeSpecText(src.warrantyServiceType, 120),
    coveredInWarranty: sanitizeSpecText(src.coveredInWarranty, 600, { multiline: true }),
    notCoveredInWarranty: sanitizeSpecText(src.notCoveredInWarranty, 600, { multiline: true }),
    usageInstructions: sanitizeSpecText(src.usageInstructions, 1500, { multiline: true }),
    careInstructions: sanitizeSpecText(src.careInstructions, 1500, { multiline: true }),
    safetyInfo: sanitizeSpecText(src.safetyInfo, 1500, { multiline: true }),
    disclaimer: sanitizeSpecText(src.disclaimer, 1500, { multiline: true })
  };
}

function sanitizeSpecDisplay(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    showHighlights: parseBool(src.showHighlights, true),
    showSearch: parseBool(src.showSearch, true),
    showKeyFeatures: parseBool(src.showKeyFeatures, true),
    showInTheBox: parseBool(src.showInTheBox, true),
    showCompliance: parseBool(src.showCompliance, true),
    showCopyButtons: parseBool(src.showCopyButtons, true),
    collapseEnabled: parseBool(src.collapseEnabled, true),
    initialRows: clampInt(src.initialRows, 4, 30, 8)
  };
}

function sanitizeLegacySpecifications(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;

  if (typeof raw === 'string') {
    return sanitizeSpecText(raw, 12000, { multiline: true });
  }

  if (Array.isArray(raw)) {
    const out = [];
    for (const item of raw) {
      if (out.length >= 100) break;
      if (typeof item === 'string') {
        const cleaned = sanitizeSpecText(item, 600);
        if (cleaned) out.push(cleaned);
      } else if (item && typeof item === 'object') {
        const key = sanitizeSpecText(item.key ?? item.label ?? item.name, 80);
        const value = sanitizeSpecText(item.value, 600, { multiline: true });
        if (key && value) out.push({ key, value });
      }
    }
    return out;
  }

  if (typeof raw === 'object') {
    const out = {};
    const entries = Object.entries(raw);
    for (let i = 0; i < entries.length && Object.keys(out).length < 100; i += 1) {
      const [rawKey, rawVal] = entries[i];
      const key = sanitizeSpecText(rawKey, 80);
      if (!key) continue;
      if (rawVal === undefined || rawVal === null) continue;
      const value = sanitizeSpecText(
        typeof rawVal === 'object' ? JSON.stringify(rawVal) : rawVal,
        600,
        { multiline: true }
      );
      if (value) out[key] = value;
    }
    return out;
  }

  return undefined;
}

function sanitizeSpecTemplateTag(raw) {
  const tag = sanitizeSpecText(raw, 40).toLowerCase();
  return VALID_TEMPLATE_TAGS.has(tag) ? tag : '';
}

function buildSyncedLegacySpecifications(specGroups = []) {
  if (!Array.isArray(specGroups) || specGroups.length === 0) return {};
  const obj = {};
  for (const group of specGroups) {
    for (const item of group?.items || []) {
      if (item?.key && item?.value && !Object.prototype.hasOwnProperty.call(obj, item.key)) {
        obj[item.key] = item.value;
      }
    }
  }
  return obj;
}

function toPlainObject(doc) {
  if (!doc || typeof doc !== 'object') return {};
  return typeof doc.toObject === 'function' ? doc.toObject() : doc;
}

function sanitizeProductSpecFields(payload = {}, existing = null) {
  const hasOwn = (k) => Object.prototype.hasOwnProperty.call(payload, k) && payload[k] !== undefined;
  const isUpdate = Boolean(existing);
  const out = {};

  if (hasOwn('specGroups')) {
    out.specGroups = sanitizeSpecGroups(payload.specGroups);
  } else if (!isUpdate) {
    out.specGroups = [];
  }

  if (hasOwn('specHighlights')) {
    out.specHighlights = sanitizeSpecHighlights(payload.specHighlights);
  } else if (!isUpdate) {
    out.specHighlights = [];
  }

  if (hasOwn('keyFeatures')) {
    out.keyFeatures = sanitizeStringList(payload.keyFeatures, MAX_KEY_FEATURES, 300);
  } else if (!isUpdate) {
    out.keyFeatures = [];
  }

  if (hasOwn('inTheBox')) {
    out.inTheBox = sanitizeStringList(payload.inTheBox, MAX_IN_THE_BOX, 180);
  } else if (!isUpdate) {
    out.inTheBox = [];
  }

  if (hasOwn('specCompliance')) {
    const mergedCompliance = isUpdate
      ? { ...toPlainObject(existing?.specCompliance), ...(payload.specCompliance && typeof payload.specCompliance === 'object' ? payload.specCompliance : {}) }
      : payload.specCompliance;
    out.specCompliance = sanitizeSpecCompliance(mergedCompliance);
  } else if (!isUpdate) {
    out.specCompliance = sanitizeSpecCompliance({});
  }

  if (hasOwn('specDisplay')) {
    const mergedDisplay = isUpdate
      ? { ...toPlainObject(existing?.specDisplay), ...(payload.specDisplay && typeof payload.specDisplay === 'object' ? payload.specDisplay : {}) }
      : payload.specDisplay;
    out.specDisplay = sanitizeSpecDisplay(mergedDisplay);
  } else if (!isUpdate) {
    out.specDisplay = sanitizeSpecDisplay({});
  }

  if (hasOwn('specTemplateTag')) {
    out.specTemplateTag = sanitizeSpecTemplateTag(payload.specTemplateTag);
  } else if (!isUpdate) {
    out.specTemplateTag = '';
  }

  if (hasOwn('specifications')) {
    out.specifications = sanitizeLegacySpecifications(payload.specifications);
  } else if (hasOwn('specGroups') && out.specGroups.length > 0) {
    // Keep legacy specifications cleanly populated when structured specGroups are saved
    out.specifications = buildSyncedLegacySpecifications(out.specGroups);
  }

  // Optional top-level product metadata fields preserved and sanitized if provided
  const optionalStringLimits = {
    sku: 80,
    netQuantity: 80,
    unit: 40,
    color: 80,
    size: 80,
    material: 160,
    warranty: 240,
    shelfLife: 120,
    countryOfOrigin: 100,
    manufacturer: 400,
    returnPolicy: 300
  };
  for (const [field, maxLen] of Object.entries(optionalStringLimits)) {
    if (hasOwn(field)) {
      out[field] = sanitizeSpecText(payload[field], maxLen);
    }
  }
  if (hasOwn('subCategory')) {
    out.subCategory = sanitizeSpecText(payload.subCategory, 80);
  } else if (hasOwn('shelfGroup')) {
    out.subCategory = sanitizeSpecText(payload.shelfGroup, 80);
  } else if (!isUpdate) {
    out.subCategory = '';
  }
  if (hasOwn('codAvailable')) {
    out.codAvailable = parseBool(payload.codAvailable, true);
  }

  // Sync top-level convenience metadata from specCompliance when explicitly updated
  if (hasOwn('specCompliance')) {
    if (!hasOwn('countryOfOrigin') && out.specCompliance.countryOfOrigin) {
      out.countryOfOrigin = out.specCompliance.countryOfOrigin;
    }
    if (!hasOwn('manufacturer') && out.specCompliance.manufacturer) {
      out.manufacturer = out.specCompliance.manufacturer;
    }
    if (!hasOwn('shelfLife') && out.specCompliance.shelfLife) {
      out.shelfLife = out.specCompliance.shelfLife;
    }
    if (!hasOwn('warranty') && out.specCompliance.warrantySummary) {
      out.warranty = out.specCompliance.warrantySummary;
    }
  }

  return out;
}

module.exports = {
  VALID_DIET_TYPES,
  VALID_TEMPLATE_TAGS,
  MAX_SPEC_GROUPS,
  MAX_ITEMS_PER_GROUP,
  MAX_TOTAL_SPEC_ITEMS,
  MAX_SPEC_HIGHLIGHTS,
  MAX_KEY_FEATURES,
  MAX_IN_THE_BOX,
  sanitizeSpecText,
  sanitizeSpecGroups,
  sanitizeSpecHighlights,
  sanitizeStringList,
  sanitizeSpecCompliance,
  sanitizeSpecDisplay,
  sanitizeLegacySpecifications,
  sanitizeSpecTemplateTag,
  buildSyncedLegacySpecifications,
  sanitizeProductSpecFields
};
