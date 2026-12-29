import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TILE_SIZE_DEG,
  encodeGeohash,
  estimateUtf8Bytes,
  groupByTileKey,
  tileKeyForLatLng,
  tileKeysForBounds,
  tileKeysForRadius,
} from './transitTiles.ts';

test('tileKeyForLatLng produces deterministic Firestore-safe keys for Chennai and rejects invalid coords', () => {
  const guindy = tileKeyForLatLng(13.0091, 80.2131);
  assert.ok(guindy);
  assert.match(guindy, /^[a-zA-Z0-9_-]+$/);
  assert.equal(guindy, tileKeyForLatLng(13.0095, 80.2135));
  assert.notEqual(guindy, tileKeyForLatLng(13.0827, 80.2707));

  assert.equal(tileKeyForLatLng(-1.2, -3.4), 't_m80_m227');
  assert.equal(tileKeyForLatLng(91, 80.2), null);
  assert.equal(tileKeyForLatLng(13.0, Number.NaN), null);
  assert.equal(tileKeyForLatLng(13.0, 80.2, 0), null);
});

test('tileKeysForBounds and tileKeysForRadius cap oversized queries and stay centered', () => {
  const single = tileKeysForRadius({ lat: 13.0091, lng: 80.2131 }, 50);
  assert.ok(single.length >= 1 && single.length <= 4);
  assert.ok(single.includes(tileKeyForLatLng(13.0091, 80.2131)!));

  const capped = tileKeysForBounds(12.6, 79.6, 13.5, 80.4, DEFAULT_TILE_SIZE_DEG, 12);
  assert.equal(capped.length, 12);
  const centerKey = tileKeyForLatLng(13.05, 80.0)!;
  assert.equal(capped[0], centerKey);

  assert.deepEqual(tileKeysForRadius({ lat: 13.0, lng: 80.2 }, -10), []);
});

test('encodeGeohash encodes Chennai Guindy cleanly and rejects out-of-range inputs', () => {
  const hash7 = encodeGeohash(13.0091, 80.2131, 7);
  assert.equal(hash7?.length, 7);
  assert.ok(hash7?.startsWith('tf34'));
  assert.equal(encodeGeohash(13.0, 200, 7), null);
  assert.equal(encodeGeohash(13.0, 80.2, 0), null);
});

test('groupByTileKey buckets items deterministically and estimateUtf8Bytes tracks multibyte Tamil text', () => {
  const items = [
    { id: '1', lat: 13.0091, lng: 80.2131 },
    { id: '2', lat: 13.0093, lng: 80.2132 },
    { id: '3', lat: 13.0827, lng: 80.2707 },
  ];
  const grouped = groupByTileKey(items, (i) => ({ lat: i.lat, lng: i.lng }));
  assert.equal(grouped.size, 2);
  const guindyBucket = grouped.get(tileKeyForLatLng(13.0091, 80.2131)!);
  assert.equal(guindyBucket?.length, 2);

  const bytes = estimateUtf8Bytes({ name: 'கிண்டி' });
  assert.ok(bytes > JSON.stringify({ name: 'கிண்டி' }).length);
});
