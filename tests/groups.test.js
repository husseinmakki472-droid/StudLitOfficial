// Study groups: create, join by code, limits, privacy, the three challenge
// modes, mode changes waiting a week, the weekly winner (ties included),
// leave / remove / new code / delete, and hidden students.
const assert = require('assert');
const path = require('path');
const stores = {};
function storeFor(name) {
  if (!stores[name]) {
    const mem = new Map();
    stores[name] = {
      mem,
      async get(key, o) { if (!mem.has(key)) return null; const v = mem.get(key); return o && o.type === 'json' ? JSON.parse(v) : v; },
      async set(key, v) { mem.set(key, v); },
      async setJSON(key, v) { mem.set(key, JSON.stringify(v)); },
      async delete(key) { mem.delete(key); },
    };
  }
  return stores[name];
}
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore: storeFor } };
let user = { id: 'u-owner' };
require.cache[require.resolve(fn('lib/auth'))] = { exports: { requirePlan: async () => ({ ok: true, user }) } };
let codeTries = 0;
require.cache[require.resolve(fn('lib/guard'))] = { exports: {
  guard: (e) => ({ headers: {}, body: JSON.parse(e.body) }),
  rateLimit: () => ({ limited: ++codeTries > 1000 }), HOUR: 3600000,
} };
const G = require(fn('lib/groups'));
const P = require(fn('lib/points'));
const { handler } = require(fn('groups'));
const as = (id) => { user = { id }; };
const call = async (body) => { const r = await handler({ body: JSON.stringify(body), headers: {} }); return Object.assign({ status: r.statusCode }, JSON.parse(r.body)); };
const lb = storeFor('leaderboard');
const NOW = Date.now(), WK = P.weekKey(NOW), LW = P.weekKey(NOW - 7 * 86400000);
function setRec(uid, rec) { lb.mem.set('p/' + uid, JSON.stringify(Object.assign(P.blankRecord(), rec))); }
const days = (m) => { const o = {}; o[P.dayKey(NOW)] = m; return o; };

(async () => {
  // ── Pure rules ────────────────────────────────────────────────────────
  assert.ok(G.cleanName('BIOL 2111 Squad').name);
  assert.ok(G.cleanName('x').error);
  assert.ok(G.cleanName('a'.repeat(31)).error);
  assert.ok(G.cleanName('sh1t heads').error);
  assert.strictEqual(G.newCode().length, 8);
  assert.ok(/^[A-HJ-NP-Z2-9]{8}$/.test(G.newCode()));
  // Combo math: 1 hour of focus = 30 points.
  assert.strictEqual(G.scoreOf('both', { p: 100, m: 60 }), 130);
  assert.strictEqual(G.scoreOf('hours', { p: 100, m: 60 }), 60);
  assert.strictEqual(G.scoreOf('points', { p: 100, m: 60 }), 100);
  // Ties: whoever got there first wins.
  const tied = G.rank([{ name: 'B', score: 50, at: 200 }, { name: 'A', score: 50, at: 100 }, { name: 'C', score: 70, at: 300 }]);
  assert.deepStrictEqual(tied.map(r => r.name), ['C', 'A', 'B']);

  // ── Create ────────────────────────────────────────────────────────────
  as('u-owner');
  let r = await call({ action: 'create', name: 'Roommates', emoji: '🔥', mode: 'both' });
  assert.strictEqual(r.status, 200);
  const gid = r.id; let code = r.code;
  assert.ok(/^g[a-f0-9]{18}$/.test(gid));
  r = await call({ action: 'create', name: 'x' });
  assert.strictEqual(r.code, 'bad_name');

  // ── Preview + join by code ───────────────────────────────────────────
  as('u-sara');
  r = await call({ action: 'preview', code });
  assert.strictEqual(r.name, 'Roommates'); assert.strictEqual(r.mode, 'both'); assert.strictEqual(r.members, 1);
  r = await call({ action: 'join', code: code.toLowerCase() });  // codes aren't case-sensitive
  assert.strictEqual(r.joined, true); assert.strictEqual(r.members, 2);
  r = await call({ action: 'join', code });                      // joining twice is harmless
  assert.strictEqual(r.already, true); assert.strictEqual(r.members, 2);
  r = await call({ action: 'join', code: 'ZZZZZZZZ' });
  assert.strictEqual(r.status, 404); assert.strictEqual(r.code, 'bad_code');

  // ── Non-members can't see it ─────────────────────────────────────────
  as('u-stranger');
  r = await call({ action: 'view', id: gid });
  assert.strictEqual(r.status, 404);
  r = await call({ action: 'mode', id: gid, mode: 'hours' });
  assert.strictEqual(r.status, 404);

  // ── Only the owner manages ───────────────────────────────────────────
  as('u-sara');
  r = await call({ action: 'regen', id: gid });
  assert.strictEqual(r.status, 403);

  // ── Board, all 3 modes (worked example) ──────────────────────────────
  // Owner: 232 pts, 6h. Sara: 184 pts, 7h. Ali (joins): 300 pts, 1h.
  as('u-ali'); r = await call({ action: 'join', code }); assert.strictEqual(r.joined, true);
  setRec('u-owner', { weekKey: WK, week: 232, at: 10, nick: 'Hussein', streak: 6, study: { days: days(360), total: 360, run: { id: 'blk_live01', start: NOW - 5 * 60000, pausedMs: 0, pauseAt: 0 } } });
  setRec('u-sara', { weekKey: WK, week: 184, at: 20, nick: 'Sara', streak: 3, study: { days: days(420), total: 420 } });
  setRec('u-ali', { weekKey: WK, week: 300, at: 30, nick: 'Ali', streak: 2, study: { days: days(60), total: 60 } });
  as('u-sara');
  r = await call({ action: 'view', id: gid });
  assert.strictEqual(r.mode, 'both');
  // both: Hussein 232+180=412, Sara 184+210=394, Ali 300+30=330
  assert.deepStrictEqual(r.rows.map(x => [x.name, x.score]), [['Hussein', 412], ['Sara', 394], ['Ali', 330]]);
  assert.strictEqual(r.rows[0].studying, true);               // timer running
  assert.strictEqual(r.rows[1].me, true);
  assert.ok(!JSON.stringify(r).includes('u-owner'));          // no account ids leak
  const grpRaw = JSON.parse(storeFor('groups').mem.get('g/' + gid));
  const hoursRows = G.board(grpRaw, { 'u-owner': JSON.parse(lb.mem.get('p/u-owner')), 'u-sara': JSON.parse(lb.mem.get('p/u-sara')), 'u-ali': JSON.parse(lb.mem.get('p/u-ali')) }, WK, 'hours', 'u-sara', NOW);
  assert.deepStrictEqual(hoursRows.map(x => x.name), ['Sara', 'Hussein', 'Ali']);
  const pointRows = G.board(grpRaw, { 'u-owner': JSON.parse(lb.mem.get('p/u-owner')), 'u-sara': JSON.parse(lb.mem.get('p/u-sara')), 'u-ali': JSON.parse(lb.mem.get('p/u-ali')) }, WK, 'points', 'u-sara', NOW);
  assert.deepStrictEqual(pointRows.map(x => x.name), ['Ali', 'Hussein', 'Sara']);

  // ── Hidden students ──────────────────────────────────────────────────
  setRec('u-ali', { weekKey: WK, week: 300, at: 30, nick: 'Ali', hidden: true, avatar: 'abc123abc123abc123abc123', study: { days: days(60), total: 60, run: { id: 'blk_live02', start: NOW - 60000, pausedMs: 0, pauseAt: 0 } } });
  r = await call({ action: 'view', id: gid });
  const hid = r.rows.find(x => x.name === 'Hidden student');
  assert.ok(hid); assert.strictEqual(hid.avatar, ''); assert.strictEqual(hid.studying, false);

  // ── Mode change waits until next week ────────────────────────────────
  as('u-owner');
  r = await call({ action: 'mode', id: gid, mode: 'hours' });
  assert.strictEqual(r.mode, 'both'); assert.strictEqual(r.pendingMode, 'hours');
  r = await call({ action: 'view', id: gid });
  assert.strictEqual(r.mode, 'both'); assert.strictEqual(r.pendingMode, 'hours');
  r = await call({ action: 'mode', id: gid, mode: 'both' });     // changing back cancels it
  assert.strictEqual(r.pendingMode, null);

  // ── Weekly winner (last week), with a tie ────────────────────────────
  const g2 = JSON.parse(storeFor('groups').mem.get('g/' + gid));
  g2.createdWeek = LW; g2.settled = P.weekKey(NOW - 14 * 86400000); g2.modes = [{ from: LW, mode: 'points' }];
  storeFor('groups').mem.set('g/' + gid, JSON.stringify(g2));
  // Last week: owner and Sara tied on 90; Sara got there first.
  setRec('u-owner', { weekKey: WK, week: 5, at: 999, nick: 'Hussein', prevWeek: { key: LW, p: 90, at: 500 } });
  setRec('u-sara', { weekKey: LW, week: 90, at: 400, nick: 'Sara' });   // hasn't been back since: still on last week
  setRec('u-ali', { weekKey: WK, week: 0, nick: 'Ali', prevWeek: { key: LW, p: 10, at: 100 } });
  as('u-sara');
  r = await call({ action: 'view', id: gid });
  assert.ok(r.champ); assert.strictEqual(r.champ.name, 'Sara'); assert.strictEqual(r.champ.me, true);
  assert.strictEqual(r.champ.mode, 'points'); assert.strictEqual(r.champ.totals.p, 190);
  assert.strictEqual(r.rows.find(x => x.name === 'Sara').champ, true);
  // Settling twice doesn't add a second winner.
  r = await call({ action: 'view', id: gid });
  assert.strictEqual(JSON.parse(storeFor('groups').mem.get('g/' + gid)).winners.length, 1);
  // Badges.
  r = await call({ action: 'list' });
  assert.deepStrictEqual(r.badges, { champ: 1, grinder: 0 });
  assert.strictEqual(r.groups[0].iAmChamp, true);

  // A week where nobody scored has no winner; a week before the group existed has none either.
  const empty = { id: 'g000000000000000000', members: [{ u: 'a', at: 1 }], modes: [{ from: '2000-01-03', mode: 'points' }], createdWeek: WK, settled: '' };
  assert.strictEqual(G.settleLastWeek(empty, {}, NOW), null);

  // ── Limits: 30 members, 5 groups ─────────────────────────────────────
  as('u-big'); r = await call({ action: 'create', name: 'Big group', mode: 'points' });
  const bigCode = r.code, bigId = r.id;
  for (let i = 1; i < 30; i++) { as('u-m' + i); r = await call({ action: 'join', code: bigCode }); assert.strictEqual(r.joined, true, 'member ' + i); }
  as('u-m30'); r = await call({ action: 'join', code: bigCode });
  assert.strictEqual(r.code, 'group_full');
  as('u-five');
  for (let i = 0; i < 5; i++) { r = await call({ action: 'create', name: 'Group ' + i }); assert.strictEqual(r.status, 200); }
  r = await call({ action: 'create', name: 'One too many' });
  assert.strictEqual(r.code, 'too_many_groups');

  // ── Remove, regenerate code, leave, owner hand-over, delete ──────────
  as('u-owner');
  r = await call({ action: 'view', id: gid });
  const aliKey = r.rows.find(x => x.name === 'Ali').key;
  r = await call({ action: 'remove', id: gid, member: aliKey });
  assert.strictEqual(r.removed, true);
  as('u-ali'); r = await call({ action: 'view', id: gid }); assert.strictEqual(r.status, 404);
  as('u-owner');
  r = await call({ action: 'regen', id: gid });
  const newCode = r.code; assert.notStrictEqual(newCode, code);
  as('u-ali'); r = await call({ action: 'join', code }); assert.strictEqual(r.status, 404);  // old link stops working
  r = await call({ action: 'join', code: newCode }); assert.strictEqual(r.joined, true);
  // Owner leaves: the longest-standing member (Sara) takes over.
  as('u-owner'); r = await call({ action: 'leave', id: gid }); assert.strictEqual(r.left, true);
  as('u-sara'); r = await call({ action: 'view', id: gid }); assert.strictEqual(r.owner, true);
  // Last member leaving deletes the group.
  as('u-ali'); await call({ action: 'leave', id: gid });
  as('u-sara'); r = await call({ action: 'leave', id: gid }); assert.strictEqual(r.deleted, true);
  assert.ok(!storeFor('groups').mem.has('g/' + gid));
  // Owner deletes a group: gone for every member.
  as('u-big'); r = await call({ action: 'delete', id: bigId }); assert.strictEqual(r.deleted, true);
  as('u-m3'); r = await call({ action: 'list' }); assert.strictEqual(r.groups.length, 0);
  r = await call({ action: 'join', code: bigCode }); assert.strictEqual(r.status, 404);

  // Bad ids never reach storage.
  r = await call({ action: 'view', id: '../../p/u-owner' }); assert.strictEqual(r.status, 404);

  console.log('groups: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
