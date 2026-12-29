import type { LatLng } from './types.ts';

/**
 * Grid cell step in degrees (~1.65 km N-S by ~1.62 km E-W at Chennai latitude 13°N).
 * Bucketing transit stops into ~1.6 km tiles keeps Firestore map-pan reads to 1-9 docs
 * instead of thousands while keeping each tile document well below the 1 MiB limit.
 */
export const DEFAULT_TILE_SIZE_DEG = 0.015;
export const MAX_FIRESTORE_DOC_SAFE_BYTES = 900_000;
const MAX_BOUNDS_TILES = 36;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

function isValidCoord(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function formatSignedIndex(idx: number): string {
  return idx < 0 ? `m${Math.abs(idx)}` : String(idx);
}

/**
 * Returns a deterministic, Firestore-safe document ID (`^[a-zA-Z0-9_-]+$`)
 * for the grid cell containing `(lat, lng)`.
 */
export function tileKeyForLatLng(
  lat: number,
  lng: number,
  stepDeg: number = DEFAULT_TILE_SIZE_DEG,
): string | null {
  if (!isValidCoord(lat, lng) || !Number.isFinite(stepDeg) || stepDeg <= 0) {
    return null;
  }
  const latIdx = Math.floor(lat / stepDeg);
  const lngIdx = Math.floor(lng / stepDeg);
  return `t_${formatSignedIndex(latIdx)}_${formatSignedIndex(lngIdx)}`;
}

/**
 * Lists all grid tile keys intersecting a bounding box, capped at `maxTiles`
 * to prevent runaway Firestore read bursts on zoomed-out viewports.
 */
export function tileKeysForBounds(
  minLat: number,
  minLng: number,
  maxLat: number,
  maxLng: number,
  stepDeg: number = DEFAULT_TILE_SIZE_DEG,
  maxTiles: number = MAX_BOUNDS_TILES,
): string[] {
  if (
    !isValidCoord(minLat, minLng) ||
    !isValidCoord(maxLat, maxLng) ||
    !Number.isFinite(stepDeg) ||
    stepDeg <= 0 ||
    maxTiles < 1
  ) {
    return [];
  }
  const loLat = Math.min(minLat, maxLat);
  const hiLat = Math.max(minLat, maxLat);
  const loLng = Math.min(minLng, maxLng);
  const hiLng = Math.max(minLng, maxLng);

  const iMin = Math.floor(loLat / stepDeg);
  const iMax = Math.floor(hiLat / stepDeg);
  const jMin = Math.floor(loLng / stepDeg);
  const jMax = Math.floor(hiLng / stepDeg);

  const total = (iMax - iMin + 1) * (jMax - jMin + 1);
  if (total > maxTiles) {
    // Expand outward from center cell so callers still get the most relevant tiles
    const centerLat = (loLat + hiLat) / 2;
    const centerLng = (loLng + hiLng) / 2;
    const cI = Math.floor(centerLat / stepDeg);
    const cJ = Math.floor(centerLng / stepDeg);
    const candidates: Array<{ key: string; dist: number }> = [];
    for (let i = iMin; i <= iMax; i += 1) {
      for (let j = jMin; j <= jMax; j += 1) {
        const dist = (i - cI) ** 2 + (j - cJ) ** 2;
        candidates.push({
          key: `t_${formatSignedIndex(i)}_${formatSignedIndex(j)}`,
          dist,
        });
      }
    }
    candidates.sort((a, b) => a.dist - b.dist || a.key.localeCompare(b.key));
    return candidates.slice(0, maxTiles).map((c) => c.key);
  }

  const keys: string[] = [];
  for (let i = iMin; i <= iMax; i += 1) {
    for (let j = jMin; j <= jMax; j += 1) {
      keys.push(`t_${formatSignedIndex(i)}_${formatSignedIndex(j)}`);
    }
  }
  return keys;
}

/**
 * Lists all grid tile keys overlapping a circular radius around `center`.
 */
export function tileKeysForRadius(
  center: LatLng,
  radiusMetres: number,
  stepDeg: number = DEFAULT_TILE_SIZE_DEG,
  maxTiles: number = MAX_BOUNDS_TILES,
): string[] {
  if (!isValidCoord(center.lat, center.lng) || !Number.isFinite(radiusMetres) || radiusMetres < 0) {
    return [];
  }
  const latDelta = radiusMetres / 111_320;
  const cosLat = Math.max(0.1, Math.cos((center.lat * Math.PI) / 180));
  const lngDelta = radiusMetres / (111_320 * cosLat);

  const minLat = Math.max(-90, center.lat - latDelta);
  const maxLat = Math.min(90, center.lat + latDelta);
  const minLng = Math.max(-180, center.lng - lngDelta);
  const maxLng = Math.min(180, center.lng + lngDelta);
  return tileKeysForBounds(minLat, minLng, maxLat, maxLng, stepDeg, maxTiles);
}

/**
 * Encodes `(lat, lng)` into a standard Base32 geohash (precision 7 ≈ 153 m cell).
 */
export function encodeGeohash(lat: number, lng: number, precision: number = 7): string | null {
  if (!isValidCoord(lat, lng) || !Number.isInteger(precision) || precision < 1 || precision > 12) {
    return null;
  }
  let minLat = -90;
  let maxLat = 90;
  let minLng = -180;
  let maxLng = 180;
  let hash = '';
  let bit = 0;
  let ch = 0;
  let evenBit = true;

  while (hash.length < precision) {
    if (evenBit) {
      const mid = (minLng + maxLng) / 2;
      if (lng >= mid) {
        ch |= 1 << (4 - bit);
        minLng = mid;
      } else {
        maxLng = mid;
      }
    } else {
      const mid = (minLat + maxLat) / 2;
      if (lat >= mid) {
        ch |= 1 << (4 - bit);
        minLat = mid;
      } else {
        maxLat = mid;
      }
    }
    evenBit = !evenBit;
    if (bit < 4) {
      bit += 1;
    } else {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

/**
 * Deterministically buckets records by tile key for Firestore tile uploads.
 */
export function groupByTileKey<T>(
  items: readonly T[],
  getLatLng: (item: T) => LatLng,
  stepDeg: number = DEFAULT_TILE_SIZE_DEG,
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const pos = getLatLng(item);
    const key = tileKeyForLatLng(pos.lat, pos.lng, stepDeg);
    if (!key) continue;
    const bucket = grouped.get(key);
    if (bucket) bucket.push(item);
    else grouped.set(key, [item]);
  }
  return new Map([...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Estimates serialized UTF-8 JSON byte length to guard against Firestore's 1 MiB document cap.
 */
export function estimateUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
