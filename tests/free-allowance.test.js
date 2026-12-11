// The free plan: "AI study sets — 4 to try" on the home page. A new free
// student must get exactly four generations (study sets, podcasts or graded
// papers), whatever modes a set contains, and chat must not eat into them.
// Drives the real requirePlan → consume path against an in-memory store.
const assert = require('assert');
const path = require('path');
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);

const mem = new Map();
const store = {
  async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; },
  async setJSON(k, v) { mem.set(k, JSON.stringify(v)); },
  async set(k, v) { mem.set(k, String(v)); },
};
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return store; } } };
require.cache[require.resolve(fn('lib/identity'))] = { exports: {
  isDisposable: () => false, registerUser: async () => {}, usageOwner: async (id) => id,
} };

// Configured (so the gate is closed by default), but the database counter is
// unreachable, which sends usage to the Blobs fallback this test controls.
process.env.SUPABASE_URL = 'https://example.invalid';
process.env.SUPABASE_ANON_KEY = 'anon';
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.FREE_GENERATION_LIMIT;

const auth = require(fn('lib/auth'));
const freeUser = { id: 'u-free', email: 'student@school.edu', email_confirmed_at: '2026-01-01', app_metadata: {} };

(async () => {
  // The test talks to requirePlan exactly as the endpoints do.
  const gate = (opts) => auth.requirePlanForUser(freeUser, {}, opts);

  assert.strictEqual(auth.FREE_GENERATIONS, 4, 'the home page promises 4');

  const DEFAULT_SET = ['notes', 'quiz', 'flashcards'];
  for (let i = 1; i <= 4; i++) {
    const g = await gate({ modes: DEFAULT_SET, idemKey: 'set' + i });
    assert.ok(g.ok, 'free set ' + i + ' of 4 must be allowed — got ' + JSON.stringify(g.response && JSON.parse(g.response.body)));
    // Chat between sets never uses up a study set.
    for (let c = 0; c < 6; c++) {
      const ch = await gate({ units: auth.CHAT_UNITS });
      assert.ok(ch.ok, 'chat is allowed on the free plan');
    }
  }
  const fifth = await gate({ modes: DEFAULT_SET, idemKey: 'set5' });
  assert.ok(fifth.response, 'a fifth free set is refused');
  assert.strictEqual(JSON.parse(fifth.response.body).code, 'upgrade_required');

  // What /me reports matches what the gate does: 0 left now, 4 at the start.
  const left = await auth.peekUsage(freeUser.id, false);
  assert.strictEqual(left.remaining, 0, 'the counter says 0 left: ' + JSON.stringify(left));

  // A podcast or a graded paper is one of the four too, not all of them.
  mem.clear();
  for (const opts of [{ modes: ['podcast'], idemKey: 'p1' }, { units: 2 }, { modes: ['tutor', 'practicetest', 'quiz'], idemKey: 's1' }, { units: 1 }]) {
    const g = await gate(opts);
    assert.ok(g.ok, 'counts as one generation: ' + JSON.stringify(opts));
  }
  assert.ok((await gate({ modes: ['flashcards'], idemKey: 'last' })).response, 'still four in total');

  // A failed generation gives back exactly what it took.
  mem.clear();
  const g1 = await gate({ modes: DEFAULT_SET, idemKey: 'fail1' });
  await auth.refund(freeUser.id, false, g1.units, 'fail1');
  assert.strictEqual((await auth.peekUsage(freeUser.id, false)).remaining, 4, 'refund restores the set, no more and no less');

  // Pro keeps its cost weights: a full set is several units of the monthly 1200.
  mem.clear();
  const pro = { ...freeUser, id: 'u-pro', app_metadata: { plan: 'pro', plan_status: 'active' } };
  const gp = await auth.requirePlanForUser(pro, {}, { modes: DEFAULT_SET, idemKey: 'pro1' });
  assert.ok(gp.ok && gp.units === 7, 'Pro is charged by cost: ' + gp.units);

  console.log('free allowance: all passed');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
