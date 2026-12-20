const LOCATION_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const LOCATION_CACHE_MAX_ENTRIES = 500;
const NOMINATIM_USER_AGENT = 'ZionBazaarStore/1.0 (support@zionbazaar.in)';
const INDIAN_PINCODE_REGEX = /^[1-9]\d{5}$/;

const locationCache = new Map();

function getCachedLocation(key) {
  const entry = locationCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    locationCache.delete(key);
    return null;
  }
  // Refresh LRU insertion order
  locationCache.delete(key);
  locationCache.set(key, entry);
  return entry.value;
}

function setCachedLocation(key, value) {
  if (locationCache.has(key)) {
    locationCache.delete(key);
  } else if (locationCache.size >= LOCATION_CACHE_MAX_ENTRIES) {
    const oldestKey = locationCache.keys().next().value;
    if (oldestKey !== undefined) {
      locationCache.delete(oldestKey);
    }
  }
  locationCache.set(key, {
    value,
    expiresAt: Date.now() + LOCATION_CACHE_TTL_MS,
  });
}

function firstNonEmpty(...values) {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && trimmed.toUpperCase() !== 'NA') return trimmed;
    }
  }
  return '';
}

function dedupeParts(parts) {
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const clean = String(part || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function extractIndianPincode(...candidates) {
  for (const candidate of candidates) {
    const match = String(candidate || '').match(/\b([1-9]\d{5})\b/);
    if (match) return match[1];
  }
  return '';
}

function parseLatLng(rawLat, rawLng) {
  if (
    rawLat === undefined ||
    rawLat === null ||
    rawLng === undefined ||
    rawLng === null ||
    typeof rawLat === 'boolean' ||
    typeof rawLng === 'boolean' ||
    String(rawLat).trim() === '' ||
    String(rawLng).trim() === ''
  ) {
    return null;
  }
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }
  return { lat, lng };
}

async function fetchJsonWithTimeout(url, { headers = {}, timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`Upstream HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function findGoogleComponent(components, types) {
  if (!Array.isArray(components)) return '';
  for (const type of types) {
    const found = components.find(
      (comp) => Array.isArray(comp.types) && comp.types.includes(type)
    );
    if (found && found.long_name) {
      return String(found.long_name).trim();
    }
  }
  return '';
}

function normalizeGoogleReverseResult(result, lat, lng) {
  if (!result || typeof result !== 'object') return null;
  const comps = result.address_components || [];

  const streetParts = dedupeParts([
    findGoogleComponent(comps, ['subpremise']),
    findGoogleComponent(comps, ['premise']),
    findGoogleComponent(comps, ['street_number']),
    findGoogleComponent(comps, ['route']),
  ]);
  const subloc2 = findGoogleComponent(comps, ['sublocality_level_2', 'neighborhood']);
  const subloc1 = findGoogleComponent(comps, ['sublocality_level_1', 'sublocality']);
  const landmark = findGoogleComponent(comps, ['point_of_interest', 'establishment']);
  const city = firstNonEmpty(
    findGoogleComponent(comps, ['locality']),
    findGoogleComponent(comps, ['administrative_area_level_3']),
    findGoogleComponent(comps, ['administrative_area_level_2'])
  );
  const state = findGoogleComponent(comps, ['administrative_area_level_1']);
  const pincode = extractIndianPincode(
    findGoogleComponent(comps, ['postal_code']),
    result.formatted_address
  );
  const area = firstNonEmpty(subloc2, subloc1, city, state);

  let addressLine1 = streetParts.join(', ');
  if (!addressLine1) {
    addressLine1 = firstNonEmpty(subloc2, subloc1, landmark, city);
  }
  const line2Parts = dedupeParts([subloc2, subloc1]).filter(
    (p) => !addressLine1.toLowerCase().includes(p.toLowerCase())
  );
  const addressLine2 = line2Parts.join(', ');
  const formattedAddress =
    firstNonEmpty(result.formatted_address) ||
    dedupeParts([addressLine1, addressLine2, city, state, pincode]).join(', ');

  return {
    formattedAddress,
    area: area || city || 'Selected Location',
    addressLine1: addressLine1.slice(0, 200),
    addressLine2: addressLine2.slice(0, 200),
    landmark:
      landmark && !addressLine1.toLowerCase().includes(landmark.toLowerCase())
        ? landmark.slice(0, 120)
        : '',
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
  };
}

function normalizeNominatimReverseResult(data, lat, lng) {
  if (!data || typeof data !== 'object' || data.error) return null;
  const addr = data.address && typeof data.address === 'object' ? data.address : {};

  const houseBits = dedupeParts([
    addr.house_number,
    addr.house_name,
    addr.building,
    addr.residential,
  ]);
  const roadBits = dedupeParts([
    addr.road,
    addr.pedestrian,
    addr.footway,
    addr.path,
  ]);
  const areaBits = dedupeParts([
    addr.neighbourhood,
    addr.suburb,
    addr.quarter,
    addr.locality,
    addr.hamlet,
    addr.village,
  ]);

  const rawLandmark = firstNonEmpty(
    addr.amenity,
    addr.shop,
    addr.attraction,
    addr.landmark,
    addr.commercial,
    addr.industrial
  );
  const area = firstNonEmpty(
    addr.neighbourhood,
    addr.suburb,
    addr.locality,
    addr.quarter,
    addr.village,
    addr.town,
    addr.city_district,
    addr.city,
    addr.state_district
  );
  const city = firstNonEmpty(
    addr.city,
    addr.town,
    addr.village,
    addr.municipality,
    addr.state_district,
    addr.county
  );
  const state = firstNonEmpty(addr.state, addr.region);
  const pincode = extractIndianPincode(addr.postcode, data.display_name);

  let addressLine1 = dedupeParts([...houseBits, ...roadBits]).join(', ');
  if (!addressLine1) {
    addressLine1 = dedupeParts([rawLandmark, areaBits[0]]).join(', ');
  }
  if (!addressLine1 && typeof data.display_name === 'string') {
    const rawParts = data.display_name
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && !/^\d{6}$/.test(s) && s.toLowerCase() !== 'india');
    addressLine1 = rawParts.slice(0, 2).join(', ');
  }

  const line1Lower = addressLine1.toLowerCase();
  const addressLine2 = areaBits
    .filter((part) => !line1Lower.includes(part.toLowerCase()))
    .slice(0, 3)
    .join(', ');

  const landmark =
    rawLandmark && !line1Lower.includes(rawLandmark.toLowerCase())
      ? rawLandmark
      : '';

  const formattedAddress =
    firstNonEmpty(data.display_name) ||
    dedupeParts([addressLine1, addressLine2, city, state, pincode]).join(', ');

  if (!formattedAddress && !city && !state) return null;

  return {
    formattedAddress,
    area: (area || city || 'Selected Location').slice(0, 120),
    addressLine1: addressLine1.slice(0, 200),
    addressLine2: addressLine2.slice(0, 200),
    landmark: landmark.slice(0, 120),
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
  };
}

function normalizeBigDataCloudReverseResult(data, lat, lng) {
  if (!data || typeof data !== 'object') return null;

  const locality = firstNonEmpty(data.locality);
  const city = firstNonEmpty(data.city, locality);
  const state = firstNonEmpty(data.principalSubdivision);
  const pincode = extractIndianPincode(data.postcode);

  const informative = Array.isArray(data.localityInfo?.informative)
    ? data.localityInfo.informative
        .map((entry) => firstNonEmpty(entry?.name))
        .filter(
          (name) =>
            name &&
            name.toLowerCase() !== 'india' &&
            name.toLowerCase() !== state.toLowerCase()
        )
    : [];

  const addressLine1 = firstNonEmpty(locality, informative[0], city);
  const addressLine2 = dedupeParts([
    informative[1],
    city && city.toLowerCase() !== addressLine1.toLowerCase() ? city : '',
  ]).join(', ');

  const formattedAddress = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ');

  if (!formattedAddress && !city && !state) return null;

  return {
    formattedAddress,
    area: (locality || city || state || 'Selected Location').slice(0, 120),
    addressLine1: addressLine1.slice(0, 200),
    addressLine2: addressLine2.slice(0, 200),
    landmark: '',
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
  };
}

function normalizeNominatimSearchItem(item) {
  const lat = Number(item?.lat);
  const lng = Number(item?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const addr = item.address && typeof item.address === 'object' ? item.address : {};
  const displayName = firstNonEmpty(item.display_name);
  const primaryText =
    firstNonEmpty(
      item.name,
      addr.neighbourhood,
      addr.suburb,
      addr.road,
      addr.city,
      addr.town,
      addr.village
    ) || displayName.split(',')[0].trim();

  const city = firstNonEmpty(
    addr.city,
    addr.town,
    addr.village,
    addr.municipality,
    addr.state_district,
    addr.county
  );
  const state = firstNonEmpty(addr.state, addr.region);
  const pincode = extractIndianPincode(addr.postcode, displayName);

  const secondaryParts = dedupeParts([
    addr.suburb && addr.suburb !== primaryText ? addr.suburb : '',
    city && city !== primaryText ? city : '',
    state,
    pincode,
  ]);

  return {
    displayName,
    primaryText,
    secondaryText: secondaryParts.join(', ') || displayName,
    lat,
    lng,
    pincode,
    city,
    state,
  };
}

function normalizeGoogleSearchItem(item) {
  const lat = Number(item?.geometry?.location?.lat);
  const lng = Number(item?.geometry?.location?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const comps = item.address_components || [];
  const displayName = firstNonEmpty(item.formatted_address);
  const primaryText =
    firstNonEmpty(
      findGoogleComponent(comps, ['point_of_interest', 'establishment']),
      findGoogleComponent(comps, ['sublocality_level_2', 'neighborhood']),
      findGoogleComponent(comps, ['sublocality_level_1', 'sublocality']),
      findGoogleComponent(comps, ['route']),
      findGoogleComponent(comps, ['locality'])
    ) || displayName.split(',')[0].trim();

  const city = firstNonEmpty(
    findGoogleComponent(comps, ['locality']),
    findGoogleComponent(comps, ['administrative_area_level_2'])
  );
  const state = findGoogleComponent(comps, ['administrative_area_level_1']);
  const pincode = extractIndianPincode(
    findGoogleComponent(comps, ['postal_code']),
    displayName
  );
  const secondaryText =
    dedupeParts([
      city && city !== primaryText ? city : '',
      state,
      pincode,
    ]).join(', ') || displayName;

  return {
    displayName,
    primaryText,
    secondaryText,
    lat,
    lng,
    pincode,
    city,
    state,
  };
}

/**
 * GET /api/location/reverse?lat=<num>&lng=<num>
 * Reverse geocodes coordinates into clean Indian address fields.
 */
exports.reverseGeocode = async (req, res, next) => {
  try {
    const coords = parseLatLng(req.query?.lat, req.query?.lng ?? req.query?.lon);
    if (!coords) {
      return res.status(400).json({
        success: false,
        message: 'Please provide valid numeric lat and lng coordinates.',
      });
    }

    const { lat, lng } = coords;
    const cacheKey = `rev:${lat.toFixed(5)},${lng.toFixed(5)}`;
    const cached = getCachedLocation(cacheKey);
    if (cached) {
      return res.status(200).json({ success: true, ...cached });
    }

    let resolved = null;
    const googleApiKey = String(process.env.GOOGLE_MAPS_API_KEY || '').trim();

    if (googleApiKey) {
      try {
        const googleUrl =
          `https://maps.googleapis.com/maps/api/geocode/json` +
          `?latlng=${encodeURIComponent(lat)},${encodeURIComponent(lng)}` +
          `&key=${encodeURIComponent(googleApiKey)}&language=en`;
        const gData = await fetchJsonWithTimeout(googleUrl, { timeoutMs: 8000 });
        if (gData?.status === 'OK' && Array.isArray(gData.results) && gData.results.length > 0) {
          resolved = normalizeGoogleReverseResult(gData.results[0], lat, lng);
        }
      } catch (err) {
        console.warn('[LocationReverse] Google Geocoding fallback triggered:', err.message);
      }
    }

    if (!resolved) {
      try {
        const nominatimUrl =
          `https://nominatim.openstreetmap.org/reverse` +
          `?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}` +
          `&addressdetails=1&accept-language=en`;
        const nData = await fetchJsonWithTimeout(nominatimUrl, {
          headers: {
            'User-Agent': NOMINATIM_USER_AGENT,
            Accept: 'application/json',
          },
          timeoutMs: 8000,
        });
        resolved = normalizeNominatimReverseResult(nData, lat, lng);
      } catch (err) {
        console.warn('[LocationReverse] Nominatim fallback triggered:', err.message);
      }
    }

    if (!resolved) {
      try {
        const bdcUrl =
          `https://api.bigdatacloud.net/data/reverse-geocode-client` +
          `?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lng)}&localityLanguage=en`;
        const bdcData = await fetchJsonWithTimeout(bdcUrl, { timeoutMs: 8000 });
        resolved = normalizeBigDataCloudReverseResult(bdcData, lat, lng);
      } catch (err) {
        console.warn('[LocationReverse] BigDataCloud failed:', err.message);
      }
    }

    if (!resolved) {
      return res.status(502).json({
        success: false,
        message: 'Unable to fetch address for these coordinates right now. Please enter address manually.',
      });
    }

    setCachedLocation(cacheKey, resolved);
    return res.status(200).json({ success: true, ...resolved });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/location/search?q=<text>
 * Forward geocodes Indian addresses, landmarks, areas, or pincodes.
 */
exports.searchLocations = async (req, res, next) => {
  try {
    const query = String(req.query?.q || '').trim();
    if (query.length < 2 || query.length > 120) {
      return res.status(400).json({
        success: false,
        message: 'Search query must be between 2 and 120 characters.',
      });
    }

    const cacheKey = `search:${query.toLowerCase()}`;
    const cached = getCachedLocation(cacheKey);
    if (cached) {
      return res.status(200).json({ success: true, results: cached });
    }

    let results = [];
    const googleApiKey = String(process.env.GOOGLE_MAPS_API_KEY || '').trim();

    if (googleApiKey) {
      try {
        const googleUrl =
          `https://maps.googleapis.com/maps/api/geocode/json` +
          `?address=${encodeURIComponent(query)}&components=country:IN&language=en` +
          `&key=${encodeURIComponent(googleApiKey)}`;
        const gData = await fetchJsonWithTimeout(googleUrl, { timeoutMs: 8000 });
        if (gData?.status === 'OK' && Array.isArray(gData.results)) {
          results = gData.results
            .slice(0, 6)
            .map(normalizeGoogleSearchItem)
            .filter(Boolean);
        }
      } catch (err) {
        console.warn('[LocationSearch] Google search fallback triggered:', err.message);
      }
    }

    if (results.length === 0) {
      try {
        const nominatimUrl =
          `https://nominatim.openstreetmap.org/search` +
          `?format=jsonv2&q=${encodeURIComponent(query)}&countrycodes=in&limit=6&addressdetails=1&accept-language=en`;
        const nData = await fetchJsonWithTimeout(nominatimUrl, {
          headers: {
            'User-Agent': NOMINATIM_USER_AGENT,
            Accept: 'application/json',
          },
          timeoutMs: 8000,
        });
        if (Array.isArray(nData)) {
          results = nData.map(normalizeNominatimSearchItem).filter(Boolean);
        }
      } catch (err) {
        console.warn('[LocationSearch] Nominatim search failed:', err.message);
        return res.status(502).json({
          success: false,
          message: 'Location search is temporarily unavailable. Please try again.',
        });
      }
    }

    setCachedLocation(cacheKey, results);
    return res.status(200).json({ success: true, results });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/location/pincode/:pincode
 * Looks up Indian city, district, state, and post office areas for a 6-digit pincode.
 */
exports.lookupPincode = async (req, res, next) => {
  try {
    const pincode = String(req.params?.pincode || '').trim();
    if (!INDIAN_PINCODE_REGEX.test(pincode)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 6-digit Indian pincode.',
      });
    }

    const cacheKey = `pin:${pincode}`;
    const cached = getCachedLocation(cacheKey);
    if (cached) {
      return res.status(200).json({ success: true, ...cached });
    }

    let rawData;
    try {
      rawData = await fetchJsonWithTimeout(
        `https://api.postalpincode.in/pincode/${encodeURIComponent(pincode)}`,
        {
          headers: { Accept: 'application/json' },
          timeoutMs: 6000,
        }
      );
    } catch (err) {
      console.warn('[PincodeLookup] PostalPincode lookup failed:', err.message);
      return res.status(502).json({
        success: false,
        message: 'Unable to look up pincode details right now.',
      });
    }

    const entry = Array.isArray(rawData) ? rawData[0] : null;
    const postOffices = Array.isArray(entry?.PostOffice) ? entry.PostOffice : [];

    if (!entry || entry.Status !== 'Success' || postOffices.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No location details found for this pincode.',
      });
    }

    const primary = postOffices[0];
    const district = firstNonEmpty(primary.District);
    const state = firstNonEmpty(primary.State);
    const city = firstNonEmpty(district, primary.Division, primary.Block);
    const areas = dedupeParts(postOffices.map((po) => po?.Name));

    const payload = {
      pincode,
      city,
      district,
      state,
      areas,
    };

    setCachedLocation(cacheKey, payload);
    return res.status(200).json({ success: true, ...payload });
  } catch (error) {
    next(error);
  }
};

exports._testHelpers = {
  locationCache,
  parseLatLng,
  extractIndianPincode,
  normalizeNominatimReverseResult,
  normalizeGoogleReverseResult,
  normalizeBigDataCloudReverseResult,
};
