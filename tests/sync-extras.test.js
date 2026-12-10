// Exam plans, folders and missed questions sync per account: newest copy of
// each item wins, deletes beat older copies, and accounts stay separate.
const assert = require('assert');
const path = require('path');
const mem = new Map();
const fakeStore = {
  async get(key, o) { if (!mem.has(key)) return null; const v = mem.get(key); return o && o.type === 'json' ? JSON.parse(v) : v; },
  async set(key, v) { mem.set(key, v); },
  async setJSON(key, v) { mem.set(key, JSON.stringify(v)); },
  async delete(key) { mem.delete(key); },
};
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return fakeStore; } } };
let user = { id: 'user-a' };
require.cache[require.resolve(fn('lib/auth'))] = { exports: { requirePlan: async () => ({ ok: true, user }) } };
require.cache[require.resolve(fn('lib/guard'))] = { exports: { guard: (e) => ({ headers: {}, body: JSON.parse(e.body) }) } };
const { handler } = require(fn('sync'));
const call = async (body) => { const r = await handler({ body: JSON.stringify(body), headers: {} }); return { status: r.statusCode, ...JSON.parse(r.body) }; };

(async () => {
  // laptop saves an exam in a folder
  let r = await call({ action: 'put', extras: { exams: { ex1: { id: 'ex1', name: 'Bio final', folder: 'Bio', date: '2026-12-19', t: 100 } }, folders: { Bio: 90 }, missed: { 's1|q:abc': { q: 'abc', misses: 2, last: 50 } } } });
  assert.strictEqual(r.ok, true);
  // phone reads it
  r = await call({ action: 'index' });
  assert.strictEqual(r.extras.exams.ex1.folder, 'Bio');
  assert.strictEqual(r.extras.folders.Bio, 90);
  assert.strictEqual(r.extras.missed['s1|q:abc'].misses, 2);
  // phone sends an older copy: the newer one stays
  r = await call({ action: 'put', extras: { exams: { ex1: { id: 'ex1', name: 'stale', t: 50 } } } });
  assert.strictEqual(r.extras.exams.ex1.name, 'Bio final');
  // phone edits it: the newer copy wins
  r = await call({ action: 'put', extras: { exams: { ex1: { id: 'ex1', name: 'Bio final v2', folder: 'Bio', date: '2026-12-19', t: 200 } } } });
  assert.strictEqual(r.extras.exams.ex1.name, 'Bio final v2');
  // laptop deletes it later: gone everywhere, and an older copy can't bring it back
  r = await call({ action: 'put', extras: { examsGone: { ex1: 300 } } });
  assert.ok(!r.extras.exams.ex1);
  r = await call({ action: 'put', extras: { exams: { ex1: { id: 'ex1', name: 'zombie', t: 250 } } } });
  assert.ok(!r.extras.exams.ex1);
  // fixing a missed question on another device carries over
  r = await call({ action: 'put', extras: { missed: { 's1|q:abc': { q: 'abc', misses: 2, last: 50, fixed: 400 } } } });
  assert.strictEqual(r.extras.missed['s1|q:abc'].fixed, 400);
  // folder deleted, then re-made later: it comes back
  r = await call({ action: 'put', extras: { foldersGone: { Bio: 500 } } });
  assert.ok(!r.extras.folders.Bio);
  r = await call({ action: 'put', extras: { folders: { Bio: 600 } } });
  assert.strictEqual(r.extras.folders.Bio, 600);
  // junk is ignored, not stored
  r = await call({ action: 'put', extras: { exams: { 'bad id!': { t: 1 }, ok1: 'nope' }, missed: 'x' } });
  assert.ok(!r.extras.exams['bad id!'] && !r.extras.exams.ok1);
  // another account sees none of it
  user = { id: 'user-b' };
  r = await call({ action: 'index' });
  assert.strictEqual(r.extras, null);
  console.log('sync-extras: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
