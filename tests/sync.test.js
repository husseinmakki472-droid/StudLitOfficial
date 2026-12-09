// Account sync: server rules (last write wins, tombstones, progress merge),
// run against an in-memory store with a fake signed-in user.
const assert = require('assert');
const path = require('path');
const mem = new Map();
const fakeStore = {
  async get(key, o) { if (!mem.has(key)) return null; const v = mem.get(key); return o && o.type === 'json' ? JSON.parse(v) : v; },
  async set(key, v) { mem.set(key, v); },
  async setJSON(key, v) { mem.set(key, JSON.stringify(v)); },
  async delete(key) { mem.delete(key); },
  async list({ prefix }) { return { blobs: [...mem.keys()].filter((x) => x.startsWith(prefix)).map((key) => ({ key })) }; },
};
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return fakeStore; } } };
let user = { id: 'user-a' };
require.cache[require.resolve(fn('lib/auth'))] = { exports: { requirePlan: async () => ({ ok: true, user }) } };
require.cache[require.resolve(fn('lib/guard'))] = { exports: { guard: (e) => ({ headers: {}, body: JSON.parse(e.body) }) } };
const { handler } = require(fn('sync'));
const call = async (body) => { const r = await handler({ body: JSON.stringify(body), headers: {} }); return { status: r.statusCode, ...JSON.parse(r.body) }; };

(async () => {
  let r = await call({ action: 'put', sets: [{ id: '100', t: 10, data: 'j:{"id":"100","name":"A"}' }], srs: { c1: { last: 5, interval: 1 } } });
  assert.strictEqual(r.ok, true);
  r = await call({ action: 'index' });
  assert.deepStrictEqual(Object.keys(r.sets), ['100']);
  assert.strictEqual(r.srs.c1.interval, 1);
  // stale write is refused, newer wins
  r = await call({ action: 'put', sets: [{ id: '100', t: 5, data: 'j:{"old":1}' }] });
  assert.strictEqual(r.skipped[0].reason, 'stale');
  await call({ action: 'put', sets: [{ id: '100', t: 20, data: 'j:{"id":"100","name":"B"}' }] });
  r = await call({ action: 'get', ids: ['100'] });
  assert.ok(r.sets['100'].includes('"B"'));
  // progress merges card by card, newest wins
  r = await call({ action: 'put', srs: { c1: { last: 3, interval: 9 }, c2: { last: 7, interval: 2 } } });
  assert.strictEqual(r.srs.c1.interval, 1); assert.strictEqual(r.srs.c2.interval, 2);
  // delete leaves a tombstone; an older re-upload can't resurrect it
  await call({ action: 'put', deletes: [{ id: '100', t: 30 }] });
  r = await call({ action: 'index' });
  assert.ok(!r.sets['100'] && r.deleted['100'] === 30);
  // a stale index read drops an entry; the device's next request restores it
  await call({ action: 'put', sets: [{ id: 'q1', t: 200, data: 'j:{}' }] });
  const before = mem.get('u/user-a/index');
  await call({ action: 'put', sets: [{ id: 'q2', t: 201, data: 'j:{}' }] });
  mem.set('u/user-a/index', before);           // simulate the lost write
  r = await call({ action: 'index' });
  assert.ok(!r.sets.q2);
  await call({ action: 'put', have: [{ id: 'q1', t: 200 }, { id: 'q2', t: 201 }] });
  r = await call({ action: 'index' });
  assert.ok(r.sets.q1 && r.sets.q2);
  // a lost delete marker is restored the same way
  await call({ action: 'put', gone: [{ id: '100', t: 30 }] });
  r = await call({ action: 'index' });
  assert.strictEqual(r.deleted['100'], 30);
  r = await call({ action: 'put', sets: [{ id: '100', t: 25, data: 'j:{}' }] });
  assert.strictEqual(r.skipped[0].reason, 'deleted');
  // another user sees nothing of user-a
  user = { id: 'user-b' };
  r = await call({ action: 'index' });
  assert.deepStrictEqual(r.sets, {}); assert.deepStrictEqual(r.srs, {});
  // bad ids are ignored
  r = await call({ action: 'get', ids: ['../user-a/index'] });
  assert.deepStrictEqual(r.sets, {});
  console.log('sync: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
