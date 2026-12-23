const LOCATION_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const LOCATION_CACHE_MAX_ENTRIES = 1000;
const REVERSE_FAILURE_CACHE_TTL_MS = 20 * 1000; // 20s short-lived backoff for failing coordinates
const NOMINATIM_USER_AGENT = 'ZionBazaarStore/1.0 (support@zionbazaar.in)';
const INDIAN_PINCODE_REGEX = /^[1-9]\d{5}$/;
const REVERSE_GEOCODE_TIMEOUT_MS = 5000;
const UPSTREAM_ERROR_BODY_MAX_CHARS = 300;
const PLACE_OF_WORSHIP_MAX_DISTANCE_M = 35;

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

function isUsableGooglePoi(name, city, state) {
  const clean = stripPlusCodesAndCoords(name);
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (lower === 'india' || lower === 'unnamed road') return false;
  if (city && lower === city.toLowerCase()) return false;
  if (state && lower === state.toLowerCase()) return false;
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

  const city = firstNonEmpty(
    findGoogleComponentAcrossResults(scanOrder, ['locality']),
    findGoogleComponentAcrossResults(scanOrder, ['administrative_area_level_3']),
    findGoogleComponentAcrossResults(scanOrder, ['administrative_area_level_2'])
  );
  const state = findGoogleComponentAcrossResults(scanOrder, ['administrative_area_level_1']);

  const subpremise = findGoogleComponentAcrossResults(scanOrder, ['subpremise']);
  const premise = findGoogleComponentAcrossResults(scanOrder, ['premise']);
  const rawPoi = findGoogleComponentAcrossResults(scanOrder, [
    'point_of_interest',
    'establishment',
  ]);
  const nearbyName = options?.nearbyPlace?.name
    ? stripPlusCodesAndCoords(options.nearbyPlace.name)
    : '';
  const poi = firstNonEmpty(
    isUsableGooglePoi(rawPoi, city, state) ? rawPoi : '',
    isUsableGooglePoi(nearbyName, city, state) ? nearbyName : ''
  );

  const streetNumber = findGoogleComponentAcrossResults(scanOrder, ['street_number']);
  const route = findGoogleComponentAcrossResults(scanOrder, ['route']);
  const subloc3 = findGoogleComponentAcrossResults(scanOrder, ['sublocality_level_3']);
  const subloc2 = findGoogleComponentAcrossResults(scanOrder, [
    'sublocality_level_2',
    'neighborhood',
  ]);
  const subloc1 = findGoogleComponentAcrossResults(scanOrder, [
    'sublocality_level_1',
    'sublocality',
  ]);

  const rawFormattedList = scanOrder
    .map((r) => stripPlusCodesAndCoords(r.formatted_address))
    .map((str) => str.replace(/,\s*India\s*$/i, '').trim())
    .filter(Boolean);

  const pincode = extractIndianPincode(
    findGoogleComponentAcrossResults(scanOrder, ['postal_code']),
    ...scanOrder.map((r) => r.formatted_address)
  );

  const buildingOrPoi = firstNonEmpty(
    isUsableGooglePoi(premise, city, state) ? premise : '',
    poi,
    subpremise
  );
  const area = firstNonEmpty(subloc3, subloc2, subloc1, buildingOrPoi, city, state);

  const streetParts = dedupeParts([
    subpremise,
    premise,
    poi && poi.toLowerCase() !== premise.toLowerCase() ? poi : '',
    streetNumber,
    route,
  ]);
  let addressLine1 = streetParts.join(', ');
  if (!addressLine1) {
    addressLine1 = firstNonEmpty(subloc3, subloc2, subloc1, nearbyName, city);
  }

  const line1Lower = addressLine1.toLowerCase();
  const sublocParts = dedupeParts([subloc3, subloc2, subloc1]);
  const line2Parts = sublocParts.filter(
    (p) =>
      !line1Lower.includes(p.toLowerCase()) &&
      (!city || p.toLowerCase() !== city.toLowerCase())
  );
  const addressLine2 = line2Parts.join(', ');

  const structuredFormatted = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ');

  const bestFormatted = rawFormattedList[0] || '';
  let formattedAddress = structuredFormatted;
  if (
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
  formattedAddress = stripPlusCodesAndCoords(formattedAddress) || structuredFormatted;

  if (!formattedAddress && !city && !state && !pincode) return null;

  const primaryTitle = buildPrimaryTitle(
    buildingOrPoi,
    firstNonEmpty(subloc3, subloc2, subloc1),
    route,
    city,
    state
  );

  return {
    formattedAddress,
    primaryTitle,
    building: buildingOrPoi.slice(0, 120),
    area: (area || city || 'Selected Location').slice(0, 120),
    addressLine1: addressLine1.slice(0, 200),
    addressLine2: addressLine2.slice(0, 200),
    landmark:
      poi && !line1Lower.includes(poi.toLowerCase())
        ? poi.slice(0, 120)
        : '',
    city: city.slice(0, 80),
    state: state.slice(0, 80),
    pincode,
    lat,
    lng,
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

  const structuredFormatted = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ');
  const formattedAddress =
    structuredFormatted ||
    stripPlusCodesAndCoords(String(data.display_name || '').replace(/,\s*India\s*$/i, ''));

  if (!formattedAddress && !city && !state) return null;

  const primaryTitle = buildPrimaryTitle(
    buildingOrPoi,
    subLocality,
    road,
    city,
    state
  );

  return {
    formattedAddress,
    primaryTitle,
    building: buildingOrPoi.slice(0, 120),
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

  const formattedAddress = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ');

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

  const formattedAddress = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ');

  if (!formattedAddress && !city && !state && !pincode) return null;

  const primaryTitle = buildPrimaryTitle(
    isPoiName ? rawName : '',
    subLocality,
    street,
    city,
    state
  );

  return {
    formattedAddress,
    primaryTitle,
    building: isPoiName ? rawName.slice(0, 120) : '',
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
  const formattedAddress = dedupeParts([
    addressLine1,
    addressLine2,
    city,
    state,
    pincode,
  ]).join(', ') || firstNonEmpty(primary.formattedAddress, secondary.formattedAddress);
  const primaryTitle = buildPrimaryTitle(building, area, addressLine1, city, state);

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

function hasGoogleBuildingOrPoiResult(results) {
  if (!Array.isArray(results)) return false;
  return results.some((r) =>
    Array.isArray(r?.address_components) &&
    r.address_components.some(
      (c) =>
        Array.isArray(c.types) &&
        c.types.some((t) => ['premise', 'point_of_interest', 'establishment'].includes(t)) &&
        !isPlusCode(c.long_name)
    )
  );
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
    // Round to 4 decimal places (~11m) so nearby repeated pin checks hit cache cleanly
    const cacheKey = `rev:${googleApiKey ? 'g' : 'o'}:${lat.toFixed(4)},${lng.toFixed(4)}`;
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
          let nearbyPlace = null;
          if (!hasGoogleBuildingOrPoiResult(gData.results)) {
            try {
              const nearbyUrl =
                `https://maps.googleapis.com/maps/api/place/nearbysearch/json` +
                `?location=${encodeURIComponent(lat)},${encodeURIComponent(lng)}` +
                `&radius=35&language=en&key=${encodeURIComponent(googleApiKey)}`;
              const pData = await fetchJsonWithTimeout(nearbyUrl, { timeoutMs: 1800 });
              if (pData?.status === 'OK' && Array.isArray(pData.results)) {
                const eligiblePlaces = pData.results.filter((place) => {
                  if (!place || !place.name || isPlusCode(place.name)) return false;
                  const types = Array.isArray(place.types) ? place.types : [];
                  if (types.every((t) =>
                    ['locality', 'political', 'administrative_area_level_1', 'administrative_area_level_2', 'country'].includes(t)
                  )) {
                    return false;
                  }
                  const isWorship =
                    types.some((t) =>
                      ['place_of_worship', 'hindu_temple', 'mosque', 'church', 'synagogue'].includes(t)
                    ) || PLACE_OF_WORSHIP_NAME_REGEX.test(place.name);
                  if (isWorship) {
                    const pLat = Number(place.geometry?.location?.lat);
                    const pLng = Number(place.geometry?.location?.lng);
                    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return false;
                    return haversineDistanceKm(lat, lng, pLat, pLng) * 1000 <= PLACE_OF_WORSHIP_MAX_DISTANCE_M;
                  }
                  return true;
                });
                nearbyPlace =
                  eligiblePlaces.find((place) => {
                    const types = Array.isArray(place.types) ? place.types : [];
                    return !types.some((t) =>
                      ['place_of_worship', 'hindu_temple', 'mosque', 'church', 'synagogue'].includes(t)
                    ) && !PLACE_OF_WORSHIP_NAME_REGEX.test(place.name);
                  }) ||
                  eligiblePlaces[0] ||
                  null;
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
          resolved = normalizeGoogleReverseResult(gData.results, lat, lng, { nearbyPlace });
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

function mergeAndRankSearchResults(candidates, biasCoords, limit = 8) {
  const merged = [];

  for (const raw of candidates) {
    if (!raw || !Number.isFinite(raw.lat) || !Number.isFinite(raw.lng)) continue;
    const distKm = haversineDistanceKm(biasCoords.lat, biasCoords.lng, raw.lat, raw.lng);
    const candidate = {
      displayName: raw.displayName,
      primaryText: raw.primaryText,
      secondaryText: raw.secondaryText,
      lat: raw.lat,
      lng: raw.lng,
      pincode: raw.pincode || '',
      city: raw.city || '',
      state: raw.state || '',
      _distKm: distKm,
      _richness: scoreSearchItemRichness(raw),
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
      merged[existingIdx] = {
        ...primary,
        pincode: primary.pincode || secondary.pincode,
        city: primary.city || secondary.city,
        state: primary.state || secondary.state,
        secondaryText: primary.secondaryText || secondary.secondaryText,
        displayName: primary.displayName || secondary.displayName,
        _distKm: Math.min(existing._distKm, candidate._distKm),
        _richness: Math.max(existing._richness, candidate._richness),
      };
    }
  }

  merged.sort((a, b) => {
    const distDiff = a._distKm - b._distKm;
    if (Math.abs(distDiff) > 0.5) return distDiff;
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

    const biasCoords =
      parseLatLng(req.query?.lat, req.query?.lng ?? req.query?.lon) || DEFAULT_SEARCH_BIAS;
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

    const results = mergeAndRankSearchResults(candidates, biasCoords, 8);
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
};
