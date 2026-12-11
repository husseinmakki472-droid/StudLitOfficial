// The owner's accounts (confirmed emails in ADMIN_EMAILS) get Pro free.
const assert = require('assert');
process.env.ADMIN_EMAILS = 'StudLitOfficial@gmail.com, other@x.com';
const { entitlement, isOwner } = require('../netlify/functions/lib/auth');
const owner = { email: 'studlitofficial@gmail.com', email_confirmed_at: '2026-01-01', app_metadata: {} };
const e = entitlement(owner);
assert.strictEqual(e.isPro, true); assert.strictEqual(e.plan, 'pro'); assert.strictEqual(e.status, 'owner'); assert.strictEqual(e.customerId, null);
// Unconfirmed email on the list does not count (anyone could sign up with it).
assert.strictEqual(isOwner({ email: 'studlitofficial@gmail.com', app_metadata: {} }), false);
// A normal free user is unchanged, and so is a paying one.
assert.strictEqual(entitlement({ email: 'a@b.com', email_confirmed_at: '1', app_metadata: {} }).isPro, false);
assert.strictEqual(entitlement({ email: 'a@b.com', email_confirmed_at: '1', app_metadata: { plan: 'pro', plan_status: 'active' } }).isPro, true);
// An owner with an old expired subscription date stays Pro.
assert.strictEqual(entitlement({ ...owner, app_metadata: { plan: 'pro', plan_status: 'canceled', current_period_end: '2020-01-01' } }).isPro, true);
console.log('owner: all passed');
