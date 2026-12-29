import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NearbyInfrastructurePoint, ValidatedPickupCandidate } from '../domain/commuterRouting.ts';
import { DEFAULT_TILE_SIZE_DEG, tileKeysForRadius } from '../domain/transitTiles.ts';
import type { LatLng } from '../domain/types.ts';

export type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

export interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
}

export interface CatalogStopEntry {
  stopId: string;
  feed: string;
  stopName: string;
  stopDesc: string;
  zoneId: string;
  locationType: number;
  parentStation: string | null;
  platformCode: string;
  stopCode: string;
  lat: number;
  lng: number;
  pathways?: Array<{
    pathwayId: string;
    fromStopId: string;
    toStopId: string;
    pathwayMode: number;
    isBidirectional: number;
  }>;
}

export interface SafetyPlaceRecord {
  id: string;
  kind: 'infrastructure' | 'pickup_bay' | 'featured_place';
  category: string;
  geohash: string;
  lat: number;
  lng: number;
  payload: NearbyInfrastructurePoint | ValidatedPickupCandidate | Record<string, unknown>;
}

export interface FirestoreConfig {
  projectId: string;
  databaseId: string;
}

const DEFAULT_CACHE_TTL_MS = 15 * 60_000;
const NEGATIVE_BACKOFF_MS = 60_000;
const MAX_CACHED_TILES = 200;

let cachedConfig: FirestoreConfig | null = null;
let cachedOAuthToken: { token: string; expiresAtMs: number; credPath: string } | null = null;

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
}

const safetyCache: { entry: CacheEntry<SafetyPlaceRecord[]> | null; backoffUntilMs: number } = {
  entry: null,
  backoffUntilMs: 0,
};

const tileCache = new Map<string, CacheEntry<CatalogStopEntry[] | null>>();
let metaCache: { entry: CacheEntry<Record<string, unknown>> | null; backoffUntilMs: number } = {
  entry: null,
  backoffUntilMs: 0,
};

export function resetFirestoreCatalogCaches(): void {
  safetyCache.entry = null;
  safetyCache.backoffUntilMs = 0;
  tileCache.clear();
  metaCache.entry = null;
  metaCache.backoffUntilMs = 0;
  cachedOAuthToken = null;
}

export function getFirestoreConfig(): FirestoreConfig {
  const envProject = process.env.FIREBASE_PROJECT_ID?.trim();
  const envDb = process.env.FIRESTORE_DATABASE_ID?.trim();
  if (envProject && envDb) {
    return { projectId: envProject, databaseId: envDb };
  }
  if (!cachedConfig) {
    try {
      const cfgPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../firebase-applet-config.json',
      );
      const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
        projectId?: string;
        firestoreDatabaseId?: string;
      };
      cachedConfig = {
        projectId: (raw.projectId ?? '').trim(),
        databaseId: (raw.firestoreDatabaseId ?? '(default)').trim(),
      };
    } catch {
      cachedConfig = { projectId: '', databaseId: '(default)' };
    }
  }
  return {
    projectId: envProject || cachedConfig.projectId,
    databaseId: envDb || cachedConfig.databaseId,
  };
}

export function getFirestoreDocumentsBaseUrl(cfg: FirestoreConfig = getFirestoreConfig()): string {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents`;
}

export function isFirestoreCatalogEnabled(): boolean {
  return process.env.USE_FIRESTORE_CATALOG?.trim().toLowerCase() === 'true';
}

export function getCatalogTtlMs(): number {
  const raw = Number(process.env.FIRESTORE_CATALOG_TTL_MS);
  if (Number.isFinite(raw) && raw >= 10_000) return Math.min(raw, 6 * 3_600_000);
  return DEFAULT_CACHE_TTL_MS;
}

export function toFirestoreValue(value: unknown): FirestoreValue {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { nullValue: null };
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof value === 'object') {
    return { mapValue: { fields: toFirestoreFields(value as Record<string, unknown>) } };
  }
  return { stringValue: String(value) };
}

export function toFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

export function fromFirestoreValue(value: FirestoreValue | undefined): unknown {
  if (!value) return undefined;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('stringValue' in value) return value.stringValue;
  if ('arrayValue' in value) {
    return (value.arrayValue.values ?? []).map((item) => fromFirestoreValue(item));
  }
  if ('mapValue' in value) {
    return fromFirestoreFields(value.mapValue.fields ?? {});
  }
  return undefined;
}

export function fromFirestoreFields(
  fields: Record<string, FirestoreValue>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

interface ServiceAccountJson {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/**
 * Exchanges a local GCP/Firebase service account JSON (`GOOGLE_APPLICATION_CREDENTIALS`)
 * for a short-lived OAuth2 access token using Node's built-in `crypto` (zero SDK bloat).
 */
export async function getGoogleAccessTokenFromServiceAccount(
  credPath: string = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim() || '',
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  if (!credPath) return null;
  if (
    cachedOAuthToken &&
    cachedOAuthToken.credPath === credPath &&
    Date.now() < cachedOAuthToken.expiresAtMs - 60_000
  ) {
    return cachedOAuthToken.token;
  }
  const sa = JSON.parse(readFileSync(credPath, 'utf8')) as ServiceAccountJson;
  if (!sa.client_email || !sa.private_key) {
    throw new Error('Service account JSON missing client_email or private_key.');
  }
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claimB64 = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString('base64url');

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${claimB64}`);
  signer.end();
  const sigB64 = signer.sign(sa.private_key, 'base64url');
  const assertion = `${headerB64}.${claimB64}.${sigB64}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const res = await fetchFn(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed with HTTP ${res.status}`);
  }
  const parsed = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!parsed.access_token) {
    throw new Error('OAuth token response missing access_token.');
  }
  cachedOAuthToken = {
    token: parsed.access_token,
    expiresAtMs: Date.now() + (parsed.expires_in ?? 3600) * 1000,
    credPath,
  };
  return parsed.access_token;
}

export interface CatalogReadOptions {
  fetchFn?: typeof fetch;
  nowMs?: number;
  ttlMs?: number;
  forceEnable?: boolean;
  config?: FirestoreConfig;
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number = 4500,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = await getGoogleAccessTokenFromServiceAccount().catch(() => null);
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    return await fetchFn(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads `safety_places` from Firestore with in-memory TTL caching and graceful `null` fallback.
 */
export async function loadSafetyPlacesFromFirestore(
  kindFilter?: SafetyPlaceRecord['kind'],
  options: CatalogReadOptions = {},
): Promise<SafetyPlaceRecord[] | null> {
  if (!options.forceEnable && !isFirestoreCatalogEnabled()) return null;
  const now = options.nowMs ?? Date.now();
  const ttl = options.ttlMs ?? getCatalogTtlMs();
  const cfg = options.config ?? getFirestoreConfig();
  if (!cfg.projectId) return null;

  let records: SafetyPlaceRecord[] | null = null;
  if (safetyCache.entry && now < safetyCache.entry.expiresAtMs) {
    records = safetyCache.entry.value;
  } else if (now < safetyCache.backoffUntilMs) {
    return null;
  } else {
    const fetchFn = options.fetchFn ?? fetch;
    const baseUrl = `${getFirestoreDocumentsBaseUrl(cfg)}/safety_places`;
    try {
      const collected: SafetyPlaceRecord[] = [];
      let pageToken = '';
      for (let page = 0; page < 10; page += 1) {
        const qs = new URLSearchParams({ pageSize: '200' });
        if (pageToken) qs.set('pageToken', pageToken);
        const res = await fetchJsonWithTimeout(`${baseUrl}?${qs.toString()}`, fetchFn);
        if (!res.ok) {
          safetyCache.backoffUntilMs = now + NEGATIVE_BACKOFF_MS;
          return null;
        }
        const json = (await res.json()) as {
          documents?: FirestoreDocument[];
          nextPageToken?: string;
        };
        for (const doc of json.documents ?? []) {
          if (!doc.fields) continue;
          const decoded = fromFirestoreFields(doc.fields);
          if (typeof decoded.id === 'string' && typeof decoded.kind === 'string' && decoded.payload) {
            collected.push(decoded as unknown as SafetyPlaceRecord);
          }
        }
        if (!json.nextPageToken) break;
        pageToken = json.nextPageToken;
      }
      if (collected.length === 0) {
        safetyCache.backoffUntilMs = now + NEGATIVE_BACKOFF_MS;
        return null;
      }
      safetyCache.entry = { value: collected, expiresAtMs: now + ttl };
      records = collected;
    } catch {
      safetyCache.backoffUntilMs = now + NEGATIVE_BACKOFF_MS;
      return null;
    }
  }

  return kindFilter ? records.filter((r) => r.kind === kindFilter) : records;
}

/**
 * Loads one grid-bucketed `transit_tiles/{tileKey}` document with bounded LRU+TTL caching.
 */
export async function loadTransitTileFromFirestore(
  tileKey: string,
  options: CatalogReadOptions = {},
): Promise<CatalogStopEntry[] | null> {
  if (!options.forceEnable && !isFirestoreCatalogEnabled()) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(tileKey)) return null;
  const now = options.nowMs ?? Date.now();
  const ttl = options.ttlMs ?? getCatalogTtlMs();
  const cfg = options.config ?? getFirestoreConfig();
  if (!cfg.projectId) return null;

  const existing = tileCache.get(tileKey);
  if (existing && now < existing.expiresAtMs) {
    tileCache.delete(tileKey);
    tileCache.set(tileKey, existing);
    return existing.value;
  }

  const fetchFn = options.fetchFn ?? fetch;
  const url = `${getFirestoreDocumentsBaseUrl(cfg)}/transit_tiles/${encodeURIComponent(tileKey)}`;
  try {
    const res = await fetchJsonWithTimeout(url, fetchFn);
    if (res.status === 404) {
      setTileCache(tileKey, [], now + ttl);
      return [];
    }
    if (!res.ok) {
      setTileCache(tileKey, null, now + NEGATIVE_BACKOFF_MS);
      return null;
    }
    const doc = (await res.json()) as FirestoreDocument;
    const decoded = doc.fields ? fromFirestoreFields(doc.fields) : {};
    const stops = Array.isArray(decoded.stops) ? (decoded.stops as CatalogStopEntry[]) : [];
    setTileCache(tileKey, stops, now + ttl);
    return stops;
  } catch {
    setTileCache(tileKey, null, now + NEGATIVE_BACKOFF_MS);
    return null;
  }
}

function setTileCache(tileKey: string, value: CatalogStopEntry[] | null, expiresAtMs: number): void {
  if (tileCache.size >= MAX_CACHED_TILES) {
    const oldestKey = tileCache.keys().next().value;
    if (oldestKey) tileCache.delete(oldestKey);
  }
  tileCache.set(tileKey, { value, expiresAtMs });
}

/**
 * Searches stops across nearby grid tiles around `center` using only 1-9 Firestore reads
 * (subsequent requests hit the in-memory tile cache).
 */
export async function searchTransitStopsInFirestoreTiles(
  params: {
    center: LatLng;
    radiusMetres?: number;
    queryText: string;
    feed?: string;
    limit?: number;
  },
  options: CatalogReadOptions = {},
): Promise<{ stops: CatalogStopEntry[]; hasMore: boolean; tilesRead: number } | null> {
  if (!options.forceEnable && !isFirestoreCatalogEnabled()) return null;
  const radius = Math.min(Math.max(params.radiusMetres ?? 2500, 200), 5000);
  const keys = tileKeysForRadius(params.center, radius, DEFAULT_TILE_SIZE_DEG, 16);
  if (keys.length === 0) return null;

  const qLower = params.queryText.trim().toLowerCase();
  const feedFilter = (params.feed ?? '').trim().toLowerCase();
  const maxLimit = Math.min(Math.max(params.limit ?? 20, 1), 50);

  const tiles = await Promise.all(keys.map((k) => loadTransitTileFromFirestore(k, options)));
  if (tiles.some((t) => t === null)) return null;

  const seen = new Set<string>();
  const matched: CatalogStopEntry[] = [];
  for (const bucket of tiles) {
    for (const s of bucket ?? []) {
      const dedupe = `${s.feed}:${s.stopId}`;
      if (seen.has(dedupe)) continue;
      if (feedFilter && s.feed.toLowerCase() !== feedFilter) continue;
      if (
        qLower &&
        !s.stopName.toLowerCase().includes(qLower) &&
        s.stopId.toLowerCase() !== qLower &&
        s.stopCode.toLowerCase() !== qLower
      ) {
        continue;
      }
      seen.add(dedupe);
      matched.push(s);
    }
  }
  matched.sort((a, b) => a.stopName.localeCompare(b.stopName) || a.stopId.localeCompare(b.stopId));
  return {
    stops: matched.slice(0, maxLimit),
    hasMore: matched.length > maxLimit,
    tilesRead: keys.length,
  };
}

export async function getCatalogMetaFromFirestore(
  options: CatalogReadOptions = {},
): Promise<Record<string, unknown> | null> {
  if (!options.forceEnable && !isFirestoreCatalogEnabled()) return null;
  const now = options.nowMs ?? Date.now();
  const ttl = options.ttlMs ?? getCatalogTtlMs();
  const cfg = options.config ?? getFirestoreConfig();
  if (!cfg.projectId) return null;

  if (metaCache.entry && now < metaCache.entry.expiresAtMs) return metaCache.entry.value;
  if (now < metaCache.backoffUntilMs) return null;

  try {
    const res = await fetchJsonWithTimeout(
      `${getFirestoreDocumentsBaseUrl(cfg)}/transit_meta/summary`,
      options.fetchFn ?? fetch,
    );
    if (!res.ok) {
      metaCache.backoffUntilMs = now + NEGATIVE_BACKOFF_MS;
      return null;
    }
    const doc = (await res.json()) as FirestoreDocument;
    const data = doc.fields ? fromFirestoreFields(doc.fields) : {};
    metaCache.entry = { value: data, expiresAtMs: now + ttl };
    return data;
  } catch {
    metaCache.backoffUntilMs = now + NEGATIVE_BACKOFF_MS;
    return null;
  }
}

export function getCatalogStatus(): {
  enabled: boolean;
  projectId: string;
  databaseId: string;
  cachedSafetyPlaces: number;
  cachedTransitTiles: number;
  ttlMs: number;
} {
  const cfg = getFirestoreConfig();
  return {
    enabled: isFirestoreCatalogEnabled(),
    projectId: cfg.projectId,
    databaseId: cfg.databaseId,
    cachedSafetyPlaces: safetyCache.entry?.value.length ?? 0,
    cachedTransitTiles: tileCache.size,
    ttlMs: getCatalogTtlMs(),
  };
}
