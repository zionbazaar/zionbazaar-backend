const LOCATION_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const LOCATION_CACHE_MAX_ENTRIES = 1000;
const NOMINATIM_USER_AGENT = 'ZionBazaarStore/1.0 (support@zionbazaar.in)';
const INDIAN_PINCODE_REGEX = /^[1-9]\d{5}$/;
const REVERSE_GEOCODE_TIMEOUT_MS = 5000;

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
    addr.amenity,
    addr.shop,
  ]);
  const roadBits = dedupeParts([
    addr.road,
    addr.pedestrian,
    addr.footway,
    addr.path,
  ]);
  const granularAreaBits = dedupeParts([
    addr.neighbourhood,
    addr.quarter,
    addr.residential,
    addr.suburb,
  ]);
  const fallbackAreaBits = dedupeParts([
    addr.city_district,
    addr.locality,
    addr.hamlet,
    addr.village,
  ]);
  const areaBits = granularAreaBits.length > 0 ? granularAreaBits : fallbackAreaBits;

  const rawLandmark = firstNonEmpty(
    addr.landmark,
    addr.attraction,
    addr.amenity,
    addr.shop,
    addr.commercial,
    addr.industrial
  );
  const area = firstNonEmpty(
    addr.neighbourhood,
    addr.quarter,
    addr.residential,
    addr.suburb,
    addr.road,
    addr.city_district,
    addr.hamlet,
    addr.locality,
    addr.village,
    addr.town,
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

  const line1Segments = new Set(
    addressLine1
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const cityLower = city.toLowerCase();
  const addressLine2 = areaBits
    .filter((part) => {
      const lower = part.toLowerCase();
      return !line1Segments.has(lower) && (!cityLower || lower !== cityLower);
    })
    .slice(0, 3)
    .join(', ');

  const landmark =
    rawLandmark && !line1Segments.has(rawLandmark.toLowerCase())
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

  const adminEntries = Array.isArray(data.localityInfo?.administrative)
    ? [...data.localityInfo.administrative]
        .sort((a, b) => Number(b?.order || 0) - Number(a?.order || 0))
        .map((entry) => firstNonEmpty(entry?.name))
    : [];
  const informative = Array.isArray(data.localityInfo?.informative)
    ? data.localityInfo.informative.map((entry) => firstNonEmpty(entry?.name))
    : [];

  const areaCandidates = dedupeParts([...informative, ...adminEntries]).filter(
    (name) =>
      name &&
      name.toLowerCase() !== 'india' &&
      name.toLowerCase() !== state.toLowerCase()
  );

  const addressLine1 = firstNonEmpty(locality, areaCandidates[0], city, state);
  const addressLine2 = dedupeParts([
    areaCandidates.find((c) => c.toLowerCase() !== addressLine1.toLowerCase()),
    city && city.toLowerCase() !== addressLine1.toLowerCase() ? city : '',
  ]).join(', ');

  const formattedAddress = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ');

  if (!formattedAddress && !city && !state && !pincode) return null;

  return {
    formattedAddress,
    area: (locality || areaCandidates[0] || city || state || 'Selected Location').slice(0, 120),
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

function normalizePhotonReverseResult(data, lat, lng) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.features) || data.features.length === 0) {
    return null;
  }

  const props = data.features[0]?.properties;
  if (!props || typeof props !== 'object') return null;

  const rawName = firstNonEmpty(props.name);
  const houseNumber = firstNonEmpty(props.housenumber);
  const street = firstNonEmpty(props.street);
  const locality = firstNonEmpty(props.locality);
  const district = firstNonEmpty(props.district, props.suburb);
  const pincode = extractIndianPincode(props.postcode);
  const city = firstNonEmpty(
    props.city,
    props.town,
    props.village,
    props.county,
    pincode ? '' : district
  );
  const state = firstNonEmpty(props.state);
  const osmKey = String(props.osm_key || '').trim().toLowerCase();

  const isDistinctFromCityStateStreet =
    Boolean(rawName) &&
    rawName.toLowerCase() !== city.toLowerCase() &&
    rawName.toLowerCase() !== state.toLowerCase() &&
    rawName.toLowerCase() !== street.toLowerCase();

  const isPoiName =
    isDistinctFromCityStateStreet &&
    ['amenity', 'shop', 'building', 'office', 'tourism', 'leisure', 'healthcare', 'craft'].includes(osmKey);

  const isAreaName = isDistinctFromCityStateStreet && !isPoiName;

  const line1Parts = dedupeParts([
    houseNumber,
    isPoiName ? rawName : '',
    street,
  ]);
  if (line1Parts.length === 0) {
    line1Parts.push(...dedupeParts([locality, district, isAreaName ? rawName : '', city]));
  }
  const addressLine1 = line1Parts.join(', ');

  const line1Segments = new Set(
    addressLine1
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const cityLower = city.toLowerCase();
  const areaCandidates = dedupeParts([
    locality,
    district,
    isAreaName ? rawName : '',
  ]);
  const addressLine2 = areaCandidates
    .filter((part) => {
      const lower = part.toLowerCase();
      return !line1Segments.has(lower) && (!cityLower || lower !== cityLower);
    })
    .slice(0, 3)
    .join(', ');

  const landmark =
    isPoiName && !line1Segments.has(rawName.toLowerCase())
      ? rawName
      : '';

  const area = firstNonEmpty(
    locality,
    district,
    isAreaName ? rawName : '',
    street,
    isPoiName ? rawName : '',
    city,
    state
  );

  const formattedAddress = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ');

  if (!formattedAddress && !city && !state && !pincode) return null;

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

function normalizePhotonSearchItem(feature) {
  const coords = feature?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const props = feature.properties && typeof feature.properties === 'object' ? feature.properties : {};
  const countryCode = String(props.countrycode || '').trim().toUpperCase();
  const countryName = String(props.country || '').trim().toLowerCase();
  if ((countryCode && countryCode !== 'IN') || (countryName && countryName !== 'india')) {
    return null;
  }

  const city = firstNonEmpty(props.city, props.county, props.district);
  const state = firstNonEmpty(props.state);
  const pincode = extractIndianPincode(props.postcode);
  const primaryText = firstNonEmpty(
    props.name,
    props.street,
    props.locality,
    props.district,
    city,
    state
  );
  if (!primaryText) return null;

  const secondaryParts = dedupeParts([
    props.street && props.street !== primaryText ? props.street : '',
    props.locality && props.locality !== primaryText ? props.locality : '',
    props.district && props.district !== primaryText ? props.district : '',
    city && city !== primaryText ? city : '',
    state,
    pincode,
  ]);
  const secondaryText = secondaryParts.join(', ') || primaryText;
  const displayName = dedupeParts([primaryText, ...secondaryParts]).join(', ');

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

async function fetchIndianPincodeDetails(pincode) {
  const cleanPin = String(pincode || '').trim();
  if (!INDIAN_PINCODE_REGEX.test(cleanPin)) return null;

  const cacheKey = `pin:${cleanPin}`;
  const cached = getCachedLocation(cacheKey);
  if (cached) return cached;

  const rawData = await fetchJsonWithTimeout(
    `https://api.postalpincode.in/pincode/${encodeURIComponent(cleanPin)}`,
    {
      headers: { Accept: 'application/json' },
      timeoutMs: REVERSE_GEOCODE_TIMEOUT_MS,
    }
  );

  const entry = Array.isArray(rawData) ? rawData[0] : null;
  const postOffices = Array.isArray(entry?.PostOffice) ? entry.PostOffice : [];

  if (!entry || entry.Status !== 'Success' || postOffices.length === 0) {
    return null;
  }

  const primary = postOffices[0];
  const district = firstNonEmpty(primary.District);
  const state = firstNonEmpty(primary.State);
  const city = firstNonEmpty(district, primary.Division, primary.Block);
  const areas = dedupeParts(postOffices.map((po) => po?.Name));

  const payload = {
    pincode: cleanPin,
    city,
    district,
    state,
    areas,
  };

  setCachedLocation(cacheKey, payload);
  return payload;
}

async function enrichResolvedLocationFromPincode(resolved) {
  if (!resolved || typeof resolved !== 'object') return resolved;
  const cleanPin = String(resolved.pincode || '').trim();
  if (!INDIAN_PINCODE_REGEX.test(cleanPin)) return resolved;
  if (resolved.city && resolved.state) return resolved;

  try {
    const pinInfo = await fetchIndianPincodeDetails(cleanPin);
    if (!pinInfo) return resolved;

    const city = firstNonEmpty(resolved.city, pinInfo.city, pinInfo.district).slice(0, 80);
    const state = firstNonEmpty(resolved.state, pinInfo.state).slice(0, 80);
    const area = (
      resolved.area && resolved.area !== 'Selected Location'
        ? resolved.area
        : firstNonEmpty(pinInfo.areas?.[0], city, state, 'Selected Location')
    ).slice(0, 120);
    const addressLine1 = firstNonEmpty(resolved.addressLine1, area, city).slice(0, 200);
    const formattedAddress =
      dedupeParts([
        addressLine1,
        resolved.addressLine2,
        city,
        state,
        cleanPin,
      ]).join(', ') || resolved.formattedAddress;

    return {
      ...resolved,
      area,
      addressLine1,
      city,
      state,
      formattedAddress,
    };
  } catch (err) {
    console.warn('[LocationReverse] Pincode enrichment skipped:', err.message);
    return resolved;
  }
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
    // Round to 4 decimal places (~11m) so nearby repeated pin checks hit cache cleanly
    const cacheKey = `rev:${lat.toFixed(4)},${lng.toFixed(4)}`;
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
        const gData = await fetchJsonWithTimeout(googleUrl, { timeoutMs: REVERSE_GEOCODE_TIMEOUT_MS });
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
          `&zoom=18&addressdetails=1&accept-language=en`;
        const nData = await fetchJsonWithTimeout(nominatimUrl, {
          headers: {
            'User-Agent': NOMINATIM_USER_AGENT,
            Accept: 'application/json',
          },
          timeoutMs: REVERSE_GEOCODE_TIMEOUT_MS,
        });
        resolved = normalizeNominatimReverseResult(nData, lat, lng);
      } catch (err) {
        console.warn('[LocationReverse] Nominatim fallback triggered:', err.message);
      }
    }

    if (!resolved) {
      try {
        const photonUrl =
          `https://photon.komoot.io/reverse` +
          `?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&lang=en`;
        const pData = await fetchJsonWithTimeout(photonUrl, {
          headers: {
            'User-Agent': NOMINATIM_USER_AGENT,
            Accept: 'application/json',
          },
          timeoutMs: REVERSE_GEOCODE_TIMEOUT_MS,
        });
        resolved = normalizePhotonReverseResult(pData, lat, lng);
      } catch (err) {
        console.warn('[LocationReverse] Photon fallback triggered:', err.message);
      }
    }

    if (!resolved) {
      try {
        const bdcUrl =
          `https://api.bigdatacloud.net/data/reverse-geocode-client` +
          `?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lng)}&localityLanguage=en`;
        const bdcData = await fetchJsonWithTimeout(bdcUrl, { timeoutMs: REVERSE_GEOCODE_TIMEOUT_MS });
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

    resolved = await enrichResolvedLocationFromPincode(resolved);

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
      let nominatimFailed = false;
      try {
        const nominatimUrl =
          `https://nominatim.openstreetmap.org/search` +
          `?format=jsonv2&q=${encodeURIComponent(query)}&countrycodes=in&limit=6&addressdetails=1&accept-language=en`;
        const nData = await fetchJsonWithTimeout(nominatimUrl, {
          headers: {
            'User-Agent': NOMINATIM_USER_AGENT,
            Accept: 'application/json',
          },
          timeoutMs: REVERSE_GEOCODE_TIMEOUT_MS,
        });
        if (Array.isArray(nData)) {
          results = nData.map(normalizeNominatimSearchItem).filter(Boolean);
        }
      } catch (err) {
        nominatimFailed = true;
        console.warn('[LocationSearch] Nominatim search fallback triggered:', err.message);
      }

      if (results.length === 0) {
        try {
          const photonSearchUrl =
            `https://photon.komoot.io/api/?q=${encodeURIComponent(`${query} India`)}&limit=8&lang=en`;
          const pData = await fetchJsonWithTimeout(photonSearchUrl, {
            headers: {
              'User-Agent': NOMINATIM_USER_AGENT,
              Accept: 'application/json',
            },
            timeoutMs: REVERSE_GEOCODE_TIMEOUT_MS,
          });
          if (Array.isArray(pData?.features)) {
            results = pData.features
              .map(normalizePhotonSearchItem)
              .filter(Boolean)
              .slice(0, 6);
          }
        } catch (photonErr) {
          console.warn('[LocationSearch] Photon search failed:', photonErr.message);
          if (nominatimFailed) {
            return res.status(502).json({
              success: false,
              message: 'Location search is temporarily unavailable. Please try again.',
            });
          }
        }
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

    let payload;
    try {
      payload = await fetchIndianPincodeDetails(pincode);
    } catch (err) {
      console.warn('[PincodeLookup] PostalPincode lookup failed:', err.message);
      return res.status(502).json({
        success: false,
        message: 'Unable to look up pincode details right now.',
      });
    }

    if (!payload) {
      return res.status(404).json({
        success: false,
        message: 'No location details found for this pincode.',
      });
    }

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
  normalizePhotonReverseResult,
  normalizeGoogleReverseResult,
  normalizeBigDataCloudReverseResult,
  enrichResolvedLocationFromPincode,
};
