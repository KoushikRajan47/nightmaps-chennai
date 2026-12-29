/**
 * Idempotent Firestore seed script for Nightmaps Chennai's city-wide catalog.
 *
 * Uses zero heavy SDKs (pure Node 24 `node:sqlite`, `node:crypto`, and Firestore REST `batchWrite`).
 *
 * Usage:
 *   npm run firestore:dry-run   # Validates checksums, tile counts & < 1 MiB doc sizes locally (zero writes)
 *   npm run firestore:seed      # Writes batches to Firestore using GOOGLE_APPLICATION_CREDENTIALS
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TILE_SIZE_DEG,
  MAX_FIRESTORE_DOC_SAFE_BYTES,
  encodeGeohash,
  estimateUtf8Bytes,
  groupByTileKey,
} from '../src/domain/transitTiles.ts';
import {
  CHENNAI_FEATURED_PLACES,
  CHENNAI_VERIFIED_INFRASTRUCTURE,
  CHENNAI_VERIFIED_PICKUP_BAYS,
} from '../src/server/chennaiVerifiedData.ts';
import {
  getFirestoreConfig,
  getFirestoreDocumentsBaseUrl,
  getGoogleAccessTokenFromServiceAccount,
  toFirestoreFields,
  type CatalogStopEntry,
} from '../src/server/firestoreCatalog.ts';

const EXPECTED_GTFS_SHA256 = 'f630b01edb5577c15fd4b9a6ff53c1c4013331035a735195eb4d96d33967a62d';
const BATCH_SIZE = 100;

interface PendingDoc {
  collection: string;
  id: string;
  data: Record<string, unknown>;
}

function safeDocId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'doc';
}

function buildPendingDocuments(): {
  docs: PendingDoc[];
  stats: Record<string, number>;
  maxDocBytes: number;
  maxDocPath: string;
} {
  const gtfsPath = fileURLToPath(new URL('../data/chennai-gtfs-v2.sqlite', import.meta.url));
  const actualSha = createHash('sha256').update(readFileSync(gtfsPath)).digest('hex');
  if (actualSha !== EXPECTED_GTFS_SHA256) {
    throw new Error(`GTFS v2 SQLite checksum mismatch: expected ${EXPECTED_GTFS_SHA256}, got ${actualSha}`);
  }

  const db = new DatabaseSync(gtfsPath, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');

  try {
    const metadata = Object.fromEntries(
      (db.prepare('SELECT key, value FROM metadata').all() as Array<{ key: string; value: string }>).map(
        (r) => [r.key, r.value],
      ),
    );
    const rawStops = db
      .prepare(
        'SELECT stop_id AS stopId, feed, stop_name AS stopName, stop_desc AS stopDesc, ' +
          'zone_id AS zoneId, location_type AS locationType, parent_station AS parentStation, ' +
          'platform_code AS platformCode, stop_code AS stopCode, lat, lng FROM stops',
      )
      .all() as unknown as CatalogStopEntry[];

    const rawPathways = db
      .prepare(
        'SELECT pathway_id AS pathwayId, from_stop_id AS fromStopId, to_stop_id AS toStopId, ' +
          'pathway_mode AS pathwayMode, is_bidirectional AS isBidirectional FROM pathways',
      )
      .all() as unknown as Array<{
      pathwayId: string;
      fromStopId: string;
      toStopId: string;
      pathwayMode: number;
      isBidirectional: number;
    }>;

    const pathwaysByStop = new Map<string, typeof rawPathways>();
    for (const pw of rawPathways) {
      for (const sid of [pw.fromStopId, pw.toStopId]) {
        const list = pathwaysByStop.get(sid);
        if (list) list.push(pw);
        else pathwaysByStop.set(sid, [pw]);
      }
    }

    const enrichedStops: CatalogStopEntry[] = rawStops.map((s) => {
      const pw = pathwaysByStop.get(s.stopId);
      return pw && pw.length > 0 ? { ...s, pathways: pw.slice(0, 40) } : s;
    });

    const rawRoutes = db
      .prepare(
        'SELECT route_id AS routeId, agency_id AS agencyId, route_short_name AS routeShortName, ' +
          'route_long_name AS routeLongName, route_type AS routeType FROM routes ORDER BY agency_id, route_short_name, route_id',
      )
      .all() as unknown as Array<{
      routeId: string;
      agencyId: string;
      routeShortName: string;
      routeLongName: string;
      routeType: number;
    }>;

    const docs: PendingDoc[] = [];

    // 1. Verified emergency infrastructure, pickup bays & featured places
    for (const pt of CHENNAI_VERIFIED_INFRASTRUCTURE) {
      docs.push({
        collection: 'safety_places',
        id: safeDocId(pt.id),
        data: {
          id: safeDocId(pt.id),
          kind: 'infrastructure',
          category: pt.category,
          geohash: encodeGeohash(pt.position.lat, pt.position.lng, 7) ?? '',
          lat: pt.position.lat,
          lng: pt.position.lng,
          payload: pt,
        },
      });
    }
    for (const bay of CHENNAI_VERIFIED_PICKUP_BAYS) {
      docs.push({
        collection: 'safety_places',
        id: safeDocId(bay.id),
        data: {
          id: safeDocId(bay.id),
          kind: 'pickup_bay',
          category: 'pickup_bay',
          geohash: encodeGeohash(bay.position.lat, bay.position.lng, 7) ?? '',
          lat: bay.position.lat,
          lng: bay.position.lng,
          payload: bay,
        },
      });
    }
    for (const place of CHENNAI_FEATURED_PLACES) {
      docs.push({
        collection: 'safety_places',
        id: safeDocId(place.id),
        data: {
          id: safeDocId(place.id),
          kind: 'featured_place',
          category: place.category,
          geohash: encodeGeohash(place.lat, place.lng, 7) ?? '',
          lat: place.lat,
          lng: place.lng,
          payload: place,
        },
      });
    }

    // 2. Grid-bucketed transit stops (+ embedded Suburban Rail pathways)
    const tileBuckets = groupByTileKey(
      enrichedStops,
      (s) => ({ lat: s.lat, lng: s.lng }),
      DEFAULT_TILE_SIZE_DEG,
    );
    for (const [tileKey, stops] of tileBuckets.entries()) {
      docs.push({
        collection: 'transit_tiles',
        id: tileKey,
        data: {
          tileKey,
          stepDeg: DEFAULT_TILE_SIZE_DEG,
          stopCount: stops.length,
          stops,
        },
      });
    }

    // 3. Bucketed route metadata (~100-250 routes per doc to stay tiny & well under Spark write cap)
    const routesByAgency = new Map<string, typeof rawRoutes>();
    for (const r of rawRoutes) {
      const agencyKey = safeDocId(r.agencyId || 'unknown');
      const list = routesByAgency.get(agencyKey);
      if (list) list.push(r);
      else routesByAgency.set(agencyKey, [r]);
    }
    let routeBucketCount = 0;
    const ROUTES_PER_BUCKET = 250;
    for (const [agencyKey, list] of routesByAgency.entries()) {
      for (let i = 0; i < list.length; i += ROUTES_PER_BUCKET) {
        const chunk = list.slice(i, i + ROUTES_PER_BUCKET);
        const bucketId = safeDocId(`${agencyKey}_${Math.floor(i / ROUTES_PER_BUCKET)}`);
        routeBucketCount += 1;
        docs.push({
          collection: 'transit_routes',
          id: bucketId,
          data: {
            bucketId,
            agencyId: agencyKey,
            routeCount: chunk.length,
            routes: chunk,
          },
        });
      }
    }

    // 4. Summary metadata doc
    docs.push({
      collection: 'transit_meta',
      id: 'summary',
      data: {
        schemaVersion: 1,
        gtfsSha256: actualSha,
        tileStepDeg: DEFAULT_TILE_SIZE_DEG,
        counts: {
          safetyPlaces:
            CHENNAI_VERIFIED_INFRASTRUCTURE.length +
            CHENNAI_VERIFIED_PICKUP_BAYS.length +
            CHENNAI_FEATURED_PLACES.length,
          stops: enrichedStops.length,
          routes: rawRoutes.length,
          pathways: rawPathways.length,
          transitTiles: tileBuckets.size,
          routeBuckets: routeBucketCount,
        },
        sourceMetadata: metadata,
        preparedAtUtc: new Date().toISOString(),
      },
    });

    let maxDocBytes = 0;
    let maxDocPath = '';
    for (const doc of docs) {
      const size = estimateUtf8Bytes(doc.data);
      if (size > maxDocBytes) {
        maxDocBytes = size;
        maxDocPath = `${doc.collection}/${doc.id}`;
      }
      if (size > MAX_FIRESTORE_DOC_SAFE_BYTES) {
        throw new Error(
          `Document ${doc.collection}/${doc.id} exceeds safe Firestore cap (${size} > ${MAX_FIRESTORE_DOC_SAFE_BYTES} bytes).`,
        );
      }
    }

    return {
      docs,
      stats: {
        totalDocs: docs.length,
        safetyPlaces:
          CHENNAI_VERIFIED_INFRASTRUCTURE.length +
          CHENNAI_VERIFIED_PICKUP_BAYS.length +
          CHENNAI_FEATURED_PLACES.length,
        transitTiles: tileBuckets.size,
        routeBuckets: routeBucketCount,
        stops: enrichedStops.length,
        routes: rawRoutes.length,
        pathways: rawPathways.length,
      },
      maxDocBytes,
      maxDocPath,
    };
  } finally {
    db.close();
  }
}

async function commitBatches(docs: PendingDoc[]): Promise<void> {
  const cfg = getFirestoreConfig();
  if (!cfg.projectId) {
    throw new Error('Missing Firebase projectId (set FIREBASE_PROJECT_ID or check firebase-applet-config.json).');
  }
  const token = await getGoogleAccessTokenFromServiceAccount();
  if (!token) {
    throw new Error(
      'Set GOOGLE_APPLICATION_CREDENTIALS to a local Firebase service account JSON file before running --commit.',
    );
  }
  const baseUrl = getFirestoreDocumentsBaseUrl(cfg);
  const rootPrefix = `projects/${cfg.projectId}/databases/${cfg.databaseId}/documents`;
  const commitUrl = `${baseUrl}:commit`;

  let uploaded = 0;
  for (let i = 0; i < docs.length; i += BATCH_SIZE) {
    const chunk = docs.slice(i, i + BATCH_SIZE);
    const writes = chunk.map((doc) => ({
      update: {
        name: `${rootPrefix}/${doc.collection}/${doc.id}`,
        fields: toFirestoreFields(doc.data),
      },
    }));

    let attempt = 0;
    while (true) {
      attempt += 1;
      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ writes }),
      });
      if (res.ok) break;
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        await new Promise((r) => setTimeout(r, 600 * attempt));
        continue;
      }
      const errBody = await res.text().catch(() => '');
      throw new Error(`Firestore batch commit failed (HTTP ${res.status}): ${errBody.slice(0, 300)}`);
    }
    uploaded += chunk.length;
    console.log(`Committed ${uploaded}/${docs.length} documents to ${cfg.projectId}/${cfg.databaseId}`);
  }
}

async function main(): Promise<void> {
  const shouldCommit = process.argv.includes('--commit');
  const cfg = getFirestoreConfig();
  const { docs, stats, maxDocBytes, maxDocPath } = buildPendingDocuments();

  console.log('Nightmaps Chennai Firestore Seed Summary');
  console.log(JSON.stringify({ mode: shouldCommit ? 'commit' : 'dry-run', target: cfg, stats, maxDocPath, maxDocBytes }, null, 2));

  if (!shouldCommit) {
    console.log('Dry-run complete (zero writes performed). Run `npm run firestore:seed` with GOOGLE_APPLICATION_CREDENTIALS set to upload.');
    return;
  }
  await commitBatches(docs);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
