// 20 podcasts a month, reset with the month.
const assert = require('assert');
const path = require('path');
const mem = new Map();
const st = { async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; }, async setJSON(k, v) { mem.set(k, JSON.stringify(v)); } };
require.cache[require.resolve(path.join(__dirname, '../netlify/functions/lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return st; } } };
const auth = require('../netlify/functions/lib/auth');
(async () => {
  let u = await auth.podcastUsage('u1');
  assert.strictEqual(u.remaining, 20);
  for (let i = 0; i < 20; i++) await auth.recordPodcast('u1');
  u = await auth.podcastUsage('u1');
  assert.strictEqual(u.remaining, 0);
  // last month's count doesn't carry over
  mem.set('pod/u1', JSON.stringify({ month: '2000-01', count: 20 }));
  u = await auth.podcastUsage('u1');
  assert.strictEqual(u.remaining, 20);
  console.log('podcast-limit: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
