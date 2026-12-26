import { Platform } from 'react-native';
import * as Location from 'expo-location';
import { AppStorage } from '../lib/storage';
import type { Expense } from '../types/database';

export type LocationSource = 'gps' | 'nearby' | 'search' | 'recent' | 'manual' | 'map';

export type PlaceCategory = 'all' | 'cafe' | 'food' | 'fuel' | 'hotel' | 'shop' | 'bank' | 'medical';

export interface PlaceCategoryOption {
  id: PlaceCategory;
  label: string;
  icon: string;
  color: string;
}

export const PLACE_CATEGORIES: PlaceCategoryOption[] = [
  { id: 'all', label: 'All', icon: 'sparkles', color: '#4A90E2' },
  { id: 'cafe', label: 'Cafes', icon: 'cafe', color: '#D97706' },
  { id: 'food', label: 'Food', icon: 'restaurant', color: '#EA580C' },
  { id: 'fuel', label: 'Petrol', icon: 'car', color: '#EF4444' },
  { id: 'hotel', label: 'Hotels', icon: 'bed', color: '#8B5CF6' },
  { id: 'shop', label: 'Shops', icon: 'bag-handle', color: '#10B981' },
  { id: 'bank', label: 'ATM/Bank', icon: 'card', color: '#0284C7' },
  { id: 'medical', label: 'Medical', icon: 'medkit', color: '#EC4899' },
];

export interface FetchNearbyOptions {
  category?: PlaceCategory;
  radiusMeters?: number;
}

const NEARBY_CACHE_TTL_MS = 120_000;
const nearbyCache = new Map<string, { ts: number; data: LocationSelection[] }>();

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

const LOCATION_USER_AGENT = 'SplitYourTrip/1.0 (expense-location-picker)';

export interface LocationSelection {
  /** Clean concise display label persisted to expense.location */
  label: string;
  /** Primary venue, landmark, street, or area name */
  title: string;
  /** Secondary area, city, state/region, or country */
  subtitle: string;
  latitude: number | null;
  longitude: number | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  postalCode?: string | null;
  placeType?: string | null;
  distanceMeters?: number | null;
  source: LocationSource;
}

export type LocationPermissionState = 'granted' | 'denied' | 'undetermined' | 'services_off';

export interface CurrentLocationResult {
  permission: LocationPermissionState;
  primary: LocationSelection | null;
  candidates: LocationSelection[];
  coords: { latitude: number; longitude: number } | null;
  error?: string;
}

const RECENT_LOCATIONS_KEY = '@splityourtrip_recent_locations_v1';
const MAX_RECENT_LOCATIONS = 12;

const PLUS_CODE_REGEX = /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,4}(?:\s|$)/i;
const PURE_COORDS_REGEX = /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/;

export function isPlusCodeOrNoise(value?: string | null): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (PLUS_CODE_REGEX.test(trimmed)) return true;
  if (/^(unnamed road|unnamed|unknown|null|undefined|near|opp|opposite|behind|beside|next to|adjacent|towards|road|street|lane)$/i.test(trimmed)) return true;
  // Pure numeric house/plot number alone is not helpful as a primary title
  if (/^\d+[a-z]?$/i.test(trimmed)) return true;
  return false;
}

export function isGenericAddressTitle(value?: string | null): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed || isPlusCodeOrNoise(trimmed)) return true;
  if (/^(near|opp\.?|opposite|behind|beside|next to|adjacent|b\/h)\s+/i.test(trimmed)) return true;
  // Slash plot numbers like "9/378" or "10/1021-A"
  if (/^\d+\s*[/\-]\s*\d+[a-z0-9\-]*$/i.test(trimmed)) return true;
  return false;
}

export function cleanLocationParts(parts: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];

  for (const raw of parts) {
    if (!raw) continue;
    const trimmed = raw.trim().replace(/\s+/g, ' ');
    if (!trimmed || isPlusCodeOrNoise(trimmed)) continue;

    // Strip any embedded leading plus code like "7J4V+8XQ, MG Road"
    const withoutPlus = trimmed.replace(/^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,4}[,\s]*/i, '').trim();
    if (!withoutPlus || isPlusCodeOrNoise(withoutPlus)) continue;

    const key = withoutPlus.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(withoutPlus);
  }

  return cleaned;
}

export function computeDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

export function formatDistanceMeters(meters?: number | null): string | null {
  if (meters === null || meters === undefined || !Number.isFinite(meters) || meters < 0) {
    return null;
  }
  if (meters < 1000) {
    return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
  }
  if (meters < 10000) {
    return `${(Math.round((meters / 1000) * 10) / 10).toFixed(1)} km`;
  }
  return `${Math.round(meters / 1000)} km`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallbackMessage = 'Timed out'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(fallbackMessage)), ms);
    promise
      .then(val => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch(err => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

async function fetchJsonWithTimeout(url: string, ms = 4500, headers?: Record<string, string>): Promise<any> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => {
    try {
      controller?.abort();
    } catch {}
  }, ms);

  try {
    const res = await fetch(url, {
      signal: controller?.signal,
      headers: {
        Accept: 'application/json',
        ...(headers || {}),
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function formatExpoAddress(
  item: Partial<Location.LocationGeocodedAddress>,
  lat: number,
  lng: number
): LocationSelection {
  const streetLine =
    item.streetNumber && item.street && !isPlusCodeOrNoise(item.street)
      ? `${item.streetNumber} ${item.street}`.trim()
      : item.street;

  const formattedSegments =
    typeof item.formattedAddress === 'string'
      ? cleanLocationParts(item.formattedAddress.split(','))
      : [];

  const primaryParts = cleanLocationParts([
    item.name && !isPlusCodeOrNoise(item.name) ? item.name : null,
    streetLine,
    item.district,
    item.subregion,
    item.city,
  ]);

  const fallbackParts = primaryParts.length > 0 ? primaryParts : formattedSegments;
  const areaParts = cleanLocationParts([
    item.district,
    item.city || item.subregion,
    item.region,
    item.country,
  ]);

  const title = fallbackParts[0] || areaParts[0] || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  const subtitleParts = cleanLocationParts([
    ...fallbackParts.slice(1),
    ...areaParts,
  ]).filter(p => p.toLowerCase() !== title.toLowerCase());

  const subtitle = subtitleParts.slice(0, 3).join(', ');
  const labelParts = cleanLocationParts([title, subtitleParts[0], subtitleParts[1]]);
  const label = labelParts.slice(0, 3).join(', ') || title;

  return {
    label,
    title,
    subtitle,
    latitude: lat,
    longitude: lng,
    city: item.city || item.subregion || null,
    region: item.region || null,
    country: item.country || null,
    postalCode: item.postalCode || null,
    placeType: 'locality',
    distanceMeters: 0,
    source: 'gps',
  };
}

export function parseNominatimItem(
  item: any,
  biasCoords?: { latitude: number; longitude: number } | null,
  source: LocationSource = 'search'
): LocationSelection | null {
  if (!item) return null;
  const lat = Number(item.lat);
  const lng = Number(item.lon);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);

  const addr = item.address || {};
  const specificVenue =
    item.name ||
    addr.amenity ||
    addr.shop ||
    addr.tourism ||
    addr.restaurant ||
    addr.cafe ||
    addr.hotel ||
    addr.building ||
    addr.leisure ||
    addr.road;

  const neighbourhood =
    addr.neighbourhood ||
    addr.suburb ||
    addr.residential ||
    addr.quarter ||
    addr.city_district ||
    addr.town ||
    addr.village;

  const city = addr.city || addr.town || addr.village || addr.municipality || addr.state_district;
  const region = addr.state || addr.region;
  const country = addr.country;

  const displaySegments =
    typeof item.display_name === 'string'
      ? cleanLocationParts(item.display_name.split(','))
      : [];

  const titleCandidates = cleanLocationParts([
    specificVenue,
    neighbourhood,
    city,
    displaySegments[0],
  ]);

  const title = titleCandidates[0] || displaySegments[0] || null;
  if (!title || PURE_COORDS_REGEX.test(title)) return null;

  const subParts = cleanLocationParts([
    neighbourhood,
    city,
    region,
    country,
    ...displaySegments.slice(1),
  ]).filter(p => p.toLowerCase() !== title.toLowerCase());

  const subtitle = subParts.slice(0, 3).join(', ');
  const label = cleanLocationParts([title, subParts[0], subParts[1]]).join(', ') || title;

  const distanceMeters =
    hasCoords && biasCoords
      ? computeDistanceMeters(biasCoords.latitude, biasCoords.longitude, lat, lng)
      : null;

  return {
    label,
    title,
    subtitle,
    latitude: hasCoords ? lat : null,
    longitude: hasCoords ? lng : null,
    city: city || null,
    region: region || null,
    country: country || null,
    postalCode: addr.postcode || null,
    placeType: item.type || item.category || item.class || null,
    distanceMeters,
    source,
  };
}

export function parsePhotonFeature(
  feature: any,
  biasCoords?: { latitude: number; longitude: number } | null,
  source: LocationSource = 'search'
): LocationSelection | null {
  const props = feature?.properties;
  const coords = feature?.geometry?.coordinates;
  if (!props) return null;

  const lng = Array.isArray(coords) ? Number(coords[0]) : NaN;
  const lat = Array.isArray(coords) ? Number(coords[1]) : NaN;
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);

  const streetFull =
    props.housenumber && props.street
      ? `${props.housenumber} ${props.street}`
      : props.street;

  const titleParts = cleanLocationParts([
    props.name,
    streetFull,
    props.district || props.locality,
    props.city,
  ]);
  const title = titleParts[0];
  if (!title || PURE_COORDS_REGEX.test(title)) return null;

  const subParts = cleanLocationParts([
    props.name && streetFull && props.name !== streetFull ? streetFull : null,
    props.district || props.locality,
    props.city || props.county,
    props.state,
    props.country,
  ]).filter(p => p.toLowerCase() !== title.toLowerCase());

  const subtitle = subParts.slice(0, 3).join(', ');
  const label = cleanLocationParts([title, subParts[0], subParts[1]]).join(', ') || title;

  const distanceMeters =
    hasCoords && biasCoords
      ? computeDistanceMeters(biasCoords.latitude, biasCoords.longitude, lat, lng)
      : null;

  return {
    label,
    title,
    subtitle,
    latitude: hasCoords ? lat : null,
    longitude: hasCoords ? lng : null,
    city: props.city || props.locality || null,
    region: props.state || null,
    country: props.country || null,
    postalCode: props.postcode || null,
    placeType: props.osm_value || props.osm_key || props.type || null,
    distanceMeters,
    source,
  };
}

function buildGranularityCandidates(
  base: LocationSelection | null,
  lat: number,
  lng: number
): LocationSelection[] {
  if (!base) return [];
  const results: LocationSelection[] = [base];
  const seen = new Set<string>([base.label.toLowerCase()]);

  if (base.city && base.region) {
    const cityLabel = cleanLocationParts([base.city, base.region]).join(', ');
    if (cityLabel && !seen.has(cityLabel.toLowerCase())) {
      seen.add(cityLabel.toLowerCase());
      results.push({
        label: cityLabel,
        title: base.city,
        subtitle: base.region,
        latitude: lat,
        longitude: lng,
        city: base.city,
        region: base.region,
        country: base.country,
        placeType: 'city',
        distanceMeters: 0,
        source: 'nearby',
      });
    }
  }

  return results;
}

export async function findNearestPoi(
  lat: number,
  lng: number,
  maxRadiusMeters = 90
): Promise<LocationSelection | null> {
  const r = Math.max(25, Math.min(180, Math.round(maxRadiusMeters)));
  const query = `[out:json][timeout:4];(nwr(around:${r},${lat},${lng})["name"]["amenity"];nwr(around:${r},${lat},${lng})["name"]["tourism"];nwr(around:${r},${lat},${lng})["name"]["shop"];nwr(around:${r},${lat},${lng})["name"]["healthcare"];nwr(around:${r},${lat},${lng})["amenity"="fuel"];);out center 10;`;
  let data: any = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const url = `${endpoint}?data=${encodeURIComponent(query)}`;
    data = await fetchJsonWithTimeout(url, 3500, { 'User-Agent': LOCATION_USER_AGENT });
    if (data && Array.isArray(data.elements)) break;
  }
  if (!data || !Array.isArray(data.elements)) return null;

  let best: LocationSelection | null = null;
  let bestDist = Infinity;

  for (const el of data.elements) {
    const tags = el?.tags || {};
    const name =
      (typeof tags.name === 'string' && tags.name.trim()) ||
      (typeof tags['name:en'] === 'string' && tags['name:en'].trim()) ||
      (typeof tags.brand === 'string' && tags.brand.trim()) ||
      '';
    if (!name || isGenericAddressTitle(name)) continue;

    const elLat = Number(el.lat ?? el.center?.lat);
    const elLng = Number(el.lon ?? el.center?.lon);
    if (!Number.isFinite(elLat) || !Number.isFinite(elLng)) continue;

    const dist = computeDistanceMeters(lat, lng, elLat, elLng);
    if (dist > maxRadiusMeters || dist >= bestDist) continue;
    bestDist = dist;

    const placeType = tags.amenity || tags.tourism || tags.healthcare || tags.shop || 'place';
    const areaParts = cleanLocationParts([
      tags['addr:street'],
      tags['addr:suburb'] || tags['addr:neighbourhood'],
      tags['addr:city'],
    ]).filter(p => p.toLowerCase() !== name.toLowerCase());

    const subtitle = areaParts.slice(0, 2).join(', ') || getPlaceCategoryLabel(placeType);
    const label = cleanLocationParts([name, areaParts[0], areaParts[1]]).join(', ') || name;

    best = {
      label,
      title: name,
      subtitle,
      latitude: elLat,
      longitude: elLng,
      city: tags['addr:city'] || null,
      placeType,
      distanceMeters: dist,
      source: 'nearby',
    };
  }

  return best;
}

export async function reverseGeocodeBest(
  lat: number,
  lng: number
): Promise<{ primary: LocationSelection; candidates: LocationSelection[] }> {
  const candidates: LocationSelection[] = [];
  const seenLabels = new Set<string>();

  const pushCandidate = (sel: LocationSelection | null) => {
    if (!sel || !sel.label || PURE_COORDS_REGEX.test(sel.label)) return;
    const key = sel.label.toLowerCase();
    if (seenLabels.has(key)) return;
    seenLabels.add(key);
    candidates.push(sel);
  };

  // Run native geocode and exact nearby POI check in parallel so tapping a
  // hospital, cafe, petrol pump, or hotel auto-selects the real venue name
  // instead of a generic "Near ..." or plot number address.
  const nativePromise =
    Platform.OS !== 'web'
      ? withTimeout(Location.reverseGeocodeAsync({ latitude: lat, longitude: lng }), 3500).catch(
          () => null
        )
      : Promise.resolve(null);

  const nearestPoiPromise = findNearestPoi(lat, lng, 90).catch(() => null);

  const [nativeRes, nearestPoi] = await Promise.all([nativePromise, nearestPoiPromise]);

  const formattedNative: LocationSelection[] = Array.isArray(nativeRes)
    ? nativeRes.slice(0, 3).map(item => formatExpoAddress(item, lat, lng))
    : [];

  if (nearestPoi) {
    const areaSource = formattedNative.find(f => f.city || f.region || f.subtitle);
    if (!nearestPoi.city && areaSource) {
      nearestPoi.city = areaSource.city;
      nearestPoi.region = areaSource.region;
      nearestPoi.country = areaSource.country;
      nearestPoi.subtitle =
        cleanLocationParts([areaSource.city, areaSource.region])
          .filter(p => p.toLowerCase() !== nearestPoi.title.toLowerCase())
          .join(', ') || nearestPoi.subtitle;
      nearestPoi.label =
        cleanLocationParts([nearestPoi.title, areaSource.city]).join(', ') || nearestPoi.title;
    }
    pushCandidate(nearestPoi);
  }

  for (const formatted of formattedNative) {
    // Drop bare generic "Near ..." / plot-number titles if we have a real POI
    if (nearestPoi && isGenericAddressTitle(formatted.title)) continue;
    pushCandidate(formatted);
  }

  // 2. Query OSM Nominatim reverse & Photon reverse in parallel if native failed or was generic
  const needsRichLookup =
    candidates.length === 0 ||
    isGenericAddressTitle(candidates[0]?.title) ||
    candidates[0]?.title === candidates[0]?.city;

  if (needsRichLookup || candidates.length < 2) {
    const [nominatimData, photonData] = await Promise.all([
      fetchJsonWithTimeout(
        `https://nominatim.openstreetmap.org/reverse?lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}&format=jsonv2&addressdetails=1&zoom=18`,
        4200,
        { 'User-Agent': 'SplitYourTrip/1.0 (expense-location-picker)' }
      ),
      fetchJsonWithTimeout(
        `https://photon.komoot.io/reverse?lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}&limit=4`,
        4000
      ),
    ]);

    if (nominatimData) {
      const parsed = parseNominatimItem(nominatimData, { latitude: lat, longitude: lng }, 'gps');
      pushCandidate(parsed);
      if (parsed) {
        for (const gran of buildGranularityCandidates(parsed, lat, lng)) {
          pushCandidate(gran);
        }
      }
    }

    if (photonData && Array.isArray(photonData.features)) {
      for (const feat of photonData.features) {
        pushCandidate(
          parsePhotonFeature(feat, { latitude: lat, longitude: lng }, 'nearby')
        );
      }
    }
  }

  // Prefer the snapped exact POI or first non-generic candidate
  const primary =
    candidates.find(c => !isGenericAddressTitle(c.title)) ||
    candidates[0] || {
      label: `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
      title: 'Current GPS Location',
      subtitle: `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
      latitude: lat,
      longitude: lng,
      placeType: 'gps',
      distanceMeters: 0,
      source: 'gps' as const,
    };

  if (candidates.length > 0) {
    for (const gran of buildGranularityCandidates(primary, lat, lng)) {
      pushCandidate(gran);
    }
  }

  return { primary, candidates };
}

export function getGeoapifyApiKey(): string {
  const key = process.env.EXPO_PUBLIC_GEOAPIFY_API_KEY;
  return typeof key === 'string' ? key.trim() : '';
}

function getDefaultRadiusForCategory(category: PlaceCategory): number {
  switch (category) {
    case 'fuel':
      return 3000;
    case 'cafe':
    case 'hotel':
      return 2500;
    case 'food':
      return 1800;
    case 'shop':
    case 'bank':
    case 'medical':
      return 1800;
    default:
      return 1500;
  }
}

export function buildOverpassNearbyQuery(
  latitude: number,
  longitude: number,
  category: PlaceCategory,
  radiusMeters: number,
  limit: number
): string {
  const r = Math.max(300, Math.min(8000, Math.round(radiusMeters)));
  const lim = Math.max(5, Math.min(40, Math.round(limit)));

  switch (category) {
    case 'cafe':
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["name"]["amenity"="cafe"];nwr(around:${r},${latitude},${longitude})["name"]["shop"~"coffee|tea|bakery|pastry"];nwr(around:${r},${latitude},${longitude})["brand"]["amenity"="cafe"];);out center ${lim};`;
    case 'food':
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["name"]["amenity"~"restaurant|fast_food|food_court|ice_cream|bar|pub"];nwr(around:${r},${latitude},${longitude})["brand"]["amenity"~"restaurant|fast_food"];);out center ${lim};`;
    case 'fuel':
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["amenity"="fuel"];nwr(around:${r},${latitude},${longitude})["amenity"="charging_station"];);out center ${lim};`;
    case 'hotel':
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["name"]["tourism"~"hotel|guest_house|hostel|motel|resort|apartment"];nwr(around:${r},${latitude},${longitude})["brand"]["tourism"~"hotel|motel|resort"];);out center ${lim};`;
    case 'shop':
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["name"]["shop"~"supermarket|convenience|mall|department_store|clothes|electronics|chemist|bakery|general"];);out center ${lim};`;
    case 'bank':
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["amenity"~"bank|atm"];);out center ${lim};`;
    case 'medical':
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["name"]["amenity"~"hospital|clinic|pharmacy|doctors|dentist"];);out center ${lim};`;
    default:
      return `[out:json][timeout:6];(nwr(around:${r},${latitude},${longitude})["name"]["amenity"~"cafe|restaurant|fast_food|fuel|bank|atm|pharmacy|hospital|food_court|ice_cream|bar|pub"];nwr(around:${r},${latitude},${longitude})["amenity"="fuel"];nwr(around:${r},${latitude},${longitude})["name"]["tourism"~"hotel|guest_house|hostel|motel|resort|attraction"];nwr(around:${Math.min(r, 1200)},${latitude},${longitude})["name"]["shop"~"supermarket|mall|bakery|coffee|convenience"];);out center ${lim};`;
  }
}

function getGeoapifyCategoriesParam(category: PlaceCategory): string {
  switch (category) {
    case 'cafe':
      return 'catering.cafe,catering.cafe.coffee_shop,catering.cafe.tea,commercial.food_and_drink.bakery';
    case 'food':
      return 'catering.restaurant,catering.fast_food,catering.food_court,catering.ice_cream,catering.bar,catering.pub';
    case 'fuel':
      return 'service.vehicle.fuel,service.vehicle.charging_station';
    case 'hotel':
      return 'accommodation.hotel,accommodation.hostel,accommodation.motel,accommodation.guest_house';
    case 'shop':
      return 'commercial.supermarket,commercial.shopping_mall,commercial.convenience,commercial.department_store,commercial.clothing';
    case 'bank':
      return 'service.financial.bank,service.financial.atm';
    case 'medical':
      return 'healthcare.hospital,healthcare.clinic_or_praxis,healthcare.pharmacy';
    default:
      return 'catering.cafe,catering.restaurant,catering.fast_food,service.vehicle.fuel,accommodation.hotel,commercial.supermarket,commercial.shopping_mall,service.financial.atm,healthcare.pharmacy,tourism.attraction';
  }
}

function getNominatimTermsForCategory(category: PlaceCategory): string[] {
  switch (category) {
    case 'cafe':
      return ['cafe', 'coffee'];
    case 'food':
      return ['restaurant'];
    case 'fuel':
      return ['fuel', 'petrol pump'];
    case 'hotel':
      return ['hotel'];
    case 'shop':
      return ['supermarket', 'mall'];
    case 'bank':
      return ['bank', 'atm'];
    case 'medical':
      return ['pharmacy', 'hospital'];
    default:
      return ['cafe', 'restaurant', 'fuel', 'hotel'];
  }
}

function mergeDedupedPlaces(
  target: LocationSelection[],
  incoming: LocationSelection[],
  refLat: number,
  refLng: number
): void {
  for (const item of incoming) {
    if (!item || !item.title || isPlusCodeOrNoise(item.title)) continue;
    const normTitle = item.title.trim().toLowerCase();
    const isDuplicate = target.some(existing => {
      if (existing.title.trim().toLowerCase() !== normTitle) return false;
      if (
        existing.latitude !== null &&
        existing.longitude !== null &&
        item.latitude !== null &&
        item.longitude !== null
      ) {
        return (
          computeDistanceMeters(
            existing.latitude,
            existing.longitude,
            item.latitude,
            item.longitude
          ) < 60
        );
      }
      return existing.label.toLowerCase() === item.label.toLowerCase();
    });
    if (isDuplicate) continue;

    const distanceMeters =
      item.latitude !== null && item.longitude !== null
        ? computeDistanceMeters(refLat, refLng, item.latitude, item.longitude)
        : item.distanceMeters ?? null;

    target.push({
      ...item,
      distanceMeters,
    });
  }
}

async function fetchNearbyViaGeoapify(
  latitude: number,
  longitude: number,
  category: PlaceCategory,
  radiusMeters: number,
  limit: number,
  apiKey: string
): Promise<LocationSelection[]> {
  const categories = getGeoapifyCategoriesParam(category);
  const url =
    `https://api.geoapify.com/v2/places?categories=${encodeURIComponent(categories)}` +
    `&filter=circle:${longitude},${latitude},${Math.round(radiusMeters)}` +
    `&bias=proximity:${longitude},${latitude}&limit=${limit}&apiKey=${encodeURIComponent(apiKey)}`;

  const data = await fetchJsonWithTimeout(url, 6000);
  if (!data || !Array.isArray(data.features)) return [];

  const out: LocationSelection[] = [];
  for (const feat of data.features) {
    const props = feat?.properties;
    const coords = feat?.geometry?.coordinates;
    if (!props) continue;

    const lng = Array.isArray(coords) ? Number(coords[0]) : Number(props.lon);
    const lat = Array.isArray(coords) ? Number(coords[1]) : Number(props.lat);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const name =
      (typeof props.name === 'string' && props.name.trim()) ||
      (typeof props.brand === 'string' && props.brand.trim()) ||
      '';
    if (!name || isPlusCodeOrNoise(name)) continue;

    const rawCats: string[] = Array.isArray(props.categories) ? props.categories : [];
    const primaryCat =
      rawCats.find(c => /(cafe|coffee|bakery|restaurant|fast_food|fuel|hotel|hostel|motel|guest_house|atm|bank|pharmacy|hospital|supermarket|mall)/.test(c)) ||
      rawCats[0] ||
      category;

    const areaParts = cleanLocationParts([
      props.street,
      props.suburb || props.district,
      props.city,
    ]).filter(p => p.toLowerCase() !== name.toLowerCase());

    const subtitle = areaParts.slice(0, 2).join(', ');
    const label = cleanLocationParts([name, areaParts[0], areaParts[1]]).join(', ') || name;

    out.push({
      label,
      title: name,
      subtitle,
      latitude: lat,
      longitude: lng,
      city: props.city || null,
      region: props.state || null,
      country: props.country || null,
      postalCode: props.postcode || null,
      placeType: primaryCat,
      distanceMeters: computeDistanceMeters(latitude, longitude, lat, lng),
      source: 'nearby',
    });
  }

  return out;
}

async function fetchNearbyViaOverpass(
  latitude: number,
  longitude: number,
  category: PlaceCategory,
  radiusMeters: number,
  limit: number
): Promise<LocationSelection[]> {
  const query = buildOverpassNearbyQuery(latitude, longitude, category, radiusMeters, Math.max(limit * 2, 24));
  let data: any = null;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    const url = `${endpoint}?data=${encodeURIComponent(query)}`;
    data = await fetchJsonWithTimeout(url, 6500, { 'User-Agent': LOCATION_USER_AGENT });
    if (data && Array.isArray(data.elements)) break;
  }

  if (!data || !Array.isArray(data.elements)) return [];

  const results: LocationSelection[] = [];
  for (const el of data.elements) {
    const tags = el?.tags || {};
    const rawName =
      (typeof tags.name === 'string' && tags.name.trim()) ||
      (typeof tags['name:en'] === 'string' && tags['name:en'].trim()) ||
      (typeof tags.brand === 'string' && tags.brand.trim()) ||
      (typeof tags.operator === 'string' && tags.operator.trim()) ||
      '';
    if (!rawName || isPlusCodeOrNoise(rawName)) continue;

    const elLat = Number(el.lat ?? el.center?.lat);
    const elLng = Number(el.lon ?? el.center?.lon);
    if (!Number.isFinite(elLat) || !Number.isFinite(elLng)) continue;

    const placeType = tags.amenity || tags.tourism || tags.shop || tags.leisure || category;
    const areaParts = cleanLocationParts([
      tags['addr:street'],
      tags['addr:suburb'] || tags['addr:neighbourhood'],
      tags['addr:city'],
    ]).filter(p => p.toLowerCase() !== rawName.toLowerCase());

    const subtitle = areaParts.slice(0, 2).join(', ') || getPlaceCategoryLabel(placeType);
    const label = cleanLocationParts([rawName, areaParts[0], areaParts[1]]).join(', ') || rawName;

    results.push({
      label,
      title: rawName,
      subtitle,
      latitude: elLat,
      longitude: elLng,
      city: tags['addr:city'] || null,
      placeType,
      distanceMeters: computeDistanceMeters(latitude, longitude, elLat, elLng),
      source: 'nearby',
    });
  }

  return results;
}

async function fetchNearbyViaNominatim(
  latitude: number,
  longitude: number,
  category: PlaceCategory,
  radiusMeters: number,
  limit: number
): Promise<LocationSelection[]> {
  const deltaLat = Math.max(0.012, radiusMeters / 111_000);
  const cosLat = Math.max(0.2, Math.cos((latitude * Math.PI) / 180));
  const deltaLng = deltaLat / cosLat;
  const viewbox = `${(longitude - deltaLng).toFixed(5)},${(latitude + deltaLat).toFixed(5)},${(longitude + deltaLng).toFixed(5)},${(latitude - deltaLat).toFixed(5)}`;

  const terms = getNominatimTermsForCategory(category);
  const perTermLimit = Math.max(4, Math.ceil(limit / terms.length));

  const responses = await Promise.all(
    terms.slice(0, 2).map(term => {
      const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(term)}&format=jsonv2&viewbox=${viewbox}&bounded=1&addressdetails=1&limit=${perTermLimit}`;
      return fetchJsonWithTimeout(url, 5500, { 'User-Agent': LOCATION_USER_AGENT });
    })
  );

  const out: LocationSelection[] = [];
  for (const data of responses) {
    if (!Array.isArray(data)) continue;
    for (const item of data) {
      const parsed = parseNominatimItem(item, { latitude, longitude }, 'nearby');
      if (parsed && parsed.latitude !== null && parsed.longitude !== null) {
        out.push(parsed);
      }
    }
  }
  return out;
}

export async function fetchNearbyPlaces(
  latitude: number,
  longitude: number,
  limit = 14,
  options?: FetchNearbyOptions
): Promise<LocationSelection[]> {
  const category: PlaceCategory = options?.category ?? 'all';
  const radiusMeters = options?.radiusMeters ?? getDefaultRadiusForCategory(category);
  const cacheKey = `${latitude.toFixed(3)}_${longitude.toFixed(3)}_${category}_${radiusMeters}_${limit}`;
  const cached = nearbyCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < NEARBY_CACHE_TTL_MS) {
    return cached.data;
  }

  const results: LocationSelection[] = [];
  const geoapifyKey = getGeoapifyApiKey();

  // 1. Optional Geoapify Places API (when EXPO_PUBLIC_GEOAPIFY_API_KEY is configured)
  if (geoapifyKey) {
    const geoPlaces = await fetchNearbyViaGeoapify(
      latitude,
      longitude,
      category,
      radiusMeters,
      limit,
      geoapifyKey
    );
    mergeDedupedPlaces(results, geoPlaces, latitude, longitude);
  }

  // 2. Default zero-key Overpass API (with mirror fallback + brand/operator names for fuel pumps)
  if (results.length < 4) {
    const overpassPlaces = await fetchNearbyViaOverpass(
      latitude,
      longitude,
      category,
      radiusMeters,
      limit
    );
    mergeDedupedPlaces(results, overpassPlaces, latitude, longitude);
  }

  // 3. Fallback / supplement via Nominatim bounded viewbox when Overpass is sparse or timed out
  if (results.length < 4) {
    const nominatimPlaces = await fetchNearbyViaNominatim(
      latitude,
      longitude,
      category,
      radiusMeters,
      limit
    );
    mergeDedupedPlaces(results, nominatimPlaces, latitude, longitude);
  }

  results.sort((a, b) => (a.distanceMeters ?? 999999) - (b.distanceMeters ?? 999999));
  const finalResults = results.slice(0, limit);

  if (finalResults.length > 0) {
    nearbyCache.set(cacheKey, { ts: Date.now(), data: finalResults });
    if (nearbyCache.size > 40) {
      const oldestKey = nearbyCache.keys().next().value;
      if (oldestKey) nearbyCache.delete(oldestKey);
    }
  }

  return finalResults;
}

export async function searchPlaces(
  query: string,
  biasCoords?: { latitude: number; longitude: number } | null,
  limit = 8
): Promise<LocationSelection[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const results: LocationSelection[] = [];
  const seen = new Set<string>();

  const addResult = (sel: LocationSelection | null) => {
    if (!sel || !sel.label) return;
    const key = sel.label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(sel);
  };

  // 1. Photon autocomplete (fast, supports lat/lon bias without API key)
  const biasParams = biasCoords
    ? `&lat=${encodeURIComponent(String(biasCoords.latitude))}&lon=${encodeURIComponent(String(biasCoords.longitude))}`
    : '';
  const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(trimmed)}&limit=${limit}${biasParams}`;
  const photonData = await fetchJsonWithTimeout(photonUrl, 4500);

  if (photonData && Array.isArray(photonData.features)) {
    for (const feat of photonData.features) {
      addResult(parsePhotonFeature(feat, biasCoords, 'search'));
    }
  }

  // 2. Fallback / supplement with Nominatim if Photon returned fewer than 3 matches
  if (results.length < 3) {
    const nominatimUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(trimmed)}&format=jsonv2&addressdetails=1&limit=${limit}`;
    const nominatimData = await fetchJsonWithTimeout(nominatimUrl, 4500, {
      'User-Agent': 'SplitYourTrip/1.0 (expense-location-picker)',
    });
    if (Array.isArray(nominatimData)) {
      for (const item of nominatimData) {
        addResult(parseNominatimItem(item, biasCoords, 'search'));
      }
    }
  }

  return results.slice(0, limit);
}

export async function detectCurrentLocation(options?: {
  requestPermission?: boolean;
}): Promise<CurrentLocationResult> {
  const shouldRequest = options?.requestPermission ?? true;

  try {
    let perm = await Location.getForegroundPermissionsAsync();
    if (perm.status !== 'granted' && shouldRequest) {
      perm = await Location.requestForegroundPermissionsAsync();
    }

    if (perm.status !== 'granted') {
      return {
        permission: perm.status === 'denied' ? 'denied' : 'undetermined',
        primary: null,
        candidates: [],
        coords: null,
        error: 'Location permission is required to auto-detect your place.',
      };
    }

    if (Platform.OS !== 'web') {
      try {
        const servicesOn = await Location.hasServicesEnabledAsync();
        if (!servicesOn) {
          return {
            permission: 'services_off',
            primary: null,
            candidates: [],
            coords: null,
            error: 'Device GPS / Location services are turned off.',
          };
        }
      } catch {}
    }

    let coords: { latitude: number; longitude: number } | null = null;

    // Fast path: check recent cached position first while trying fresh fix
    if (Platform.OS !== 'web') {
      try {
        const lastKnown = await Location.getLastKnownPositionAsync({
          maxAge: 180000,
          requiredAccuracy: 500,
        });
        if (lastKnown?.coords) {
          coords = {
            latitude: lastKnown.coords.latitude,
            longitude: lastKnown.coords.longitude,
          };
        }
      } catch {}
    }

    // Attempt accurate live GPS position with a safe timeout so UI never hangs
    try {
      const livePos = await withTimeout(
        Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        }),
        8500,
        'Location lookup timed out'
      );
      if (livePos?.coords) {
        coords = {
          latitude: livePos.coords.latitude,
          longitude: livePos.coords.longitude,
        };
      }
    } catch (err: any) {
      if (!coords) {
        return {
          permission: 'granted',
          primary: null,
          candidates: [],
          coords: null,
          error: err?.message || 'Could not acquire GPS signal. Try searching your place.',
        };
      }
    }

    if (!coords) {
      return {
        permission: 'granted',
        primary: null,
        candidates: [],
        coords: null,
        error: 'Could not determine coordinates.',
      };
    }

    const { primary, candidates } = await reverseGeocodeBest(coords.latitude, coords.longitude);
    return {
      permission: 'granted',
      primary,
      candidates,
      coords,
    };
  } catch (err: any) {
    return {
      permission: 'undetermined',
      primary: null,
      candidates: [],
      coords: null,
      error: err?.message || 'Unable to detect location.',
    };
  }
}

export async function getRecentLocations(): Promise<LocationSelection[]> {
  try {
    const raw = await AppStorage.getItem(RECENT_LOCATIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item: any) => item && typeof item.label === 'string' && item.label.trim().length > 0)
      .map((item: any) => ({
        ...item,
        source: 'recent' as const,
      }));
  } catch {
    return [];
  }
}

export async function saveRecentLocation(selection: LocationSelection | null | undefined): Promise<void> {
  if (!selection || !selection.label || PURE_COORDS_REGEX.test(selection.label)) return;
  try {
    const existing = await getRecentLocations();
    const key = selection.label.trim().toLowerCase();
    const filtered = existing.filter(item => item.label.trim().toLowerCase() !== key);
    const entry: LocationSelection = { ...selection, source: 'recent', distanceMeters: null };
    const updated: LocationSelection[] = [
      entry,
      ...filtered,
    ].slice(0, MAX_RECENT_LOCATIONS);
    await AppStorage.setItem(RECENT_LOCATIONS_KEY, JSON.stringify(updated));
  } catch {}
}

export function buildTripUsedLocations(expenses: Array<Pick<Expense, 'location' | 'latitude' | 'longitude'>>): LocationSelection[] {
  const seen = new Set<string>();
  const results: LocationSelection[] = [];

  for (const exp of expenses) {
    const label = typeof exp?.location === 'string' ? exp.location.trim() : '';
    if (!label || PURE_COORDS_REGEX.test(label) || isPlusCodeOrNoise(label)) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const parts = label.split(',').map(p => p.trim()).filter(Boolean);
    const title = parts[0] || label;
    const subtitle = parts.slice(1).join(', ');

    results.push({
      label,
      title,
      subtitle,
      latitude: exp.latitude ?? null,
      longitude: exp.longitude ?? null,
      placeType: 'trip_history',
      source: 'recent',
    });
    if (results.length >= 8) break;
  }

  return results;
}

export function getPlaceCategory(placeType?: string | null): PlaceCategory {
  const t = (placeType || '').toLowerCase();
  if (/(cafe|coffee|bakery|tea|pastry)/.test(t)) return 'cafe';
  if (/(fuel|gas|petrol|charging)/.test(t)) return 'fuel';
  if (/(hotel|hostel|motel|guest_house|resort|lodging|stay|accommodation)/.test(t)) return 'hotel';
  if (/(restaurant|food|fast_food|dining|bistro|eatery|dhaba|ice_cream|bar|pub|catering)/.test(t)) return 'food';
  if (/(bank|atm|financial)/.test(t)) return 'bank';
  if (/(hospital|clinic|pharmacy|doctor|dentist|medical|healthcare|chemist)/.test(t)) return 'medical';
  if (/(supermarket|grocery|mall|shop|market|store|convenience|clothes|electronics|commercial)/.test(t)) return 'shop';
  return 'all';
}

export function getPlaceCategoryColor(placeType?: string | null): string {
  const cat = getPlaceCategory(placeType);
  return PLACE_CATEGORIES.find(c => c.id === cat)?.color || '#4A90E2';
}

export function getPlaceCategoryLabel(placeType?: string | null): string {
  const cat = getPlaceCategory(placeType);
  switch (cat) {
    case 'cafe':
      return 'Cafe';
    case 'food':
      return 'Food';
    case 'fuel':
      return 'Petrol / Fuel';
    case 'hotel':
      return 'Hotel / Stay';
    case 'shop':
      return 'Shop';
    case 'bank':
      return 'ATM / Bank';
    case 'medical':
      return 'Medical';
    default:
      return 'Nearby Place';
  }
}

export function getPlaceIconName(placeType?: string | null): string {
  const t = (placeType || '').toLowerCase();
  if (/(cafe|coffee|bakery|tea|pastry)/.test(t)) return 'cafe';
  if (/(restaurant|food|fast_food|dining|bistro|eatery|dhaba|bar|pub|ice_cream)/.test(t)) return 'restaurant';
  if (/(hotel|hostel|motel|guest_house|resort|lodging|stay|accommodation)/.test(t)) return 'bed';
  if (/(fuel|gas|petrol|charging)/.test(t)) return 'car';
  if (/(bank|atm|financial)/.test(t)) return 'card';
  if (/(hospital|clinic|pharmacy|doctor|dentist|medical|healthcare|chemist)/.test(t)) return 'medkit';
  if (/(supermarket|grocery|mall|shop|market|store|convenience|commercial)/.test(t)) return 'bag-handle';
  if (/(station|airport|bus|rail|metro|ferry|transit)/.test(t)) return 'train';
  if (/(beach|park|attraction|museum|viewpoint|temple|tourism)/.test(t)) return 'compass';
  if (/(city|town|village|locality|suburb|district)/.test(t)) return 'business';
  return 'location';
}
