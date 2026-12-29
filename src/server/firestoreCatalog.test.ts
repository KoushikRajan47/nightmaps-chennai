import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fromFirestoreFields,
  isFirestoreCatalogEnabled,
  loadSafetyPlacesFromFirestore,
  loadTransitTileFromFirestore,
  resetFirestoreCatalogCaches,
  searchTransitStopsInFirestoreTiles,
  toFirestoreFields,
} from './firestoreCatalog.ts';

test('toFirestoreFields / fromFirestoreFields round-trips nested types cleanly', () => {
  const input = {
    id: 'gcp-j3-guindy',
    active: true,
    count: 42,
    lat: 13.0089,
    note: null,
    tags: ['police', '24x7'],
    nested: { name: 'Guindy', ok: false },
    ignored: undefined,
  };
  const decoded = fromFirestoreFields(toFirestoreFields(input));
  assert.deepEqual(decoded, {
    id: 'gcp-j3-guindy',
    active: true,
    count: 42,
    lat: 13.0089,
    note: null,
    tags: ['police', '24x7'],
    nested: { name: 'Guindy', ok: false },
  });
});

test('isFirestoreCatalogEnabled defaults to false unless USE_FIRESTORE_CATALOG=true', () => {
  const prev = process.env.USE_FIRESTORE_CATALOG;
  try {
    delete process.env.USE_FIRESTORE_CATALOG;
    assert.equal(isFirestoreCatalogEnabled(), false);
    process.env.USE_FIRESTORE_CATALOG = 'true';
    assert.equal(isFirestoreCatalogEnabled(), true);
  } finally {
    if (prev === undefined) delete process.env.USE_FIRESTORE_CATALOG;
    else process.env.USE_FIRESTORE_CATALOG = prev;
  }
});

test('loadSafetyPlacesFromFirestore caches results within TTL and handles outages via backoff', async () => {
  resetFirestoreCatalogCaches();
  let calls = 0;
  const fakeFetch: typeof fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        documents: [
          {
            fields: toFirestoreFields({
              id: 'gcp-j3-guindy',
              kind: 'infrastructure',
              category: 'police',
              geohash: 'tf3436s',
              lat: 13.0089,
              lng: 80.2134,
              payload: { id: 'gcp-j3-guindy', name: 'J-3 Guindy Police Station' },
            }),
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const cfg = { projectId: 'test-proj', databaseId: 'test-db' };
  const first = await loadSafetyPlacesFromFirestore('infrastructure', {
    forceEnable: true,
    config: cfg,
    fetchFn: fakeFetch,
    nowMs: 1_000,
    ttlMs: 60_000,
  });
  const second = await loadSafetyPlacesFromFirestore(undefined, {
    forceEnable: true,
    config: cfg,
    fetchFn: fakeFetch,
    nowMs: 2_000,
    ttlMs: 60_000,
  });
  assert.equal(first?.length, 1);
  assert.equal(second?.length, 1);
  assert.equal(calls, 1);

  // Backoff after HTTP 503 prevents retry storms
  resetFirestoreCatalogCaches();
  let failCalls = 0;
  const failingFetch: typeof fetch = async () => {
    failCalls += 1;
    return new Response('unavailable', { status: 503 });
  };
  assert.equal(
    await loadSafetyPlacesFromFirestore(undefined, {
      forceEnable: true,
      config: cfg,
      fetchFn: failingFetch,
      nowMs: 10_000,
    }),
    null,
  );
  assert.equal(
    await loadSafetyPlacesFromFirestore(undefined, {
      forceEnable: true,
      config: cfg,
      fetchFn: failingFetch,
      nowMs: 15_000,
    }),
    null,
  );
  assert.equal(failCalls, 1);
});

test('loadTransitTileFromFirestore and searchTransitStopsInFirestoreTiles filter stops cleanly', async () => {
  resetFirestoreCatalogCaches();
  const cfg = { projectId: 'test-proj', databaseId: 'test-db' };
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/transit_tiles/t_867_5347')) {
      return new Response(
        JSON.stringify({
          fields: toFirestoreFields({
            stops: [
              {
                stopId: 'CMRL_GUINDY',
                feed: 'cmrl',
                stopName: 'Guindy Metro',
                stopDesc: '',
                zoneId: 'Z1',
                locationType: 1,
                parentStation: null,
                platformCode: '',
                stopCode: 'GNDY',
                lat: 13.0091,
                lng: 80.2131,
              },
            ],
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const single = await loadTransitTileFromFirestore('t_867_5347', {
    forceEnable: true,
    config: cfg,
    fetchFn: fakeFetch,
    nowMs: 1_000,
  });
  assert.equal(single?.length, 1);

  const search = await searchTransitStopsInFirestoreTiles(
    { center: { lat: 13.0091, lng: 80.2131 }, radiusMetres: 400, queryText: 'guindy', feed: 'cmrl' },
    { forceEnable: true, config: cfg, fetchFn: fakeFetch, nowMs: 2_000 },
  );
  assert.equal(search?.stops.length, 1);
  assert.equal(search?.stops[0].stopId, 'CMRL_GUINDY');
  assert.equal(search?.hasMore, false);
});
