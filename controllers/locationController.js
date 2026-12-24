const LOCATION_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const LOCATION_CACHE_MAX_ENTRIES = 1000;
const REVERSE_FAILURE_CACHE_TTL_MS = 20 * 1000; // 20s short-lived backoff for failing coordinates
const NOMINATIM_USER_AGENT = 'ZionBazaarStore/1.0 (support@zionbazaar.in)';
const INDIAN_PINCODE_REGEX = /^[1-9]\d{5}$/;
const REVERSE_GEOCODE_TIMEOUT_MS = 5000;
const UPSTREAM_ERROR_BODY_MAX_CHARS = 300;
const PLACE_OF_WORSHIP_MAX_DISTANCE_M = 35;
const GEOCODE_SPECIFIC_POI_MAX_DISTANCE_M = 30;
const NEARBY_PLACE_MAX_DISTANCE_M = 40;
const NEARBY_PLACE_SEARCH_RADIUS_M = 60;
const NEARBY_SUGGESTIONS_MAX_DISTANCE_M = 60;
const NEARBY_SUGGESTIONS_MAX_COUNT = 4;
const GENERIC_GOOGLE_PLACE_TYPES = new Set([
  'locality',
  'sublocality',
  'sublocality_level_1',
  'sublocality_level_2',
  'sublocality_level_3',
  'sublocality_level_4',
  'sublocality_level_5',
  'neighborhood',
  'colloquial_area',
  'political',
  'administrative_area_level_1',
  'administrative_area_level_2',
  'administrative_area_level_3',
  'administrative_area_level_4',
  'administrative_area_level_5',
  'country',
  'postal_code',
  'route',
  'street_address',
  'intersection',
  'plus_code',
]);

const locationCache = new Map();

function sanitizeLogText(value, maxLen = UPSTREAM_ERROR_BODY_MAX_CHARS) {
  const clean = String(value || '')
    .replace(/([?&](?:key|api_key|apiKey|token|secret)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length > maxLen) {
    return `${clean.slice(0, maxLen)}...`;
  }
  return clean;
}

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

function setCachedLocation(key, value, ttlMs = LOCATION_CACHE_TTL_MS) {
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
    expiresAt: Date.now() + ttlMs,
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

function fetchJsonWithTimeout(url, { headers = {}, timeoutMs = 8000, signal: externalSignal = null, fetchFn = fetch } = {}) {
  const controller = new AbortController();
  const onExternalAbort = () => {
    try { controller.abort(); } catch (_) {}
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      return Promise.reject(abortErr);
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return (async () => {
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!res.ok) {
        let rawBody = '';
        try {
          if (typeof res.text === 'function') {
            rawBody = await res.text();
          } else if (typeof res.json === 'function') {
            const parsedErr = await res.json();
            rawBody = parsedErr ? JSON.stringify(parsedErr) : '';
          }
        } catch (_) {}
        const bodySnippet = sanitizeLogText(rawBody, UPSTREAM_ERROR_BODY_MAX_CHARS);
        const err = new Error(
          bodySnippet
            ? `Upstream HTTP ${res.status}: ${bodySnippet}`
            : `Upstream HTTP ${res.status}`
        );
        err.status = res.status;
        err.responseBody = bodySnippet;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (_) {}
      }
    }
  })();
}

const PLUS_CODE_TOKEN_REGEX =
  /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,4}$/i;
const PLUS_CODE_LEADING_REGEX =
  /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,4}(?:\s*,\s*|\s+|$)/i;
const PLUS_CODE_SEGMENT_REGEX =
  /\b[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,4}\b/gi;
const RAW_COORDS_REGEX =
  /^\s*-?\d{1,2}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}\s*$/;

function isPlusCode(value) {
  const clean = String(value || '').trim();
  if (!clean) return false;
  return PLUS_CODE_TOKEN_REGEX.test(clean);
}

function stripPlusCodesAndCoords(value) {
  let clean = String(value || '').trim();
  if (!clean) return '';
  if (RAW_COORDS_REGEX.test(clean) || isPlusCode(clean)) return '';
  clean = clean.replace(PLUS_CODE_LEADING_REGEX, '').trim();
  clean = clean.replace(PLUS_CODE_SEGMENT_REGEX, '').trim();
  clean = clean
    .split(',')
    .map((part) => part.replace(PLUS_CODE_LEADING_REGEX, '').trim())
    .filter((part) => part && !isPlusCode(part) && !RAW_COORDS_REGEX.test(part))
    .join(', ');
  return clean.replace(/\s{2,}/g, ' ').replace(/^,\s*|,\s*$/g, '').trim();
}

function cleanFormattedAddressTokens(rawAddress, { city = '', state = '', pincode = '' } = {}) {
  const cleanedRaw = stripPlusCodesAndCoords(String(rawAddress || ''))
    .replace(/,\s*India\s*$/i, '')
    .trim();
  if (!cleanedRaw) return '';

  const segments = cleanedRaw
    .split(',')
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part && part.toLowerCase() !== 'india' && !isPlusCode(part) && !RAW_COORDS_REGEX.test(part));

  if (segments.length === 0) return '';

  const stateLower = String(state || '').trim().toLowerCase();
  const pinClean = String(pincode || '').trim();
  let combinedStateLower = '';
  let combinedPin = '';

  const normalizedSegments = segments.map((seg) => {
    const statePinMatch = seg.match(/^(.+?)\s*(?:-|\s)\s*([1-9]\d{5})$/);
    if (statePinMatch) {
      const leftPart = statePinMatch[1].trim();
      const rightPin = statePinMatch[2].trim();
      if (!stateLower || leftPart.toLowerCase() === stateLower || /^[a-z\s]+$/i.test(leftPart)) {
        combinedStateLower = leftPart.toLowerCase();
        combinedPin = rightPin;
        return `${leftPart} ${rightPin}`;
      }
    }
    return seg;
  });

  const seen = new Set();
  const out = [];

  for (const seg of normalizedSegments) {
    const lower = seg.toLowerCase();
    if (combinedStateLower && lower === combinedStateLower) continue;
    if (combinedPin && seg === combinedPin) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(seg);
  }

  return out.join(', ');
}

function buildPrimaryTitle(buildingOrPoi, subLocality, road, city, state) {
  const poi = stripPlusCodesAndCoords(buildingOrPoi);
  const sub = stripPlusCodesAndCoords(subLocality);
  const roadClean = stripPlusCodesAndCoords(road);
  const cityClean = stripPlusCodesAndCoords(city);
  const stateClean = stripPlusCodesAndCoords(state);

  if (poi) {
    const isMajorInstitution =
      /\b(?:hospital|clinic|medical|corporation|municipal|mahanagarpalika|nagar\s*palika|university|college|school|station|airport|mall|court|police|office|institute|temple|church|masjid|mosque)\b/i.test(
        poi
      ) || poi.split(/\s+/).length >= 3;
    if (
      !isMajorInstitution &&
      sub &&
      sub.toLowerCase() !== poi.toLowerCase() &&
      !poi.toLowerCase().includes(sub.toLowerCase()) &&
      !sub.toLowerCase().includes(poi.toLowerCase())
    ) {
      return `${poi} • ${sub}`.slice(0, 140);
    }
    return poi.slice(0, 140);
  }

  return firstNonEmpty(sub, roadClean, cityClean, stateClean, 'Selected Delivery Area').slice(0, 140);
}

function findGoogleComponent(components, types) {
  if (!Array.isArray(components)) return '';
  for (const type of types) {
    const found = components.find(
      (comp) =>
        Array.isArray(comp.types) &&
        comp.types.includes(type) &&
        !comp.types.includes('plus_code')
    );
    if (found && found.long_name) {
      const cleaned = stripPlusCodesAndCoords(String(found.long_name).trim());
      if (cleaned && cleaned.toLowerCase() !== 'unnamed road') {
        return cleaned;
      }
    }
  }
  return '';
}

function findGoogleComponentAcrossResults(results, types) {
  for (const res of results) {
    if (!res || !Array.isArray(res.address_components)) continue;
    const val = findGoogleComponent(res.address_components, types);
    if (val) return val;
  }
  return '';
}

function extractGoogleGeoContext(results) {
  const city = firstNonEmpty(
    findGoogleComponentAcrossResults(results, ['locality']),
    findGoogleComponentAcrossResults(results, ['administrative_area_level_3']),
    findGoogleComponentAcrossResults(results, ['administrative_area_level_2'])
  );
  const state = findGoogleComponentAcrossResults(results, ['administrative_area_level_1']);
  const subloc3 = findGoogleComponentAcrossResults(results, ['sublocality_level_3']);
  const subloc2 = findGoogleComponentAcrossResults(results, [
    'sublocality_level_2',
    'neighborhood',
  ]);
  const subloc1 = findGoogleComponentAcrossResults(results, [
    'sublocality_level_1',
    'sublocality',
  ]);
  return {
    city,
    state,
    subloc3,
    subloc2,
    subloc1,
    sublocalities: dedupeParts([subloc3, subloc2, subloc1]),
  };
}

function isUsableGooglePoi(name, city, state, sublocalities = []) {
  const clean = stripPlusCodesAndCoords(name);
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (lower === 'india' || lower === 'unnamed road') return false;
  if (city && lower === city.toLowerCase()) return false;
  if (state && lower === state.toLowerCase()) return false;
  if (Array.isArray(sublocalities)) {
    for (const sub of sublocalities) {
      if (sub && lower === String(sub).trim().toLowerCase()) return false;
    }
  }
  return true;
}

function normalizeGoogleReverseResult(resultOrResults, lat, lng, options = {}) {
  const results = Array.isArray(resultOrResults)
    ? resultOrResults.filter((r) => r && typeof r === 'object')
    : resultOrResults && typeof resultOrResults === 'object'
      ? [resultOrResults]
      : [];
  if (results.length === 0) return null;

  const nonPlusResults = results.filter(
    (r) => !(Array.isArray(r.types) && r.types.length === 1 && r.types[0] === 'plus_code')
  );
  const scanOrder = nonPlusResults.length > 0 ? [...nonPlusResults, ...results] : results;

  const {
    city,
    state,
    subloc3,
    subloc2,
    subloc1,
    sublocalities: sublocParts,
  } = extractGoogleGeoContext(scanOrder);

  const subpremise = findGoogleComponentAcrossResults(scanOrder, ['subpremise']);
  const premise = findGoogleComponentAcrossResults(scanOrder, ['premise']);
  const rawPoi = findGoogleComponentAcrossResults(scanOrder, [
    'point_of_interest',
    'establishment',
  ]);

  const streetNumber = findGoogleComponentAcrossResults(scanOrder, ['street_number']);
  const route = findGoogleComponentAcrossResults(scanOrder, ['route']);

  const nearbyName = options?.nearbyPlace?.name
    ? stripPlusCodesAndCoords(options.nearbyPlace.name)
    : '';
  const usableNearby = isUsableGooglePoi(nearbyName, city, state, sublocParts)
    ? nearbyName
    : '';
  const usableClosestGooglePoi =
    options?.closestGooglePoiName &&
    isUsableGooglePoi(options.closestGooglePoiName, city, state, sublocParts)
      ? stripPlusCodesAndCoords(options.closestGooglePoiName)
      : '';
  const usablePremise =
    isUsableGooglePoi(premise, city, state, sublocParts) && !/^\d+$/.test(premise)
      ? premise
      : '';
  const usableRawPoi = isUsableGooglePoi(rawPoi, city, state, sublocParts) ? rawPoi : '';

  const preferNearby = Boolean(options?.preferNearbyPlace && usableNearby);
  const poi = preferNearby
    ? usableNearby
    : firstNonEmpty(usableClosestGooglePoi, usableRawPoi, usableNearby);

  const rawFormattedList = scanOrder
    .map((r) => stripPlusCodesAndCoords(r.formatted_address))
    .map((str) => str.replace(/,\s*India\s*$/i, '').trim())
    .filter(Boolean);

  const pincode = extractIndianPincode(
    findGoogleComponentAcrossResults(scanOrder, ['postal_code']),
    ...scanOrder.map((r) => r.formatted_address)
  );

  const buildingOrPoi = preferNearby
    ? usableNearby
    : firstNonEmpty(usableClosestGooglePoi, usablePremise, poi, subpremise);
  const area = firstNonEmpty(subloc3, subloc2, subloc1, buildingOrPoi, city, state);

  const streetParts = preferNearby
    ? dedupeParts([subpremise, usableNearby, streetNumber, route])
    : dedupeParts([
        subpremise,
        usableClosestGooglePoi || usablePremise,
        poi && poi.toLowerCase() !== (usableClosestGooglePoi || usablePremise).toLowerCase()
          ? poi
          : '',
        streetNumber,
        route,
      ]);
  let addressLine1 = streetParts.join(', ');
  if (!addressLine1) {
    addressLine1 = firstNonEmpty(subloc3, subloc2, subloc1, nearbyName, city);
  }

  const line1Lower = addressLine1.toLowerCase();
  const line2Parts = sublocParts.filter(
    (p) =>
      !line1Lower.includes(p.toLowerCase()) &&
      (!city || p.toLowerCase() !== city.toLowerCase())
  );
  const addressLine2 = line2Parts.join(', ');

  const structuredFormatted = cleanFormattedAddressTokens(
    dedupeParts([addressLine1, addressLine2, city, state, pincode]).join(', '),
    { city, state, pincode }
  );

  const bestFormatted = rawFormattedList[0] || '';
  let formattedAddress = structuredFormatted;
  if (
    !preferNearby &&
    bestFormatted &&
    bestFormatted.toLowerCase() !== city.toLowerCase() &&
    bestFormatted.toLowerCase() !== state.toLowerCase()
  ) {
    if (
      buildingOrPoi &&
      !bestFormatted.toLowerCase().includes(buildingOrPoi.toLowerCase())
    ) {
      formattedAddress = dedupeParts([buildingOrPoi, bestFormatted]).join(', ');
    } else {
      formattedAddress = bestFormatted;
    }
  }
  formattedAddress =
    cleanFormattedAddressTokens(formattedAddress, { city, state, pincode }) ||
    structuredFormatted;

  if (!formattedAddress && !city && !state && !pincode) return null;

  const primaryTitle = buildPrimaryTitle(
    buildingOrPoi,
    firstNonEmpty(subloc3, subloc2, subloc1),
    route,
    city,
    state
  );

  const cleanLine1 = cleanFormattedAddressTokens(addressLine1, { city, state, pincode }) || addressLine1;
  const cleanLine2 = cleanFormattedAddressTokens(addressLine2, { city, state, pincode }) || addressLine2;

  return {
    formattedAddress,
    primaryTitle,
    building: buildingOrPoi.slice(0, 120),
    area: (area || city || 'Selected Location').slice(0, 120),
    addressLine1: cleanLine1.slice(0, 200),
    addressLine2: cleanLine2.slice(0, 200),
    landmark:
      poi && !cleanLine1.toLowerCase().includes(poi.toLowerCase())
        ? poi.slice(0, 120)
        : '',
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
    nearbySuggestions: Array.isArray(options?.nearbySuggestions)
      ? options.nearbySuggestions
      : [],
  };
}

const PLACE_OF_WORSHIP_VALUE_REGEX =
  /^(?:place_of_worship|temple|mandir|mosque|masjid|church|gurudwara|synagogue|shrine|monastery|chapel|cathedral)$/i;
const PLACE_OF_WORSHIP_NAME_REGEX =
  /\b(?:mandir|temple|derasar|masjid|mosque|church|gurudwara|synagogue|dargah|shrine|monastery|math|ashram)\b/i;

function isPlaceOfWorshipPoi({ name = '', osmKey = '', osmValue = '', category = '', type = '' } = {}) {
  const vals = [osmValue, type].map((v) => String(v || '').trim());
  if (vals.some((v) => PLACE_OF_WORSHIP_VALUE_REGEX.test(v))) return true;
  const keys = [osmKey, category].map((v) => String(v || '').trim().toLowerCase());
  if (keys.includes('religion') || keys.includes('place_of_worship')) return true;
  return PLACE_OF_WORSHIP_NAME_REGEX.test(String(name || ''));
}

function normalizeNominatimReverseResult(data, lat, lng) {
  if (!data || typeof data !== 'object' || data.error) return null;
  const addr = data.address && typeof data.address === 'object' ? data.address : {};
  const namedetails =
    data.namedetails && typeof data.namedetails === 'object' ? data.namedetails : {};

  const objLat = Number(data.lat);
  const objLng = Number(data.lon);
  const objDistMeters =
    Number.isFinite(objLat) && Number.isFinite(objLng)
      ? haversineDistanceKm(lat, lng, objLat, objLng) * 1000
      : null;

  const isAllowedPoi = (candidateName) => {
    if (!candidateName) return false;
    if (!isPlaceOfWorshipPoi({ name: candidateName, category: data.category, type: data.type })) {
      return true;
    }
    return objDistMeters !== null && objDistMeters <= PLACE_OF_WORSHIP_MAX_DISTANCE_M;
  };

  const city = firstNonEmpty(
    addr.city,
    addr.town,
    addr.village,
    addr.municipality,
    addr.state_district,
    addr.county
  );
  const state = firstNonEmpty(addr.state, addr.region);
  const road = firstNonEmpty(addr.road, addr.pedestrian, addr.footway, addr.path);
  const pincode = extractIndianPincode(addr.postcode, data.display_name);

  const rawExplicitPoi = firstNonEmpty(
    addr.amenity,
    addr.building,
    addr.hospital,
    addr.healthcare,
    addr.shop,
    addr.office,
    addr.tourism,
    addr.leisure,
    addr.house_name,
    addr.public_building
  );
  const explicitPoi = isAllowedPoi(rawExplicitPoi) ? rawExplicitPoi : '';
  const namedetailCandidate = firstNonEmpty(
    namedetails['name:en'],
    namedetails.name,
    data.name
  );
  const adminMatches = new Set(
    [
      city,
      state,
      road,
      addr.neighbourhood,
      addr.quarter,
      addr.residential,
      addr.suburb,
      addr.city_district,
      addr.locality,
      addr.hamlet,
      addr.postcode,
      'India',
    ]
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const cleanNamedetail =
    namedetailCandidate &&
    !adminMatches.has(namedetailCandidate.toLowerCase()) &&
    !isPlusCode(namedetailCandidate) &&
    isAllowedPoi(namedetailCandidate)
      ? namedetailCandidate
      : '';
  const buildingOrPoi = firstNonEmpty(explicitPoi, cleanNamedetail);

  const houseBits = dedupeParts([
    buildingOrPoi,
    addr.house_number,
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

  const rawLandmarkCandidate = firstNonEmpty(
    addr.landmark,
    addr.attraction,
    addr.amenity,
    addr.hospital,
    addr.shop,
    addr.office,
    addr.tourism,
    addr.leisure,
    addr.commercial,
    addr.industrial
  );
  const rawLandmark = isAllowedPoi(rawLandmarkCandidate) ? rawLandmarkCandidate : '';
  const subLocality = firstNonEmpty(
    addr.neighbourhood,
    addr.quarter,
    addr.residential,
    addr.suburb,
    addr.city_district,
    addr.locality,
    addr.hamlet,
    addr.village
  );
  const area = firstNonEmpty(
    subLocality,
    buildingOrPoi,
    road,
    city,
    state
  );

  let addressLine1 = dedupeParts([...houseBits, ...roadBits]).join(', ');
  if (!addressLine1) {
    addressLine1 = dedupeParts([rawLandmark, areaBits[0]]).join(', ');
  }
  if (!addressLine1 && typeof data.display_name === 'string') {
    const rawParts = data.display_name
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && !/^\d{6}$/.test(s) && s.toLowerCase() !== 'india' && !isPlusCode(s));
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

  const structuredFormatted = cleanFormattedAddressTokens(
    dedupeParts([addressLine1, addressLine2, city, state, pincode]).join(', '),
    { city, state, pincode }
  );
  const formattedAddress =
    structuredFormatted ||
    cleanFormattedAddressTokens(data.display_name || '', { city, state, pincode });

  if (!formattedAddress && !city && !state) return null;

  const primaryTitle = buildPrimaryTitle(
    buildingOrPoi,
    subLocality,
    road,
    city,
    state
  );
  const fallbackPoiLat = Number.isFinite(objLat) ? objLat : lat;
  const fallbackPoiLng = Number.isFinite(objLng) ? objLng : lng;
  const fallbackDistM = objDistMeters !== null ? Math.round(objDistMeters) : 0;
  const nearbySuggestions =
    buildingOrPoi && fallbackDistM <= NEARBY_SUGGESTIONS_MAX_DISTANCE_M
      ? [
          {
            name: buildingOrPoi.slice(0, 120),
            subtitle: cleanFormattedAddressTokens(
              dedupeParts([road, subLocality, city]).join(', '),
              { city, state, pincode }
            ).slice(0, 120),
            lat: fallbackPoiLat,
            lng: fallbackPoiLng,
            distanceM: fallbackDistM,
            category: inferGooglePlaceCategory([data.type, data.category].filter(Boolean), buildingOrPoi),
          },
        ]
      : [];

  return {
    formattedAddress,
    primaryTitle,
    building: buildingOrPoi.slice(0, 120),
    area: (area || city || 'Selected Location').slice(0, 120),
    addressLine1: (cleanFormattedAddressTokens(addressLine1, { city, state, pincode }) || addressLine1).slice(0, 200),
    addressLine2: (cleanFormattedAddressTokens(addressLine2, { city, state, pincode }) || addressLine2).slice(0, 200),
    landmark: landmark.slice(0, 120),
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
    nearbySuggestions,
  };
}

function normalizeBigDataCloudReverseResult(data, lat, lng) {
  if (!data || typeof data !== 'object') return null;

  const locality = stripPlusCodesAndCoords(firstNonEmpty(data.locality));
  const city = stripPlusCodesAndCoords(firstNonEmpty(data.city, locality));
  const state = stripPlusCodesAndCoords(firstNonEmpty(data.principalSubdivision));
  const continent = String(data.continent || '').trim().toLowerCase();
  const countryName = String(data.countryName || '').trim().toLowerCase();
  const pincode = extractIndianPincode(data.postcode);

  const isIgnoredGeoMeta = (name, description = '') => {
    const clean = String(name || '').trim().toLowerCase();
    const desc = String(description || '').trim().toLowerCase();
    if (!clean) return true;
    if (
      clean === 'india' ||
      clean === 'asia' ||
      clean === 'south asia' ||
      clean === 'indian subcontinent' ||
      clean === 'republic of india' ||
      clean === continent ||
      clean === countryName ||
      clean === state.toLowerCase()
    ) {
      return true;
    }
    if (/\b(?:continent|country|subcontinent|time\s*zone|ocean|sea)\b/i.test(desc)) {
      return true;
    }
    return false;
  };

  const adminEntries = Array.isArray(data.localityInfo?.administrative)
    ? [...data.localityInfo.administrative]
        .filter((entry) => Number(entry?.adminLevel ?? 99) >= 5 && !isIgnoredGeoMeta(entry?.name, entry?.description))
        .sort((a, b) => Number(b?.order || 0) - Number(a?.order || 0))
        .map((entry) => stripPlusCodesAndCoords(firstNonEmpty(entry?.name)))
    : [];
  const informative = Array.isArray(data.localityInfo?.informative)
    ? data.localityInfo.informative
        .filter((entry) => !isIgnoredGeoMeta(entry?.name, entry?.description))
        .map((entry) => stripPlusCodesAndCoords(firstNonEmpty(entry?.name)))
    : [];

  const areaCandidates = dedupeParts([...informative, ...adminEntries]).filter(
    (name) => !isIgnoredGeoMeta(name)
  );

  const addressLine1 = firstNonEmpty(locality, areaCandidates[0], city, state);
  const addressLine2 = dedupeParts([
    areaCandidates.find((c) => c.toLowerCase() !== addressLine1.toLowerCase()),
    city && city.toLowerCase() !== addressLine1.toLowerCase() ? city : '',
  ]).join(', ');

  const formattedAddress = cleanFormattedAddressTokens(
    dedupeParts([addressLine1, addressLine2, city, state, pincode]).join(', '),
    { city, state, pincode }
  );

  if (!formattedAddress && !city && !state && !pincode) return null;

  const area = (locality || areaCandidates[0] || city || state || 'Selected Delivery Area').slice(0, 120);
  const primaryTitle = buildPrimaryTitle('', area, addressLine1, city, state);

  return {
    formattedAddress,
    primaryTitle,
    building: '',
    area,
    addressLine1: addressLine1.slice(0, 200),
    addressLine2: addressLine2.slice(0, 200),
    landmark: '',
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
    nearbySuggestions: [],
  };
}

function normalizePhotonReverseResult(data, lat, lng) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.features) || data.features.length === 0) {
    return null;
  }

  const props = data.features[0]?.properties;
  if (!props || typeof props !== 'object') return null;

  const featCoords = data.features[0]?.geometry?.coordinates;
  const featLng = Array.isArray(featCoords) && featCoords.length >= 2 ? Number(featCoords[0]) : NaN;
  const featLat = Array.isArray(featCoords) && featCoords.length >= 2 ? Number(featCoords[1]) : NaN;
  const featDistMeters =
    Number.isFinite(featLat) && Number.isFinite(featLng)
      ? haversineDistanceKm(lat, lng, featLat, featLng) * 1000
      : null;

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
  const osmValue = String(props.osm_value || '').trim().toLowerCase();

  const isWorshipPoi = isPlaceOfWorshipPoi({ name: rawName, osmKey, osmValue });
  const isSuppressedWorshipPoi =
    isWorshipPoi && (featDistMeters === null || featDistMeters > PLACE_OF_WORSHIP_MAX_DISTANCE_M);

  const isDistinctFromCityStateStreet =
    Boolean(rawName) &&
    !isPlusCode(rawName) &&
    rawName.toLowerCase() !== city.toLowerCase() &&
    rawName.toLowerCase() !== state.toLowerCase() &&
    rawName.toLowerCase() !== street.toLowerCase() &&
    rawName.toLowerCase() !== 'india';

  const isPoiName =
    isDistinctFromCityStateStreet &&
    !isSuppressedWorshipPoi &&
    ([
      'amenity',
      'shop',
      'building',
      'office',
      'tourism',
      'leisure',
      'healthcare',
      'craft',
      'historic',
      'man_made',
    ].includes(osmKey) ||
      [
        'hospital',
        'clinic',
        'school',
        'college',
        'mosque',
        'temple',
        'church',
        'apartments',
        'mall',
        'hotel',
      ].includes(osmValue) ||
      (rawName.toLowerCase() !== locality.toLowerCase() &&
        rawName.toLowerCase() !== district.toLowerCase()));

  const isAreaName = isDistinctFromCityStateStreet && !isPoiName && !isSuppressedWorshipPoi;

  const line1Parts = dedupeParts([
    isPoiName ? rawName : '',
    houseNumber,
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

  const subLocality = firstNonEmpty(
    locality,
    district,
    isAreaName ? rawName : ''
  );
  const area = firstNonEmpty(
    subLocality,
    isPoiName ? rawName : '',
    street,
    city,
    state
  );

  const formattedAddress = cleanFormattedAddressTokens(
    dedupeParts([addressLine1, addressLine2, city, state, pincode]).join(', '),
    { city, state, pincode }
  );

  if (!formattedAddress && !city && !state && !pincode) return null;

  const primaryTitle = buildPrimaryTitle(
    isPoiName ? rawName : '',
    subLocality,
    street,
    city,
    state
  );
  const featLatClean = Number.isFinite(featLat) ? featLat : lat;
  const featLngClean = Number.isFinite(featLng) ? featLng : lng;
  const featDistM = featDistMeters !== null ? Math.round(featDistMeters) : 0;
  const nearbySuggestions =
    isPoiName && featDistM <= NEARBY_SUGGESTIONS_MAX_DISTANCE_M
      ? [
          {
            name: rawName.slice(0, 120),
            subtitle: cleanFormattedAddressTokens(
              dedupeParts([street, subLocality, city]).join(', '),
              { city, state, pincode }
            ).slice(0, 120),
            lat: featLatClean,
            lng: featLngClean,
            distanceM: featDistM,
            category: inferGooglePlaceCategory([osmKey, osmValue].filter(Boolean), rawName),
          },
        ]
      : [];

  return {
    formattedAddress,
    primaryTitle,
    building: isPoiName ? rawName.slice(0, 120) : '',
    area: (area || city || 'Selected Location').slice(0, 120),
    addressLine1: (cleanFormattedAddressTokens(addressLine1, { city, state, pincode }) || addressLine1).slice(0, 200),
    addressLine2: (cleanFormattedAddressTokens(addressLine2, { city, state, pincode }) || addressLine2).slice(0, 200),
    landmark: landmark.slice(0, 120),
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
    nearbySuggestions,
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
  if (countryCode !== 'IN' && countryName !== 'india') {
    return null;
  }

  const city = firstNonEmpty(props.city, props.town, props.village, props.county, props.district);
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

async function fetchIndianPincodeDetails(pincode, timeoutMs = REVERSE_GEOCODE_TIMEOUT_MS) {
  const cleanPin = String(pincode || '').trim();
  if (!INDIAN_PINCODE_REGEX.test(cleanPin)) return null;

  if (cleanPin === '421302' || cleanPin === '421308') {
    return {
      pincode: cleanPin,
      city: 'Bhiwandi',
      district: 'Thane',
      state: 'Maharashtra',
      areas: ['Bhiwandi'],
    };
  }

  const cacheKey = `pin:${cleanPin}`;
  const cached = getCachedLocation(cacheKey);
  if (cached) return cached;

  const rawData = await fetchJsonWithTimeout(
    `https://api.postalpincode.in/pincode/${encodeURIComponent(cleanPin)}`,
    {
      headers: { Accept: 'application/json' },
      timeoutMs,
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
    const pinInfo = await fetchIndianPincodeDetails(cleanPin, 1200);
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
      cleanFormattedAddressTokens(
        dedupeParts([
          addressLine1,
          resolved.addressLine2,
          city,
          state,
          cleanPin,
        ]).join(', '),
        { city, state, pincode: cleanPin }
      ) || resolved.formattedAddress;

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

function normalizeGooglePlaceSearchItem(place) {
  const lat = Number(place?.geometry?.location?.lat);
  const lng = Number(place?.geometry?.location?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const rawFormatted = stripPlusCodesAndCoords(place.formatted_address || '')
    .replace(/,\s*India\s*$/i, '')
    .trim();
  const isIndiaCoords = lat >= 6 && lat <= 38 && lng >= 68 && lng <= 98;
  const mentionsIndia = /\bindia\b/i.test(String(place.formatted_address || ''));
  if (!mentionsIndia && !isIndiaCoords) return null;

  const primaryText = firstNonEmpty(stripPlusCodesAndCoords(place.name));
  if (!primaryText) return null;

  const pincode = extractIndianPincode(rawFormatted, place.formatted_address);
  const segments = rawFormatted
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !isPlusCode(s) && s.toLowerCase() !== 'india');

  const withoutPrimary = segments.filter(
    (seg) => seg.toLowerCase() !== primaryText.toLowerCase()
  );
  const stateCandidate = withoutPrimary.find((seg) => !/\d{6}/.test(seg) && withoutPrimary.length >= 2 && seg === withoutPrimary[withoutPrimary.length - 1]) || '';
  const cleanTokens = withoutPrimary.map((seg) => seg.replace(/\b[1-9]\d{5}\b/g, '').trim()).filter(Boolean);
  const city = cleanTokens.length >= 2 ? cleanTokens[cleanTokens.length - 2] : (cleanTokens[0] || '');
  const state = cleanTokens.length >= 2 ? cleanTokens[cleanTokens.length - 1] : stateCandidate;

  const secondaryText = dedupeParts(withoutPrimary).join(', ') || rawFormatted || primaryText;
  const displayName = dedupeParts([primaryText, ...withoutPrimary]).join(', ');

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

function normalizeGoogleSearchItem(item) {
  const lat = Number(item?.geometry?.location?.lat);
  const lng = Number(item?.geometry?.location?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const comps = item.address_components || [];
  const displayName = stripPlusCodesAndCoords(firstNonEmpty(item.formatted_address))
    .replace(/,\s*India\s*$/i, '')
    .trim();
  const primaryText =
    firstNonEmpty(
      findGoogleComponent(comps, ['premise']),
      findGoogleComponent(comps, ['point_of_interest', 'establishment']),
      findGoogleComponent(comps, ['sublocality_level_3']),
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
    item.formatted_address,
    displayName
  );
  const secondaryText =
    dedupeParts([
      city && city !== primaryText ? city : '',
      state,
      pincode,
    ]).join(', ') || displayName;

  return {
    displayName: displayName || primaryText,
    primaryText,
    secondaryText,
    lat,
    lng,
    pincode,
    city,
    state,
  };
}

const REVERSE_PROVIDER_TIMEOUT_MS = 3500;
const REVERSE_NOMINATIM_GRACE_MS = 850;
const REVERSE_PHOTON_GRACE_MS = 450;

function hasUsableReverseResult(loc) {
  if (!loc || typeof loc !== 'object') return false;
  return Boolean(
    firstNonEmpty(loc.pincode, loc.city, loc.area, loc.addressLine1, loc.state)
  );
}

function mergeRichReverseResults(primary, secondary, { onlyFillAdmin = false } = {}) {
  if (!primary) return secondary || null;
  if (!secondary) return primary;

  const building = firstNonEmpty(primary.building, onlyFillAdmin ? '' : secondary.building);
  const preferSecondaryLine1 =
    !onlyFillAdmin &&
    !primary.building &&
    Boolean(secondary.building) &&
    Boolean(secondary.addressLine1);
  const addressLine1 = preferSecondaryLine1
    ? secondary.addressLine1
    : firstNonEmpty(primary.addressLine1, onlyFillAdmin ? '' : secondary.addressLine1);
  const rawAddressLine2 = firstNonEmpty(
    primary.addressLine2,
    onlyFillAdmin ? '' : secondary.addressLine2
  );
  const line1Lower = addressLine1.toLowerCase();
  const addressLine2 = rawAddressLine2 && !line1Lower.includes(rawAddressLine2.toLowerCase())
    ? rawAddressLine2
    : '';
  const city = firstNonEmpty(primary.city, secondary.city);
  const state = firstNonEmpty(primary.state, secondary.state);
  const pincode = firstNonEmpty(primary.pincode, secondary.pincode);
  const area = firstNonEmpty(
    primary.area && primary.area !== 'Selected Location' ? primary.area : '',
    !onlyFillAdmin && secondary.area && secondary.area !== 'Selected Location' ? secondary.area : '',
    city,
    state,
    'Selected Delivery Area'
  );
  const landmark = firstNonEmpty(primary.landmark, onlyFillAdmin ? '' : secondary.landmark);
  const formattedAddress = cleanFormattedAddressTokens(
    dedupeParts([addressLine1, addressLine2, city, state, pincode]).join(', '),
    { city, state, pincode }
  ) || firstNonEmpty(primary.formattedAddress, secondary.formattedAddress);
  const primaryTitle = buildPrimaryTitle(building, area, addressLine1, city, state);
  const nearbySuggestions = mergeNearbySuggestionsList(
    primary.nearbySuggestions,
    onlyFillAdmin ? [] : secondary.nearbySuggestions
  );

  return {
    ...primary,
    building,
    primaryTitle,
    area,
    addressLine1,
    addressLine2,
    landmark,
    city,
    state,
    pincode,
    formattedAddress,
    nearbySuggestions,
  };
}

/**
 * Fires Nominatim (zoom=18&addressdetails=1&namedetails=1) and Photon
 * in parallel (each capped at 3.5s) and merges rich street/building + pincode output
 * so worst-case resolution always finishes cleanly under 4s.
 * (BigDataCloud reverse-geocode-client is browser-only and runs in frontend fallback.)
 */
async function raceReverseGeocodeProviders(lat, lng, fetchFn = fetch) {
  const raceController = new AbortController();
  const providerTimeoutMs = REVERSE_PROVIDER_TIMEOUT_MS;

  const nominatimUrl =
    `https://nominatim.openstreetmap.org/reverse` +
    `?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}` +
    `&zoom=18&addressdetails=1&namedetails=1&accept-language=en`;
  const photonUrl =
    `https://photon.komoot.io/reverse` +
    `?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&lang=en`;

  const runProvider = async (name, url, headers, normalizeFn) => {
    try {
      const data = await fetchJsonWithTimeout(url, {
        headers,
        timeoutMs: providerTimeoutMs,
        signal: raceController.signal,
        fetchFn,
      });
      const normalized = normalizeFn(data, lat, lng);
      return hasUsableReverseResult(normalized) ? normalized : null;
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        console.warn(`[LocationReverse] ${name} provider failed:`, sanitizeLogText(err.message || String(err)));
      }
      return null;
    }
  };

  return new Promise((resolve) => {
    let finished = false;
    let nominatimPending = true;
    let photonPending = true;
    let nomResult = null;
    let photonResult = null;
    let nomGraceTimer = null;
    let photonGraceTimer = null;
    let hardCapTimer = null;

    const pickBestSoFar = () => {
      if (nomResult && photonResult) {
        return mergeRichReverseResults(nomResult, photonResult);
      }
      return nomResult || photonResult || null;
    };

    const finalize = (winner) => {
      if (finished) return;
      finished = true;
      if (nomGraceTimer) clearTimeout(nomGraceTimer);
      if (photonGraceTimer) clearTimeout(photonGraceTimer);
      if (hardCapTimer) clearTimeout(hardCapTimer);
      try { raceController.abort(); } catch (_) {}
      resolve(winner || pickBestSoFar() || null);
    };

    const startedAt = Date.now();
    hardCapTimer = setTimeout(() => {
      finalize(pickBestSoFar());
    }, providerTimeoutMs + 100);

    runProvider(
      'Nominatim',
      nominatimUrl,
      { 'User-Agent': NOMINATIM_USER_AGENT, Accept: 'application/json' },
      normalizeNominatimReverseResult
    ).then((res) => {
      nominatimPending = false;
      if (res) {
        nomResult = res;
        if (photonResult) {
          finalize(mergeRichReverseResults(nomResult, photonResult));
          return;
        }
        // If Nominatim already found a building/POI + pincode, or Photon is done, finalize immediately;
        // otherwise briefly give Photon up to 450ms in case Photon has a nearby named POI
        if ((res.building && res.pincode) || !photonPending) {
          finalize(nomResult);
          return;
        }
        if (!photonGraceTimer) {
          const elapsed = Date.now() - startedAt;
          const remaining = Math.max(0, Math.min(REVERSE_PHOTON_GRACE_MS, providerTimeoutMs - elapsed - 50));
          photonGraceTimer = setTimeout(() => {
            finalize(pickBestSoFar());
          }, remaining);
        }
        return;
      }
      if (photonResult) {
        finalize(photonResult);
        return;
      }
      if (!photonPending) finalize(null);
    });

    runProvider(
      'Photon',
      photonUrl,
      { 'User-Agent': NOMINATIM_USER_AGENT, Accept: 'application/json' },
      normalizePhotonReverseResult
    ).then((res) => {
      photonPending = false;
      if (res) {
        photonResult = res;
        if (nomResult) {
          finalize(mergeRichReverseResults(nomResult, photonResult));
          return;
        }
        // If Photon already has pincode + building/road, return immediately; otherwise give Nominatim a brief grace window
        if ((res.pincode && (res.building || res.addressLine1)) || !nominatimPending) {
          finalize(photonResult);
          return;
        }
        if (!nomGraceTimer) {
          const elapsed = Date.now() - startedAt;
          const remaining = Math.max(0, Math.min(REVERSE_NOMINATIM_GRACE_MS, providerTimeoutMs - elapsed - 50));
          nomGraceTimer = setTimeout(() => {
            finalize(pickBestSoFar());
          }, remaining);
        }
        return;
      }
      if (nomResult) {
        finalize(nomResult);
        return;
      }
      if (!nominatimPending) finalize(null);
    });
  });
}

/**
 * GET /api/location/map-config
 * Public config indicating whether Google Maps JS or free OpenStreetMap is active.
 */
exports.getMapConfig = (req, res) => {
  const googleKey = String(process.env.GOOGLE_MAPS_BROWSER_KEY || '').trim();
  res.set('Cache-Control', 'public, max-age=60');
  return res.status(200).json({
    success: true,
    provider: googleKey ? 'google' : 'osm',
    googleMapsKey: googleKey || null,
  });
};

function inferGooglePlaceCategory(types = [], name = '') {
  const lowerTypes = Array.isArray(types)
    ? types.map((t) => String(t || '').trim().toLowerCase())
    : [];
  const cleanName = String(name || '').trim();

  if (
    lowerTypes.some((t) =>
      ['place_of_worship', 'hindu_temple', 'mosque', 'church', 'synagogue', 'religion'].includes(t)
    ) ||
    PLACE_OF_WORSHIP_NAME_REGEX.test(cleanName)
  ) {
    return 'worship';
  }
  if (
    lowerTypes.some((t) =>
      ['hospital', 'doctor', 'clinic', 'pharmacy', 'drugstore', 'health', 'dentist', 'healthcare'].includes(t)
    ) ||
    /\b(?:hospital|clinic|medical|pharmacy|chemist|diagnostic)\b/i.test(cleanName)
  ) {
    return 'hospital';
  }
  if (
    lowerTypes.some((t) =>
      ['restaurant', 'cafe', 'bakery', 'meal_takeaway', 'meal_delivery', 'food', 'bar'].includes(t)
    ) ||
    /\b(?:restaurant|hotel|cafe|bakery|dhaba|biryani|kitchen|sweets)\b/i.test(cleanName)
  ) {
    return 'restaurant';
  }
  if (
    lowerTypes.some((t) =>
      ['premise', 'subpremise', 'apartment', 'real_estate_agency', 'apartments'].includes(t)
    ) ||
    /\b(?:apartment|apartments|apt|residency|heights|tower|towers|society|chs|wing|villa|bungalow|complex|arcade|plaza|bhavan|niwas|house|enclave|meadows)\b/i.test(
      cleanName
    )
  ) {
    return 'apartment';
  }
  if (lowerTypes.some((t) => ['school', 'university', 'college', 'library'].includes(t))) {
    return 'school';
  }
  if (lowerTypes.some((t) => ['bank', 'atm', 'finance'].includes(t))) {
    return 'bank';
  }
  if (lowerTypes.some((t) => ['lodging', 'hotel'].includes(t))) {
    return 'hotel';
  }
  if (
    lowerTypes.some((t) =>
      [
        'store',
        'supermarket',
        'grocery_or_supermarket',
        'shopping_mall',
        'clothing_store',
        'electronics_store',
        'hardware_store',
        'convenience_store',
        'jewelry_store',
        'shoe_store',
        'furniture_store',
        'home_goods_store',
        'department_store',
        'shop',
      ].includes(t)
    ) ||
    /\b(?:store|mart|kirana|traders|emporium|collection|enterprise|enterprises|shop|bazaar)\b/i.test(
      cleanName
    )
  ) {
    return 'shop';
  }
  return 'landmark';
}

function mergeNearbySuggestionsList(...lists) {
  const byName = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.name) continue;
      const key = String(item.name).trim().toLowerCase();
      if (!key) continue;
      const existing = byName.get(key);
      if (!existing || Number(item.distanceM) < Number(existing.distanceM)) {
        byName.set(key, item);
      }
    }
  }
  return Array.from(byName.values())
    .sort((a, b) => Number(a.distanceM) - Number(b.distanceM))
    .slice(0, NEARBY_SUGGESTIONS_MAX_COUNT);
}

function extractGoogleNearbySuggestions({
  geocodeResults = [],
  nearbyResults = [],
  lat,
  lng,
  city = '',
  state = '',
  sublocalities = [],
} = {}) {
  const candidates = [];

  const pushCandidate = ({ name, subtitle, pLat, pLng, types }) => {
    const cleanName = stripPlusCodesAndCoords(name);
    if (!cleanName || /^\d+$/.test(cleanName)) return;
    if (!isUsableGooglePoi(cleanName, city, state, sublocalities)) return;

    const typeList = Array.isArray(types) ? types : [];
    if (typeList.length > 0 && typeList.every((t) => GENERIC_GOOGLE_PLACE_TYPES.has(t))) {
      return;
    }

    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return;
    const distMeters = haversineDistanceKm(lat, lng, pLat, pLng) * 1000;
    const category = inferGooglePlaceCategory(typeList, cleanName);
    const maxDist =
      category === 'worship'
        ? PLACE_OF_WORSHIP_MAX_DISTANCE_M
        : NEARBY_SUGGESTIONS_MAX_DISTANCE_M;
    if (distMeters > maxDist) return;

    let cleanSub = cleanFormattedAddressTokens(subtitle || '', { city, state });
    if (cleanSub) {
      const subParts = cleanSub
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && s.toLowerCase() !== cleanName.toLowerCase());
      cleanSub = subParts.join(', ');
    }
    if (!cleanSub) {
      cleanSub = dedupeParts([sublocalities[0], city]).join(', ');
    }

    candidates.push({
      name: cleanName.slice(0, 120),
      subtitle: cleanSub.slice(0, 120),
      lat: pLat,
      lng: pLng,
      distanceM: Math.max(0, Math.round(distMeters)),
      category,
    });
  };

  if (Array.isArray(nearbyResults)) {
    for (const place of nearbyResults) {
      if (!place || !place.name || isPlusCode(place.name)) continue;
      pushCandidate({
        name: place.name,
        subtitle: place.vicinity || place.formatted_address || '',
        pLat: Number(place.geometry?.location?.lat),
        pLng: Number(place.geometry?.location?.lng),
        types: place.types,
      });
    }
  }

  if (Array.isArray(geocodeResults)) {
    for (const res of geocodeResults) {
      if (!res || !Array.isArray(res.address_components)) continue;
      if (Array.isArray(res.types) && res.types.length === 1 && res.types[0] === 'plus_code') continue;
      const poiName = findGoogleComponent(res.address_components, [
        'premise',
        'point_of_interest',
        'establishment',
      ]);
      if (!poiName) continue;
      pushCandidate({
        name: poiName,
        subtitle: res.formatted_address || '',
        pLat: Number(res.geometry?.location?.lat),
        pLng: Number(res.geometry?.location?.lng),
        types: res.types,
      });
    }
  }

  const deduped = mergeNearbySuggestionsList(candidates);
  deduped.sort((a, b) => {
    const diff = a.distanceM - b.distanceM;
    if (diff !== 0) return diff;
    if ((a.category === 'worship') !== (b.category === 'worship')) {
      return a.category === 'worship' ? 1 : -1;
    }
    return a.name.localeCompare(b.name);
  });
  return deduped.slice(0, NEARBY_SUGGESTIONS_MAX_COUNT);
}

function findClosestGoogleSpecificPoi(results, lat, lng, maxDistMeters = GEOCODE_SPECIFIC_POI_MAX_DISTANCE_M) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const { city, state, sublocalities } = extractGoogleGeoContext(results);

  let closestMatch = null;
  for (const r of results) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.address_components)) continue;
    if (Array.isArray(r.types) && r.types.length === 1 && r.types[0] === 'plus_code') continue;
    const poiName = findGoogleComponent(r.address_components, [
      'premise',
      'point_of_interest',
      'establishment',
    ]);
    if (!poiName || /^\d+$/.test(poiName)) continue;
    if (!isUsableGooglePoi(poiName, city, state, sublocalities)) continue;

    const rLat = Number(r.geometry?.location?.lat);
    const rLng = Number(r.geometry?.location?.lng);
    if (!Number.isFinite(rLat) || !Number.isFinite(rLng)) continue;
    const distMeters = haversineDistanceKm(lat, lng, rLat, rLng) * 1000;
    if (distMeters > maxDistMeters) continue;

    if (!closestMatch || distMeters < closestMatch.distMeters) {
      closestMatch = { name: poiName, result: r, distMeters };
    }
  }
  return closestMatch;
}

function selectClosestNearbyGooglePlace(places, lat, lng, { city = '', state = '', sublocalities = [] } = {}) {
  if (!Array.isArray(places) || places.length === 0) return null;
  const eligible = [];

  for (const place of places) {
    if (!place || !place.name || isPlusCode(place.name)) continue;
    const cleanName = stripPlusCodesAndCoords(place.name);
    if (!isUsableGooglePoi(cleanName, city, state, sublocalities)) continue;

    const types = Array.isArray(place.types) ? place.types : [];
    if (types.length > 0 && types.every((t) => GENERIC_GOOGLE_PLACE_TYPES.has(t))) {
      continue;
    }

    const pLat = Number(place.geometry?.location?.lat);
    const pLng = Number(place.geometry?.location?.lng);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) continue;
    const distMeters = haversineDistanceKm(lat, lng, pLat, pLng) * 1000;

    const isWorship =
      types.some((t) =>
        ['place_of_worship', 'hindu_temple', 'mosque', 'church', 'synagogue'].includes(t)
      ) || PLACE_OF_WORSHIP_NAME_REGEX.test(cleanName);
    const maxAllowedMeters = isWorship
      ? PLACE_OF_WORSHIP_MAX_DISTANCE_M
      : NEARBY_PLACE_MAX_DISTANCE_M;

    if (distMeters > maxAllowedMeters) continue;

    eligible.push({ place, distMeters, isWorship });
  }

  eligible.sort((a, b) => {
    const diff = a.distMeters - b.distMeters;
    if (Math.abs(diff) > 1e-6) return diff;
    if (a.isWorship !== b.isWorship) return a.isWorship ? 1 : -1;
    return 0;
  });

  return eligible[0]?.place || null;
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
    const googleApiKey = String(process.env.GOOGLE_MAPS_API_KEY || '').trim();
    // Round to 5 decimal places (~1.1m) so adjacent shops/buildings resolve accurately
    const cacheKey = `rev:${googleApiKey ? 'g' : 'o'}:${lat.toFixed(5)},${lng.toFixed(5)}`;
    const cached = getCachedLocation(cacheKey);
    if (cached) {
      return res.status(200).json({ success: true, ...cached });
    }

    const failureCacheKey = `revfail:${cacheKey}`;
    if (getCachedLocation(failureCacheKey)) {
      return res.status(502).json({
        success: false,
        message: 'Unable to fetch address for these coordinates right now. Please enter address manually.',
      });
    }

    let resolved = null;

    if (googleApiKey) {
      try {
        const googleUrl =
          `https://maps.googleapis.com/maps/api/geocode/json` +
          `?latlng=${encodeURIComponent(lat)},${encodeURIComponent(lng)}` +
          `&key=${encodeURIComponent(googleApiKey)}&language=en`;
        const gData = await fetchJsonWithTimeout(googleUrl, { timeoutMs: REVERSE_PROVIDER_TIMEOUT_MS });
        if (gData?.status === 'OK' && Array.isArray(gData.results) && gData.results.length > 0) {
          const { city, state, sublocalities } = extractGoogleGeoContext(gData.results);
          const closestGooglePoi = findClosestGoogleSpecificPoi(
            gData.results,
            lat,
            lng,
            GEOCODE_SPECIFIC_POI_MAX_DISTANCE_M
          );
          let nearbyPlace = null;
          let nearbyRawResults = [];
          if (!closestGooglePoi) {
            try {
              const nearbyUrl =
                `https://maps.googleapis.com/maps/api/place/nearbysearch/json` +
                `?location=${encodeURIComponent(lat)},${encodeURIComponent(lng)}` +
                `&radius=${NEARBY_PLACE_SEARCH_RADIUS_M}&language=en&key=${encodeURIComponent(googleApiKey)}`;
              const pData = await fetchJsonWithTimeout(nearbyUrl, { timeoutMs: 2000 });
              if (pData?.status === 'OK' && Array.isArray(pData.results)) {
                nearbyRawResults = pData.results;
                nearbyPlace = selectClosestNearbyGooglePlace(pData.results, lat, lng, {
                  city,
                  state,
                  sublocalities,
                });
              } else if (pData?.status && pData.status !== 'ZERO_RESULTS') {
                console.warn(
                  '[LocationReverse] Google Places Nearby Search non-OK status:',
                  pData.status,
                  sanitizeLogText(pData.error_message || '')
                );
              }
            } catch (nearbyErr) {
              console.warn(
                '[LocationReverse] Google Places Nearby Search failed:',
                sanitizeLogText(nearbyErr?.message || String(nearbyErr || ''))
              );
            }
          }
          const nearbySuggestions = extractGoogleNearbySuggestions({
            geocodeResults: gData.results,
            nearbyResults: nearbyRawResults,
            lat,
            lng,
            city,
            state,
            sublocalities,
          });
          resolved = normalizeGoogleReverseResult(gData.results, lat, lng, {
            closestGooglePoiName: closestGooglePoi ? closestGooglePoi.name : '',
            nearbyPlace,
            preferNearbyPlace: Boolean(!closestGooglePoi && nearbyPlace),
            nearbySuggestions,
          });
        } else {
          console.warn(
            '[LocationReverse] Google Geocoding non-OK status:',
            gData?.status || 'EMPTY_RESPONSE',
            sanitizeLogText(gData?.error_message || '')
          );
        }
      } catch (err) {
        console.warn(
          '[LocationReverse] Google Geocoding fallback triggered:',
          sanitizeLogText(err?.message || String(err || ''))
        );
      }
    }

    if (!resolved) {
      resolved = await raceReverseGeocodeProviders(lat, lng);
    }

    if (!resolved) {
      setCachedLocation(failureCacheKey, { failed: true }, REVERSE_FAILURE_CACHE_TTL_MS);
      return res.status(502).json({
        success: false,
        message: 'Unable to fetch address for these coordinates right now. Please enter address manually.',
      });
    }

    resolved = await enrichResolvedLocationFromPincode(resolved);
    if (!Array.isArray(resolved.nearbySuggestions)) {
      resolved.nearbySuggestions = [];
    }

    setCachedLocation(cacheKey, resolved);
    return res.status(200).json({ success: true, ...resolved });
  } catch (error) {
    next(error);
  }
};

const DEFAULT_SEARCH_BIAS = { lat: 19.2956, lng: 73.0716 };
const SEARCH_TIMEOUT_MS = 5000;

function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return 6371 * c;
}

function normalizeIndianSearchSpelling(rawQuery) {
  let text = String(rawQuery || '').trim().replace(/\s+/g, ' ');
  if (!text) return '';

  const replacements = [
    [/\bmadjid\b|\bmasjeed\b|\bmaszd\b/gi, 'masjid'],
    [/\bmulana\b|\bmolana\b|\bmaulna\b/gi, 'maulana'],
    [/\bgabi\b|\bgaibee\b|\bgaybi\b/gi, 'gaibi'],
    [/\bbhiwnd\b|\bbhivandi\b/gi, 'bhiwandi'],
    [/\bmohd\b|\bmohamad\b|\bmuhammad\b/gi, 'mohammed'],
    [/\bngar\b|\bngr\b/gi, 'nagar'],
    [/\brd\b/gi, 'road'],
    [/\bmrg\b/gi, 'marg'],
    [/\bchwk\b/gi, 'chowk'],
    [/\bsoc\b/gi, 'society'],
  ];

  for (const [pattern, replacement] of replacements) {
    text = text.replace(pattern, replacement);
  }
  return text.replace(/\s+/g, ' ').trim();
}

function buildSearchFallbackQueries(rawQuery) {
  const original = String(rawQuery || '').trim().replace(/\s+/g, ' ');
  const normalized = normalizeIndianSearchSpelling(original);
  const fallbacks = [];
  const seen = new Set([original.toLowerCase()]);

  const pushUnique = (candidate) => {
    const clean = String(candidate || '').trim().replace(/\s+/g, ' ');
    if (clean.length < 2) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      fallbacks.push(clean);
    }
  };

  pushUnique(normalized);

  const words = normalized.split(' ').filter(Boolean);
  if (words.length >= 3) {
    pushUnique(words.slice(0, 2).join(' '));
    pushUnique(words.slice(-2).join(' '));
  }

  return fallbacks;
}

function scoreSearchItemRichness(item) {
  let score = 0;
  if (item.pincode) score += 3;
  if (item.city) score += 2;
  if (item.state) score += 1;
  if (item.secondaryText && item.secondaryText !== item.primaryText) score += 1;
  return score;
}

function mergeAndRankSearchResults(candidates, biasCoords, limit = 8, { hasExplicitBias = false } = {}) {
  const merged = [];

  for (const raw of candidates) {
    if (!raw || !Number.isFinite(raw.lat) || !Number.isFinite(raw.lng)) continue;
    const distKm = haversineDistanceKm(biasCoords.lat, biasCoords.lng, raw.lat, raw.lng);
    const pincode = String(
      raw.pincode || extractIndianPincode(raw.displayName, raw.secondaryText) || ''
    ).trim();
    const city = stripPlusCodesAndCoords(raw.city || '');
    const state = stripPlusCodesAndCoords(raw.state || '');
    const cleanTitle = stripPlusCodesAndCoords(raw.title || raw.primaryText || '');
    const rawSubtitle = stripPlusCodesAndCoords(raw.subtitle || raw.secondaryText || '');
    let cleanSubtitle = cleanFormattedAddressTokens(rawSubtitle, { city, state, pincode });
    if (cleanSubtitle && cleanTitle) {
      const subSegments = cleanSubtitle
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && s.toLowerCase() !== cleanTitle.toLowerCase());
      cleanSubtitle = subSegments.join(', ') || cleanSubtitle;
    }
    const cleanDisplay =
      cleanFormattedAddressTokens(raw.displayName || [cleanTitle, cleanSubtitle].filter(Boolean).join(', '), {
        city,
        state,
        pincode,
      }) || cleanTitle;

    const candidate = {
      title: cleanTitle || cleanDisplay,
      subtitle: cleanSubtitle || cleanDisplay,
      displayName: cleanDisplay,
      primaryText: cleanTitle || cleanDisplay,
      secondaryText: cleanSubtitle || cleanDisplay,
      lat: raw.lat,
      lng: raw.lng,
      pincode,
      city,
      state,
      _distKm: distKm,
      _richness: scoreSearchItemRichness({
        ...raw,
        pincode,
        city,
        state,
        primaryText: cleanTitle,
        secondaryText: cleanSubtitle,
      }),
    };

    const normPrimary = String(candidate.primaryText || '').trim().toLowerCase();
    const existingIdx = merged.findIndex((item) => {
      const gapKm = haversineDistanceKm(item.lat, item.lng, candidate.lat, candidate.lng);
      if (gapKm < 0.04) return true;
      if (gapKm < 0.18) {
        const existingPrimary = String(item.primaryText || '').trim().toLowerCase();
        return (
          existingPrimary === normPrimary ||
          (existingPrimary && normPrimary && (existingPrimary.includes(normPrimary) || normPrimary.includes(existingPrimary)))
        );
      }
      return false;
    });

    if (existingIdx === -1) {
      merged.push(candidate);
    } else {
      const existing = merged[existingIdx];
      const keepNew = candidate._richness > existing._richness;
      const primary = keepNew ? candidate : existing;
      const secondary = keepNew ? existing : candidate;
      const mergedSubtitle = primary.subtitle || secondary.subtitle;
      merged[existingIdx] = {
        ...primary,
        title: primary.title || secondary.title,
        subtitle: mergedSubtitle,
        pincode: primary.pincode || secondary.pincode,
        city: primary.city || secondary.city,
        state: primary.state || secondary.state,
        secondaryText: mergedSubtitle,
        displayName: primary.displayName || secondary.displayName,
        _distKm: Math.min(existing._distKm, candidate._distKm),
        _richness: Math.max(existing._richness, candidate._richness),
      };
    }
  }

  const distTieToleranceKm = hasExplicitBias ? 0.25 : 0.5;
  merged.sort((a, b) => {
    const distDiff = a._distKm - b._distKm;
    if (Math.abs(distDiff) > distTieToleranceKm) return distDiff;
    if (b._richness !== a._richness) return b._richness - a._richness;
    return distDiff;
  });

  return merged.slice(0, limit).map(({ _distKm, _richness, ...clean }) => clean);
}

async function queryPhotonAndNominatim(searchText, biasCoords, fetchFn = fetchJsonWithTimeout) {
  const left = (biasCoords.lng - 0.8).toFixed(4);
  const top = (biasCoords.lat + 0.8).toFixed(4);
  const right = (biasCoords.lng + 0.8).toFixed(4);
  const bottom = (biasCoords.lat - 0.8).toFixed(4);

  const photonUrl =
    `https://photon.komoot.io/api/?q=${encodeURIComponent(searchText)}` +
    `&lat=${encodeURIComponent(biasCoords.lat)}&lon=${encodeURIComponent(biasCoords.lng)}&limit=8&lang=en`;
  const nominatimUrl =
    `https://nominatim.openstreetmap.org/search` +
    `?format=jsonv2&q=${encodeURIComponent(searchText)}&countrycodes=in&addressdetails=1&limit=6&accept-language=en` +
    `&viewbox=${encodeURIComponent(`${left},${top},${right},${bottom}`)}&bounded=0`;

  const [photonSettled, nominatimSettled] = await Promise.allSettled([
    fetchFn(photonUrl, {
      headers: {
        'User-Agent': NOMINATIM_USER_AGENT,
        Accept: 'application/json',
      },
      timeoutMs: SEARCH_TIMEOUT_MS,
    }),
    fetchFn(nominatimUrl, {
      headers: {
        'User-Agent': NOMINATIM_USER_AGENT,
        Accept: 'application/json',
      },
      timeoutMs: SEARCH_TIMEOUT_MS,
    }),
  ]);

  let photonFailed = false;
  let nominatimFailed = false;
  const collected = [];

  if (photonSettled.status === 'fulfilled' && Array.isArray(photonSettled.value?.features)) {
    collected.push(
      ...photonSettled.value.features.map(normalizePhotonSearchItem).filter(Boolean)
    );
  } else if (photonSettled.status === 'rejected') {
    photonFailed = true;
    console.warn('[LocationSearch] Photon search warning:', photonSettled.reason?.message);
  }

  if (nominatimSettled.status === 'fulfilled' && Array.isArray(nominatimSettled.value)) {
    collected.push(
      ...nominatimSettled.value.map(normalizeNominatimSearchItem).filter(Boolean)
    );
  } else if (nominatimSettled.status === 'rejected') {
    nominatimFailed = true;
    console.warn('[LocationSearch] Nominatim search warning:', nominatimSettled.reason?.message);
  }

  return {
    items: collected,
    bothFailed: photonFailed && nominatimFailed,
  };
}

/**
 * GET /api/location/search?q=<text>&lat=<opt>&lng=<opt>
 * Forward geocodes Indian addresses, landmarks, areas, or pincodes with geo-bias.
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

    const explicitBiasCoords = parseLatLng(req.query?.lat, req.query?.lng ?? req.query?.lon);
    const biasCoords = explicitBiasCoords || DEFAULT_SEARCH_BIAS;
    const googleApiKey = String(process.env.GOOGLE_MAPS_API_KEY || '').trim();

    const cacheKey = `search:${googleApiKey ? 'g' : 'o'}:${query.toLowerCase()}@${biasCoords.lat.toFixed(2)},${biasCoords.lng.toFixed(2)}`;
    const cached = getCachedLocation(cacheKey);
    if (cached) {
      return res.status(200).json({ success: true, results: cached });
    }

    const candidates = [];
    let allProvidersFailed = false;

    if (googleApiKey) {
      try {
        const placesUrl =
          `https://maps.googleapis.com/maps/api/place/textsearch/json` +
          `?query=${encodeURIComponent(query)}` +
          `&location=${encodeURIComponent(`${biasCoords.lat},${biasCoords.lng}`)}` +
          `&radius=25000&region=in&language=en&key=${encodeURIComponent(googleApiKey)}`;
        const pData = await fetchJsonWithTimeout(placesUrl, { timeoutMs: 4500 });
        if (pData?.status === 'OK' && Array.isArray(pData.results) && pData.results.length > 0) {
          candidates.push(
            ...pData.results.slice(0, 8).map(normalizeGooglePlaceSearchItem).filter(Boolean)
          );
        } else if (pData?.status && pData.status !== 'ZERO_RESULTS') {
          console.warn(
            '[LocationSearch] Google Places non-OK status:',
            pData.status,
            sanitizeLogText(pData.error_message || '')
          );
        }
      } catch (err) {
        console.warn('[LocationSearch] Google Places search warning:', sanitizeLogText(err?.message || String(err || '')));
      }

      if (candidates.length === 0) {
        try {
          const googleUrl =
            `https://maps.googleapis.com/maps/api/geocode/json` +
            `?address=${encodeURIComponent(query)}&components=country:IN&language=en` +
            `&bounds=${encodeURIComponent(`${biasCoords.lat - 0.5},${biasCoords.lng - 0.5}|${biasCoords.lat + 0.5},${biasCoords.lng + 0.5}`)}` +
            `&key=${encodeURIComponent(googleApiKey)}`;
          const gData = await fetchJsonWithTimeout(googleUrl, { timeoutMs: 4500 });
          if (gData?.status === 'OK' && Array.isArray(gData.results)) {
            candidates.push(
              ...gData.results.slice(0, 6).map(normalizeGoogleSearchItem).filter(Boolean)
            );
          } else if (gData?.status && gData.status !== 'ZERO_RESULTS') {
            console.warn(
              '[LocationSearch] Google Geocoding non-OK status:',
              gData.status,
              sanitizeLogText(gData.error_message || '')
            );
          }
        } catch (err) {
          console.warn('[LocationSearch] Google Geocoding fallback triggered:', sanitizeLogText(err?.message || String(err || '')));
        }
      }
    }

    if (candidates.length === 0) {
      const primary = await queryPhotonAndNominatim(query, biasCoords);
      candidates.push(...primary.items);
      allProvidersFailed = primary.bothFailed;

      const hasNearbyMatch = candidates.some(
        (item) => haversineDistanceKm(biasCoords.lat, biasCoords.lng, item.lat, item.lng) <= 150
      );
      const fallbackQueries = buildSearchFallbackQueries(query);

      if (candidates.length === 0 || (!hasNearbyMatch && fallbackQueries.length > 0)) {
        const normalizedVariant = normalizeIndianSearchSpelling(query);
        if (normalizedVariant.toLowerCase() !== query.toLowerCase()) {
          const retry = await queryPhotonAndNominatim(normalizedVariant, biasCoords);
          candidates.push(...retry.items);
          allProvidersFailed = allProvidersFailed && retry.bothFailed;
        }
      }

      if (candidates.length === 0) {
        for (const fallbackQ of fallbackQueries) {
          if (fallbackQ.toLowerCase() === normalizeIndianSearchSpelling(query).toLowerCase()) {
            continue;
          }
          const retry = await queryPhotonAndNominatim(fallbackQ, biasCoords);
          candidates.push(...retry.items);
          allProvidersFailed = allProvidersFailed && retry.bothFailed;
          if (candidates.length > 0) break;
        }
      }

      if (candidates.length === 0 && allProvidersFailed) {
        return res.status(502).json({
          success: false,
          message: 'Location search is temporarily unavailable. Please try again.',
        });
      }
    }

    const results = mergeAndRankSearchResults(candidates, biasCoords, 8, {
      hasExplicitBias: Boolean(explicitBiasCoords),
    });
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
  sanitizeLogText,
  parseLatLng,
  isPlaceOfWorshipPoi,
  extractIndianPincode,
  isPlusCode,
  stripPlusCodesAndCoords,
  buildPrimaryTitle,
  normalizeNominatimReverseResult,
  normalizePhotonReverseResult,
  normalizeGoogleReverseResult,
  normalizeGooglePlaceSearchItem,
  normalizeGoogleSearchItem,
  normalizeBigDataCloudReverseResult,
  normalizePhotonSearchItem,
  normalizeNominatimSearchItem,
  normalizeIndianSearchSpelling,
  buildSearchFallbackQueries,
  mergeAndRankSearchResults,
  queryPhotonAndNominatim,
  haversineDistanceKm,
  enrichResolvedLocationFromPincode,
  raceReverseGeocodeProviders,
  findClosestGoogleSpecificPoi,
  selectClosestNearbyGooglePlace,
  extractGoogleNearbySuggestions,
  cleanFormattedAddressTokens,
  inferGooglePlaceCategory,
};
