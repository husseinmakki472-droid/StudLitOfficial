// Online dots in study groups: shown after a check-in, gone when the tab is
// hidden or after 5 minutes, and never shown if the student turned it off
// or is hidden from the leaderboard.
const assert = require('assert');
const path = require('path');
const stores = {};
function storeFor(name) {
  if (!stores[name]) { const mem = new Map(); stores[name] = { mem,
    async get(k, o) { if (!mem.has(k)) return null; const v = mem.get(k); return o && o.type === 'json' ? JSON.parse(v) : v; },
    async set(k, v) { mem.set(k, v); }, async setJSON(k, v) { mem.set(k, JSON.stringify(v)); }, async delete(k) { mem.delete(k); } }; }
  return stores[name];
}
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore: storeFor } };
let user = { id: 'u-a' };
require.cache[require.resolve(fn('lib/auth'))] = { exports: { requirePlan: async () => ({ ok: true, user }) } };
require.cache[require.resolve(fn('lib/guard'))] = { exports: { guard: (e) => ({ headers: {}, body: JSON.parse(e.body) }), rateLimit: () => ({ limited: false }), HOUR: 3600000 } };
const G = require(fn('lib/groups'));
const { handler } = require(fn('groups'));
const as = (id) => { user = { id }; };
const call = async (b) => { const r = await handler({ body: JSON.stringify(b), headers: {} }); return Object.assign({ status: r.statusCode }, JSON.parse(r.body)); };
const lb = storeFor('leaderboard');
const setRec = (u, rec) => lb.mem.set('p/' + u, JSON.stringify(Object.assign({ nick: u }, rec)));

(async () => {
  // Someone in no group: a ping does nothing.
  as('u-lonely'); let r = await call({ action: 'ping' }); assert.strictEqual(r.groups, 0);
  assert.ok(!storeFor('groups').mem.has('o/u-lonely'));

  as('u-a'); r = await call({ action: 'create', name: 'Online test', mode: 'points' });
  const id = r.id, code = r.code;
  as('u-b'); await call({ action: 'join', code });
  setRec('u-a', { nick: 'Amy' }); setRec('u-b', { nick: 'Ben' });
  const onlineOf = async (name) => { as('u-a'); const v = await call({ action: 'view', id }); return v.rows.find(x => x.name === name).online; };

  assert.strictEqual(await onlineOf('Ben'), false);            // hasn't checked in
  as('u-b'); r = await call({ action: 'ping' }); assert.strictEqual(r.shown, true);
  assert.strictEqual(await onlineOf('Ben'), true);             // checked in just now
  as('u-b'); await call({ action: 'ping', away: true });
  assert.strictEqual(await onlineOf('Ben'), false);            // tab hidden
  storeFor('groups').mem.set('o/u-b', JSON.stringify({ t: Date.now() - G.ONLINE_MS - 1000 }));
  assert.strictEqual(await onlineOf('Ben'), false);            // more than 5 minutes ago
  // Turned off in Settings: pings are ignored and the dot never shows.
  setRec('u-b', { nick: 'Ben', hideOnline: true });
  as('u-b'); r = await call({ action: 'ping' }); assert.strictEqual(r.shown, false);
  storeFor('groups').mem.set('o/u-b', JSON.stringify({ t: Date.now() }));
  assert.strictEqual(await onlineOf('Ben'), false);
  // Hidden from the leaderboard: also never shown.
  setRec('u-b', { nick: 'Ben', hidden: true });
  assert.strictEqual(await onlineOf('Hidden student'), false);
  // Pure rule.
  assert.strictEqual(G.isOnline({}, { t: 1000 }, 1000 + G.ONLINE_MS - 1), true);
  assert.strictEqual(G.isOnline({ hideOnline: true }, { t: 1000 }, 1001), false);
  console.log('groups-online: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
