// One trial per card / per inbox, and throwaway emails get no free generations.
const assert = require('assert');
const path = require('path');
const fn = p => path.join(__dirname, '..', 'netlify', 'functions', p);
process.env.SUPABASE_URL = 'http://x'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
process.env.STRIPE_SECRET_KEY = 'sk_test'; process.env.STRIPE_WEBHOOK_SECRET = 'whsec';

// In-memory sl_identity + auth users behind a fake Supabase client.
const rows = new Map(); const users = {};
const fakeDb = {
  rpc: async (name, a) => { const k = a.p_kind + '|' + a.p_value; if (!rows.has(k)) rows.set(k, a.p_user); return { data: rows.get(k), error: null }; },
  from: () => { const f = {}; const q = { select: () => q, eq: (c, v) => (f[c] = v, q), maybeSingle: async () => { const id = rows.get(f.kind + '|' + f.value); return { data: id ? { user_id: id } : null, error: null }; } }; return q; },
  auth: { admin: { getUserById: async id => ({ data: { user: users[id] }, error: null }), updateUserById: async (id, u) => { users[id] = Object.assign({}, users[id], u); return { error: null }; } } },
};
require.cache[require.resolve('@supabase/supabase-js', { paths: [fn('lib')] })] = { exports: { createClient: () => fakeDb } };

// Fake Stripe: the subscription's card has a fingerprint per test.
const updates = [];
let card = 'fp_card_1';
require.cache[require.resolve('stripe', { paths: [fn('')] })] = { exports: () => ({
  webhooks: { constructEvent: raw => JSON.parse(raw) },
  paymentMethods: { retrieve: async () => ({ card: { fingerprint: card } }) },
  subscriptions: { update: async (id, p) => { updates.push([id, p]); return { id, status: 'active', metadata: {}, items: { data: [] } }; } },
}) };

const I = require(fn('lib/identity.js'));
const { handler } = require(fn('stripe-webhook.js'));
const send = sub => handler({ httpMethod: 'POST', headers: { 'stripe-signature': 'x' }, body: JSON.stringify({ type: 'customer.subscription.created', data: { object: sub } }) });
const sub = (id, uid) => ({ id, status: 'trialing', trial_start: 1765000000, customer: 'cus_' + uid, default_payment_method: 'pm_1', metadata: { user_id: uid }, items: { data: [] } });

(async () => {
  assert.strictEqual(I.normEmail('Jo.Smith+2@gmail.com'), 'josmith@gmail.com');
  assert.ok(I.isDisposable('a@mailinator.com')); assert.ok(!I.isDisposable('a@uwindsor.ca'));

  users.A = { id: 'A', email: 'jo.smith@gmail.com', app_metadata: {} };
  users.B = { id: 'B', email: 'josmith+2@gmail.com', app_metadata: {} };
  users.C = { id: 'C', email: 'other@uwindsor.ca', app_metadata: {} };

  // Same inbox shares one free allowance.
  assert.strictEqual(await I.registerUser(users.A), 'A');
  assert.strictEqual(await I.registerUser(users.B), 'A');
  assert.strictEqual(await I.usageOwner('B'), 'A');

  // First trial on a card: kept.
  await send(sub('sub_A', 'A'));
  assert.strictEqual(updates.length, 0);
  // Same card, different person: trial ended at once.
  await send(sub('sub_C', 'C'));
  assert.deepStrictEqual(updates.map(u => u[0]), ['sub_C']);
  assert.strictEqual(updates[0][1].trial_end, 'now');
  assert.strictEqual(users.C.app_metadata.plan_status, 'active');
  // Same person's repeat event: no action.
  await send(sub('sub_A', 'A'));
  assert.strictEqual(updates.length, 1);
  // New card, new person: trial kept.
  card = 'fp_card_2'; users.D = { id: 'D', email: 'd@uwindsor.ca', app_metadata: {} };
  await send(sub('sub_D', 'D'));
  assert.strictEqual(updates.length, 1);

  // A second account on a Gmail inbox that already had a trial gets no trial at checkout.
  assert.strictEqual(await I.trialUsedByEmail(users.B), true);
  assert.strictEqual(await I.trialUsedByEmail(users.A), false);
  console.log('anti-abuse tests pass');
})().catch(e => { console.error(e); process.exit(1); });
