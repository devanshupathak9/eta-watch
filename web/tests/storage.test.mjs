// Run from the repo root with:  node --test web/tests/*.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

globalThis.localStorage = makeStorage();
globalThis.sessionStorage = makeStorage();

const {
  MAX_RECENT_PLACES,
  normalizePlace,
  upsertRecentPlace,
  removeRecentPlace,
  recentsStore,
  wipeEverything,
} = await import('../js/storage.js');

test('MAX_RECENT_PLACES caches at least 3 places', () => {
  assert.ok(MAX_RECENT_PLACES >= 3);
});

test('upsertRecentPlace keeps most recent first, deduplicates, and caps at limit', () => {
  let list = [];
  list = upsertRecentPlace(list, { placeId: 'p1', label: 'Office' });
  list = upsertRecentPlace(list, { placeId: 'p2', label: 'Home' });
  list = upsertRecentPlace(list, { placeId: 'p3', label: 'Airport' });
  list = upsertRecentPlace(list, { placeId: 'p1', label: 'Office HQ' }); // same placeId moves to front
  assert.deepEqual(list, [
    { placeId: 'p1', label: 'Office HQ' },
    { placeId: 'p3', label: 'Airport' },
    { placeId: 'p2', label: 'Home' },
  ]);

  list = upsertRecentPlace(list, { placeId: null, label: '123 Main St' });
  list = upsertRecentPlace(list, { placeId: null, label: '456 Oak Ave' });
  list = upsertRecentPlace(list, { placeId: 'p6', label: 'Station' });
  assert.equal(list.length, MAX_RECENT_PLACES);
  assert.equal(list[0].label, 'Station');
  assert.ok(!list.some((p) => p.placeId === 'p2'), 'oldest entry evicted');
});

test('upsertRecentPlace deduplicates free-text addresses case-insensitively', () => {
  let list = upsertRecentPlace([], { placeId: null, label: '123 Main St' });
  list = upsertRecentPlace(list, { placeId: null, label: '  123 main st  ' });
  assert.deepEqual(list, [{ placeId: null, label: '123 main st' }]);
});

test('normalizePlace rejects blank or invalid places', () => {
  assert.equal(normalizePlace(null), null);
  assert.equal(normalizePlace({ placeId: 'p1', label: '   ' }), null);
  assert.deepEqual(normalizePlace({ placeId: '', label: ' Work ' }), { placeId: null, label: 'Work' });
});

test('removeRecentPlace removes matching place by placeId or label', () => {
  const initial = [
    { placeId: 'p1', label: 'Work' },
    { placeId: null, label: 'Gym' },
  ];
  assert.deepEqual(removeRecentPlace(initial, { placeId: 'p1', label: 'Work' }), [{ placeId: null, label: 'Gym' }]);
  assert.deepEqual(removeRecentPlace(initial, { placeId: null, label: 'gym' }), [{ placeId: 'p1', label: 'Work' }]);
});

test('recentsStore persists separate origin and destination caches and wipeEverything clears them', () => {
  globalThis.localStorage.removeItem('etawatch.recents');
  recentsStore.add('origins', { placeId: 'o1', label: 'Home' });
  recentsStore.add('origins', { placeId: 'o2', label: 'Cafe' });
  recentsStore.add('origins', { placeId: 'o3', label: 'Station' });
  recentsStore.add('destinations', { placeId: 'd1', label: 'Office' });
  recentsStore.add('destinations', { placeId: 'd2', label: 'Airport' });
  recentsStore.add('destinations', { placeId: 'd3', label: 'Park' });

  const loaded = recentsStore.load();
  assert.equal(loaded.origins.length, 3);
  assert.equal(loaded.destinations.length, 3);
  assert.equal(loaded.origins[0].label, 'Station');
  assert.equal(loaded.destinations[0].label, 'Park');

  recentsStore.remove('origins', { placeId: 'o2', label: 'Cafe' });
  assert.deepEqual(recentsStore.load().origins.map((p) => p.label), ['Station', 'Home']);

  wipeEverything();
  assert.deepEqual(recentsStore.load(), { origins: [], destinations: [] });
});
