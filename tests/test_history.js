const assert = require('node:assert/strict');
const test = require('node:test');
const { createStore, LIMIT } = require('../web/session-history.js');

test('stores completed image bytes and preserves input kind and order', async () => {
  let snapshot, selected, chosen;
  const store = createStore({
    fetchImage: async (url) => ({ ok: true, blob: async () => `bytes:${url}` }),
    onChange: (items, active) => { snapshot = items; selected = active; },
    onSelect: (payload) => { chosen = payload; },
  });
  await store.add({ kind: 'cached', label: '样本 A', inputUrl: '/a', outputUrl: '/b' });
  await store.add({ kind: 'research', label: '自选研究输入', inputUrl: 'blob:x', outputUrl: 'blob:y' });
  assert.deepEqual(snapshot.map((entry) => entry.kind), ['research', 'cached']);
  assert.equal(selected, snapshot[0].id);
  assert.equal(store.select(snapshot[1].id), true);
  assert.equal(chosen.inputBlob, 'bytes:/a');
  assert.equal(chosen.outputBlob, 'bytes:/b');
  assert.equal(chosen.kind, 'cached');
  assert.equal(selected, snapshot[1].id);
  store.clear();
  assert.equal(snapshot.length, 0);
});

test('bounded history discards late image responses after clear and rejects failed images', async () => {
  let release, snapshot, selectCount = 0;
  const delayed = new Promise((resolve) => { release = resolve; });
  const store = createStore({
    fetchImage: (url) => url === 'slow' ? delayed : Promise.resolve({ ok: false }),
    onChange: (items) => { snapshot = items; },
    onSelect: () => { selectCount++; },
  });
  const pending = store.add({ kind: 'live', label: 'A', inputUrl: 'slow', outputUrl: 'slow' });
  assert.equal(snapshot[0].state, 'loading');
  store.clear();
  release({ ok: true, blob: async () => 'pixels' });
  await pending;
  assert.equal(snapshot.length, 0);
  await store.add({ kind: 'live', label: 'B', inputUrl: 'bad', outputUrl: 'bad' });
  assert.equal(snapshot[0].state, 'error');
  assert.equal(store.select(snapshot[0].id), false);
  assert.equal(selectCount, 0);
  for (let i = 0; i < LIMIT + 2; i++) {
    await store.add({ kind: 'cached', label: String(i), inputUrl: 'bad', outputUrl: 'bad' });
  }
  assert.equal(snapshot.length, LIMIT);
  assert.equal(snapshot[0].label, String(LIMIT + 1));
});
