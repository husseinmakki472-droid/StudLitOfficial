// Identity and entitlement for the paid endpoints.
//
// guard.js answers "is this request abusive?" using the origin and the caller's
// IP. That was the right check while the app had no accounts, but an IP is not
// a customer: it is shared by a school's whole network and it changes when a
// phone moves between wifi and cellular. This module answers the question that
// actually decides whether to spend money — "who is this, and have they paid?"
//
// The plan lives in Supabase `app_metadata`, which only the service role can
// write. `user_metadata` would have been the wrong home: the browser can edit
// that, so a user could grant themselves Pro from the console.

const { createClient } = require('@supabase/supabase-js');
const identity = require('./identity');
const { blobStore } = require('./blobs');

// ── Configuration ──────────────────────────────────────────────────────────
// Every limit is an env var so these can be tightened the day abuse appears,
// without a deploy.
// Four, because the most expensive single mode is weighted four. At three, a
// new account that picked Tutor — the mode most likely to sell the product —
// hit the paywall having been shown nothing at all. The free tier exists to
// demonstrate the thing; a demo that never runs converts nobody.
//
// The exposure this accepts: one free account can cost about $1.10 in the
// worst case (a tutor lesson over a long chapter). Lower it to 2 if sign-up
// abuse ever outpaces conversion.
const FREE_GENERATIONS = num(process.env.FREE_GENERATION_LIMIT, 4);
const PRO_MONTHLY_UNITS = num(process.env.PRO_MONTHLY_LIMIT, 1200);
// Three days. Short enough to keep urgency, long enough to span a weekend,
// which is when most studying actually happens. Raise it with the TRIAL_DAYS
// env var — no deploy needed — if signups start trialling and lapsing without
// ever generating a second time.
const TRIAL_DAYS = num(process.env.TRIAL_DAYS, 3);

function num(v, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

function round2(n) { return Math.round(n * 100) / 100; }

function configured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

let _admin = null;
function admin() {
  if (!_admin) {
    _admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }
  return _admin;
}

// ── Token verification ─────────────────────────────────────────────────────
// Verified over the network rather than by checking the JWT signature locally.
// Slower by roughly 150ms, but it reads the *current* app_metadata, so a user
// who subscribes thirty seconds ago is Pro on their next request instead of
// waiting out the lifetime of a cached token. On a request that then spends
// 20+ seconds in a model API, that trade is free.
//
// Short cache so the 3-second status poll doesn't turn into a Supabase flood.
const tokenCache = new Map();
const TOKEN_TTL_MS = 60 * 1000;

function cacheSweep(now) {
  if (tokenCache.size < 500) return;
  for (const [k, v] of tokenCache) if (now > v.expires) tokenCache.delete(k);
}

function bearer(event) {
  const h = event.headers || {};
  const raw = h.authorization || h.Authorization || '';
  const token = raw.replace(/^Bearer\s+/i, '').trim();
  return token || null;
}

/**
 * Resolves the caller. Returns null when there is no usable token — callers
 * decide whether that is fatal.
 */
async function getUser(event) {
  const token = bearer(event);
  if (!token || !configured()) return null;

  const now = Date.now();
  cacheSweep(now);
  const hit = tokenCache.get(token);
  if (hit && now < hit.expires) return hit.user;

  try {
    const { data, error } = await admin().auth.getUser(token);
    if (error || !data || !data.user) return null;
    tokenCache.set(token, { user: data.user, expires: now + TOKEN_TTL_MS });
    return data.user;
  } catch (e) {
    // Supabase unreachable. Returning null means "not signed in", which the
    // callers below turn into a 401 rather than free access.
    console.error('auth_lookup_failed', e.message);
    return null;
  }
}

// ── Entitlement ────────────────────────────────────────────────────────────
// `past_due` keeps access on purpose. Stripe retries a declined card over
// about two weeks before giving up and moving the subscription to `canceled`,
// and the overwhelming majority of those declines are expired cards rather
// than people trying to dodge payment. Cutting a paying customer off on the
// first failed retry costs more in refunds and support than two weeks of
// usage does.
const ENTITLED_STATUSES = ['trialing', 'active', 'past_due'];

// The owner's own accounts: any confirmed email listed in ADMIN_EMAILS
// (comma-separated, set in Netlify). They get Pro without paying, with the
// normal Pro monthly limit, so the owner can always use the site for free.
function isOwner(user) {
  const list = String(process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  const email = String((user && user.email) || '').toLowerCase();
  return !!email && list.includes(email) && !!(user.email_confirmed_at || user.confirmed_at);
}

function entitlement(user) {
  const meta = (user && user.app_metadata) || {};
  const owner = isOwner(user);
  const plan = owner || meta.plan === 'pro' ? 'pro' : 'free';
  const status = owner ? 'owner' : (meta.plan_status || null);

  let isPro = owner || (plan === 'pro' && ENTITLED_STATUSES.indexOf(status) !== -1);

  // A period end in the past means the webhook that should have downgraded
  // this account never arrived. Trust the clock over the flag.
  const endsAt = meta.current_period_end ? Date.parse(meta.current_period_end) : NaN;
  if (isPro && !owner && Number.isFinite(endsAt)) {
    const grace = 24 * 60 * 60 * 1000;
    if (Date.now() > endsAt + grace) isPro = false;
  }

  return {
    plan,
    status,
    isPro,
    interval: meta.plan_interval || null,
    currentPeriodEnd: meta.current_period_end || null,
    cancelAtPeriodEnd: Boolean(meta.cancel_at_period_end),
    trialStart: meta.trial_start || null,
    customerId: meta.stripe_customer_id || null,
    subscriptionId: meta.stripe_subscription_id || null,
  };
}

// ── Usage ──────────────────────────────────────────────────────────────────
// Netlify Blobs rather than the in-memory buckets in guard.js: a free quota
// that resets whenever a function cold-starts is not a quota.
//
// Cost is weighted because the modes are nowhere near equal — a tutor lesson
// measured at $1.10 against $0.03 for flashcards on the same chapter. Counting
// both as "one generation" would let the free tier run up 35x what it looks
// like it costs.
function usageStore() {
  return blobStore('usage');
}

function monthKey(d) {
  const t = d || new Date();
  return t.getUTCFullYear() + '-' + String(t.getUTCMonth() + 1).padStart(2, '0');
}

async function readUsage(userId) {
  try {
    const store = usageStore();
    const rec = await store.get('u/' + userId, { type: 'json' });
    return rec || { lifetime: 0, month: monthKey(), monthUnits: 0 };
  } catch (e) {
    return null;              // null means "could not read", not "zero used"
  }
}

async function writeUsage(userId, rec) {
  try {
    await usageStore().setJSON('u/' + userId, rec);
    return true;
  } catch (e) {
    console.error('usage_write_failed', e.message);
    return false;
  }
}

/**
 * Records `units` of spend and reports whether the caller was already over
 * their allowance. Counted before the model call rather than after, so a
 * request that dies mid-generation still costs the user their quota — the
 * money was spent either way.
 */
// A generation is attempted on the background function first and retried on
// the synchronous one when the background job never reports in. Both paths
// charge, so without a shared key the same piece of work bills twice — which
// on a three-unit free allowance is the difference between two generations
// and one.
async function alreadyCharged(key) {
  try { return Boolean(await usageStore().get('idem/' + key)); }
  catch (e) { return false; }
}

async function markCharged(key, units) {
  try { await usageStore().setJSON('idem/' + key, { units, at: new Date().toISOString() }); }
  catch (e) { /* a missed marker risks one double charge, not a broken request */ }
}

async function consumeBlob(userId, isPro, units, idemKey) {
  // Fractional on purpose. A chat reply costs a small fraction of a full
  // generation, and rounding it up to one would spend a free user's whole
  // allowance on three follow-up questions about a deck they just made.
  const u = typeof units === 'number' && units > 0 ? units : 1;

  if (idemKey && await alreadyCharged(userId + ':' + idemKey)) {
    return { allowed: true, remaining: null, repeat: true };
  }

  const rec = await readUsage(userId);

  if (!rec) {
    // Blobs unavailable. Paying customers keep working; free accounts do not,
    // because an unreadable counter would otherwise mean an unlimited one.
    // This splits the risk the right way: an outage degrades the free tier,
    // never the tier that is paying for the outage.
    return { allowed: isPro, reason: isPro ? null : 'storage', remaining: null, degraded: true };
  }

  const nowMonth = monthKey();
  if (rec.month !== nowMonth) { rec.month = nowMonth; rec.monthUnits = 0; }

  if (isPro) {
    if (rec.monthUnits + u > PRO_MONTHLY_UNITS) {
      return { allowed: false, reason: 'pro_cap', remaining: 0, limit: PRO_MONTHLY_UNITS };
    }
  } else if (rec.lifetime + u > FREE_GENERATIONS) {
    return {
      allowed: false, reason: 'free_cap',
      remaining: Math.max(0, FREE_GENERATIONS - rec.lifetime), limit: FREE_GENERATIONS,
    };
  }

  // Rounded to keep float drift out of a number that is compared against a
  // limit thousands of times.
  rec.lifetime = round2((rec.lifetime || 0) + u);
  rec.monthUnits = round2((rec.monthUnits || 0) + u);
  rec.updatedAt = new Date().toISOString();
  await writeUsage(userId, rec);
  if (idemKey) await markCharged(userId + ':' + idemKey, u);

  return {
    allowed: true,
    remaining: round2(isPro ? PRO_MONTHLY_UNITS - rec.monthUnits : FREE_GENERATIONS - rec.lifetime),
    limit: isPro ? PRO_MONTHLY_UNITS : FREE_GENERATIONS,
  };
}

// Gives back what consume() took, for a run that produced nothing at all
// (the AI service was down, or the file couldn't be read). Charging a student
// for an empty screen is the fastest way to lose them. Never goes below zero,
// and only once per request.
async function refundBlob(userId, isPro, units, idemKey) {
  const u = typeof units === 'number' && units > 0 ? units : 1;
  if (idemKey && await alreadyCharged(userId + ':refund:' + idemKey)) return false;
  const rec = await readUsage(userId);
  if (!rec) return false;
  rec.lifetime = Math.max(0, round2((rec.lifetime || 0) - u));
  if (rec.month === monthKey()) rec.monthUnits = Math.max(0, round2((rec.monthUnits || 0) - u));
  rec.updatedAt = new Date().toISOString();
  const ok = await writeUsage(userId, rec);
  if (ok && idemKey) await markCharged(userId + ':refund:' + idemKey, -u);
  return ok;
}

// Podcasts have their own monthly limit on top of the unit allowance: about
// $0.15 each in AI voices, so 20 a month caps the cost at ~$3 per student.
// Resets with the calendar month (UTC), like the Pro allowance.
const PODCASTS_PER_MONTH = 20;
async function podcastUsageBlob(userId) {
  try {
    const rec = await usageStore().get('pod/' + userId, { type: 'json' });
    const used = rec && rec.month === monthKey() ? rec.count || 0 : 0;
    return { used, limit: PODCASTS_PER_MONTH, remaining: Math.max(0, PODCASTS_PER_MONTH - used) };
  } catch (e) { return { used: 0, limit: PODCASTS_PER_MONTH, remaining: PODCASTS_PER_MONTH }; }
}
async function recordPodcastBlob(userId) {
  try {
    const now = await podcastUsageBlob(userId);
    await usageStore().setJSON('pod/' + userId, { month: monthKey(), count: now.used + 1 });
  } catch (e) { /* best effort */ }
}

async function peekUsageBlob(userId, isPro) {
  const rec = await readUsage(userId);
  if (!rec) return { used: 0, limit: isPro ? PRO_MONTHLY_UNITS : FREE_GENERATIONS, remaining: null };
  const used = isPro ? (rec.month === monthKey() ? rec.monthUnits || 0 : 0) : rec.lifetime || 0;
  const limit = isPro ? PRO_MONTHLY_UNITS : FREE_GENERATIONS;
  return { used, limit, remaining: Math.max(0, limit - used) };
}

// ── Counters in Supabase ───────────────────────────────────────────────────
// Usage now lives in Postgres (tools/counters.sql): each charge is one
// atomic, row-locked update, so quick double-clicks can't slip past a limit
// the way two stale Blobs reads could. The Blobs versions above stay as the
// fallback for when the database can't be reached (or the SQL hasn't been
// run yet), so an outage degrades accuracy, never availability.
let _dbDownUntil = 0;
function dbOk() { return configured() && Date.now() > _dbDownUntil; }
function dbFailed(where, e) {
  _dbDownUntil = Date.now() + 60 * 1000;
  console.error(JSON.stringify({ event: 'usage_db_fallback', where, error: String(e && (e.message || e.code) || e).slice(0, 200) }));
}
async function dbRpc(fn, args) {
  const { data, error } = await admin().rpc(fn, args);
  if (error) throw error;
  return data;
}
async function dbRow(userId) {
  const { data, error } = await admin().from('sl_usage').select('*').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return data;
}
// First time a user is seen in the database: carry their old count over.
async function dbSeed(userId) {
  const rec = (await readUsage(userId)) || { lifetime: 0, month: monthKey(), monthUnits: 0 };
  const pod = await podcastUsageBlob(userId);
  await dbRpc('sl_seed_usage', {
    p_user: userId, p_lifetime: rec.lifetime || 0, p_month: rec.month || monthKey(), p_month_units: rec.monthUnits || 0,
    p_pod_month: pod.used ? monthKey() : '', p_pod_count: pod.used || 0,
  });
}

async function consume(userId, isPro, units, idemKey) {
  const u = typeof units === 'number' && units > 0 ? units : 1;
  if (!isPro) userId = await identity.usageOwner(userId);
  if (dbOk()) {
    try {
      const args = { p_user: userId, p_units: u, p_is_pro: !!isPro, p_free_limit: FREE_GENERATIONS,
        p_pro_limit: PRO_MONTHLY_UNITS, p_month: monthKey(), p_key: idemKey ? userId + ':' + idemKey : null };
      let r = await dbRpc('sl_consume', args);
      if (r && r.needs_seed) { await dbSeed(userId); r = await dbRpc('sl_consume', args); }
      if (!r || r.needs_seed) throw new Error('seed did not take');
      if (r.repeat) return { allowed: true, remaining: null, repeat: true };
      return { allowed: !!r.allowed, reason: r.reason || null, remaining: r.remaining == null ? null : Number(r.remaining), limit: Number(r.limit) };
    } catch (e) { dbFailed('consume', e); }
  }
  return consumeBlob(userId, isPro, units, idemKey);
}

async function refund(userId, isPro, units, idemKey) {
  const u = typeof units === 'number' && units > 0 ? units : 1;
  if (!isPro) userId = await identity.usageOwner(userId);
  if (dbOk()) {
    try {
      return !!(await dbRpc('sl_refund', { p_user: userId, p_units: u, p_month: monthKey(), p_key: idemKey ? userId + ':' + idemKey : null }));
    } catch (e) { dbFailed('refund', e); }
  }
  return refundBlob(userId, isPro, units, idemKey);
}

async function podcastUsage(userId) {
  if (dbOk()) {
    try {
      const row = await dbRow(userId);
      if (row) {
        const used = row.pod_month === monthKey() ? row.pod_count || 0 : 0;
        return { used, limit: PODCASTS_PER_MONTH, remaining: Math.max(0, PODCASTS_PER_MONTH - used) };
      }
    } catch (e) { dbFailed('podcastUsage', e); }
  }
  return podcastUsageBlob(userId);
}

async function recordPodcast(userId) {
  if (dbOk()) {
    try {
      if (!(await dbRow(userId))) await dbSeed(userId);
      await dbRpc('sl_record_podcast', { p_user: userId, p_month: monthKey() });
      return;
    } catch (e) { dbFailed('recordPodcast', e); }
  }
  return recordPodcastBlob(userId);
}

async function peekUsage(userId, isPro) {
  if (!isPro) userId = await identity.usageOwner(userId);
  if (dbOk()) {
    try {
      const row = await dbRow(userId);
      if (row) {
        const used = Number(isPro ? (row.month === monthKey() ? row.month_units || 0 : 0) : row.lifetime || 0);
        const limit = isPro ? PRO_MONTHLY_UNITS : FREE_GENERATIONS;
        return { used, limit, remaining: Math.max(0, round2(limit - used)) };
      }
    } catch (e) { dbFailed('peekUsage', e); }
  }
  return peekUsageBlob(userId, isPro);
}

// ── The gate ───────────────────────────────────────────────────────────────
// Mode weights, from the per-chapter costs measured on a 114k-character
// upload. Anything absent counts as one unit.
const MODE_UNITS = {
  // quiz sits with tutor and podcast at 4: its batch count scales with the
  // upload, up to twenty-four calls on a textbook-sized file, which is the
  // most expensive thing any single mode does.
  tutor: 4, podcast: 4, quiz: 4, practicetest: 3, notes: 2,
  solve: 1, flashcards: 1, summary: 1, keyconcepts: 1, fitb: 1, studyplan: 1,
};

// A single chat turn, as a fraction of one generation.
const CHAT_UNITS = 0.2;

// The free plan counts generations, not cost. The home page promises
// "AI study sets — 4 to try", and charging free students the Pro cost weights
// made the default set (notes 2 + quiz 4 + flashcards 1) cost 7 of their 4, so
// a brand-new student's first set was refused. On the free plan every study
// set, podcast or graded paper is one of the four, whatever modes it has.
// Chat turns cost nothing there: a fractional balance such as 3.2 shows as
// "1 left" and then refuses the next set. guard() still rate-limits chat.
// Pro keeps the weights, against its monthly allowance.
function chargeFor(o, isPro) {
  const weighted = o.units || unitsFor(o.modes);
  if (isPro) return weighted;
  return weighted < 1 ? 0 : 1;
}

function unitsFor(modes) {
  if (!Array.isArray(modes) || !modes.length) return 1;
  return modes.reduce((sum, m) => sum + (MODE_UNITS[m] || 1), 0);
}

function payload(headers, status, obj) {
  return { statusCode: status, headers, body: JSON.stringify(obj) };
}

/**
 * The money gate. Run it after guard() and before any model call.
 *
 * `opts.units` fixes the cost, or `opts.modes` derives it from what was asked
 * for. `opts.charge: false` checks entitlement without spending quota, for
 * cheap endpoints that still should not be open to the world.
 *
 * Returns { response } to reject, or { ok, user, ent, usage } to proceed.
 */
async function requirePlan(event, headers, opts) {
  const o = opts || {};

  // Unconfigured means local development or a half-finished setup. Staying
  // open here keeps `netlify dev` usable; the moment SUPABASE_URL exists in
  // the environment, every endpoint below is closed by default.
  if (!configured()) return { ok: true, user: null, ent: null, usage: null, unconfigured: true };

  const user = await getUser(event);
  if (!user) {
    return {
      response: payload(headers, 401, {
        error: 'Please sign in to continue.',
        code: 'signin_required',
      }),
    };
  }
  return requirePlanForUser(user, headers, o);
}

// The part of the gate that runs once the signed-in user is known. Split out
// so the allowance rules can be tested without a live Supabase session.
async function requirePlanForUser(user, headers, opts) {
  const o = opts || {};
  const ent = entitlement(user);

  if (o.charge === false) {
    return { ok: true, user, ent, usage: null };
  }

  const units = chargeFor(o, ent.isPro);
  if (!ent.isPro) {
    // Free generations are per person: throwaway inboxes get none, and
    // accounts that share one Gmail inbox (dots, +tags) share one allowance.
    if (identity.isDisposable(user.email)) {
      return {
        response: payload(headers, 403, {
          error: 'Please sign up with your real email (school or personal) to use your free generations.',
          code: 'email_not_allowed',
        }),
      };
    }
    await identity.registerUser(user);
    // Chat on the free plan is not one of the four (see chargeFor).
    if (units === 0) return { ok: true, user, ent, usage: null, units: 0 };
  }
  // A free study request on a file: one use per file, whatever is made from it.
  let idemKey = o.idemKey;
  let freeFile = null;
  if (!ent.isPro && o.fileHash) {
    const owner = await identity.usageOwner(user.id);
    const verdict = await freeFileCheck(owner, o.fileHash, o.modes, o.idemKey);
    if (verdict && !verdict.ok) {
      return {
        response: payload(headers, 402, {
          error: verdict.why === 'regenerate'
            ? 'Regenerating is part of Pro. Start your free trial to make a new version.'
            : verdict.why === 'regen_daily'
              ? 'You have made today\'s ' + verdict.limit + ' free new sets of multiple choice questions. Start your free trial for more, or come back tomorrow.'
              : 'That method already had its free retry on this file. Start your free trial to keep going.',
          code: 'upgrade_required', reason: verdict.why, mode: verdict.mode,
        }),
      };
    }
    if (verdict) { idemKey = 'file:' + o.fileHash; freeFile = { owner, hash: o.fileHash, regen: !!verdict.regen }; }
  }
  const usage = await consume(user.id, ent.isPro, units, idemKey);

  if (!usage.allowed) {
    if (usage.reason === 'pro_cap') {
      return {
        response: payload(headers, 429, {
          error: 'You have reached this month\'s fair-use limit. Email studlitofficial@gmail.com and we will lift it.',
          code: 'pro_cap', limit: usage.limit,
        }),
      };
    }
    if (usage.reason === 'storage') {
      return {
        response: payload(headers, 503, {
          error: 'We cannot check your usage right now. Please try again in a minute.',
          code: 'usage_unavailable',
        }),
      };
    }
    return {
      response: payload(headers, 402, {
        error: 'You have used all ' + usage.limit + ' of your free uploads. Start your free trial to keep going.',
        code: 'upgrade_required',
        limit: usage.limit, remaining: 0,
      }),
    };
  }

  return { ok: true, user, ent, usage, units, freeFile, chargeKey: idemKey };
}

// ── Free plan: four files, not four requests ───────────────────────────────
// A free student gets four uploads. Everything they then do with the same
// file is part of that one use: the methods they pick, a method they add
// later, and one retry of a method that failed (the failure was ours).
// Regenerating a method that already worked is Pro, because every regenerate
// is a fresh model call with nothing new for the student to show for it.
// The one exception is multiple choice: a free student may make a new set of
// questions from the same file, a few times a day (FREE_MC_REGENS_PER_DAY,
// counted per person in Blobs, given back when the run makes nothing).
//
// The file is recognised on the server from what is actually sent (names,
// text and images), never from an id the page supplies, so a student cannot
// pass a new file off as an old one.
const crypto = require('crypto');
const FREE_TRIES_PER_MODE = 2;           // the first make and one retry
const FREE_MC_REGENS_PER_DAY = num(process.env.FREE_MC_REGENS_PER_DAY, 5);
const GRADES_PER_DAY_FREE = num(process.env.FREE_GRADES_PER_DAY, 5);
const GRADES_PER_DAY_PRO = num(process.env.PRO_GRADES_PER_DAY, 30);

function fileFingerprint(body) {
  const b = body || {};
  const files = Array.isArray(b.files) ? b.files : [];
  const urls = Array.isArray(b.urls) ? b.urls : [];
  const h = crypto.createHash('sha256');
  let any = false;
  for (const f of files) {
    if (!f) continue;
    const text = f.textContent ? String(f.textContent) : '';
    const img = f.imageData ? String(f.imageData) : '';
    if (!text.trim() && !img) continue;
    any = true;
    h.update('f\0' + String(f.name || '') + '\0' + text + '\0' + img + '\0');
  }
  for (const u of urls) { if (u) { any = true; h.update('u\0' + String(u.url || u) + '\0'); } }
  if (!any) {
    // A typed topic with no upload: the topic is the "file".
    const t = String(b.topic || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!t) return null;
    h.update('t\0' + t);
  }
  return h.digest('hex').slice(0, 32);
}

function fileRecKey(owner, hash) { return 'ff/' + owner + '/' + hash; }

/**
 * Decides whether a free student's request on this file may run, and records
 * the attempt. Returns { ok:true } or { ok:false, mode, why:'regenerate'|'retry_used' },
 * or null when the record can't be read (the caller then charges the old way).
 */
async function freeFileCheck(owner, hash, modes, requestId) {
  let rec;
  try { rec = (await usageStore().get(fileRecKey(owner, hash), { type: 'json' })) || { modes: {}, reqs: [] }; }
  catch (e) { return null; }
  rec.modes = rec.modes || {};
  rec.reqs = Array.isArray(rec.reqs) ? rec.reqs : [];
  // The sync fallback reuses the background attempt's id: same attempt.
  if (requestId && rec.reqs.indexOf(requestId) !== -1) return { ok: true, repeat: true };
  const list = (Array.isArray(modes) ? modes : []).filter((m) => typeof m === 'string');
  // A new set of multiple choice questions on a file that already has one:
  // free, within the daily allowance. It doesn't touch the file's retries.
  if (list.length === 1 && list[0] === 'quiz' && rec.modes.quiz && rec.modes.quiz.done) {
    const slot = await mcRegenSlot(owner);
    if (!slot.allowed) {
      if (slot.reason === 'storage') return null;
      return { ok: false, mode: 'quiz', why: 'regen_daily', limit: slot.limit };
    }
    if (requestId) rec.reqs = rec.reqs.concat(requestId).slice(-30);
    rec.updatedAt = new Date().toISOString();
    try { await usageStore().setJSON(fileRecKey(owner, hash), rec); } catch (e) { /* the slot is already taken; the run can go ahead */ }
    return { ok: true, regen: true };
  }
  for (const m of list) {
    const r = rec.modes[m] || {};
    if (r.done) return { ok: false, mode: m, why: 'regenerate' };
    if ((r.tries || 0) >= FREE_TRIES_PER_MODE) return { ok: false, mode: m, why: 'retry_used' };
  }
  for (const m of list) {
    const r = rec.modes[m] || {};
    rec.modes[m] = { done: false, tries: (r.tries || 0) + 1 };
  }
  if (requestId) rec.reqs = rec.reqs.concat(requestId).slice(-30);
  rec.updatedAt = new Date().toISOString();
  try { await usageStore().setJSON(fileRecKey(owner, hash), rec); } catch (e) { return null; }
  return { ok: true };
}

// After a run: methods that came back are "done" (so making them again is a
// regenerate); the rest stay open for their one retry.
async function freeFileResult(owner, hash, produced, regen) {
  if (!owner || !hash) return;
  // A new multiple choice set that didn't come back gives its daily slot back.
  if (regen && (produced || []).indexOf('quiz') === -1) await mcRegenRelease(owner);
  try {
    const rec = (await usageStore().get(fileRecKey(owner, hash), { type: 'json' })) || { modes: {}, reqs: [] };
    rec.modes = rec.modes || {};
    for (const m of produced || []) {
      const r = rec.modes[m] || { tries: 1 };
      rec.modes[m] = { done: true, tries: r.tries || 1 };
    }
    rec.updatedAt = new Date().toISOString();
    await usageStore().setJSON(fileRecKey(owner, hash), rec);
  } catch (e) { console.error('free_file_result_failed', e && e.message); }
}

// Free multiple choice regenerates: a daily count per person, like the grader's.
async function mcRegenSlot(owner) {
  const key = 'mcregen/' + owner;
  let rec;
  try { rec = await usageStore().get(key, { type: 'json' }); }
  catch (e) { return { allowed: false, reason: 'storage', limit: FREE_MC_REGENS_PER_DAY }; }
  const today = dayKey();
  const used = rec && rec.day === today ? rec.count || 0 : 0;
  if (used >= FREE_MC_REGENS_PER_DAY) return { allowed: false, reason: 'daily', limit: FREE_MC_REGENS_PER_DAY, used };
  try { await usageStore().setJSON(key, { day: today, count: used + 1 }); } catch (e) { /* best effort */ }
  return { allowed: true, limit: FREE_MC_REGENS_PER_DAY, remaining: FREE_MC_REGENS_PER_DAY - used - 1 };
}

async function mcRegenRelease(owner) {
  if (!owner) return;
  try {
    const key = 'mcregen/' + owner;
    const rec = await usageStore().get(key, { type: 'json' });
    if (rec && rec.day === dayKey() && rec.count > 0) await usageStore().setJSON(key, { day: rec.day, count: rec.count - 1 });
  } catch (e) { /* best effort */ }
}

function dayKey(d) { return (d || new Date()).toISOString().slice(0, 10); }

/**
 * The Paper Grader costs no study uses. It is limited per day instead —
 * five a day on the free plan — so one account can't run up the bill.
 * Counted per person (accounts sharing an inbox share it), in Blobs so a
 * cold start doesn't reset it. A failed grade gives the slot back.
 */
async function gradeSlot(user, isPro) {
  const owner = isPro ? user.id : await identity.usageOwner(user.id);
  const limit = isPro ? GRADES_PER_DAY_PRO : GRADES_PER_DAY_FREE;
  const key = 'grade/' + owner;
  let rec;
  try { rec = await usageStore().get(key, { type: 'json' }); }
  catch (e) { return isPro ? { allowed: true, owner, limit } : { allowed: false, reason: 'storage', limit }; }
  const today = dayKey();
  const used = rec && rec.day === today ? rec.count || 0 : 0;
  if (used >= limit) return { allowed: false, reason: 'daily', limit, used };
  try { await usageStore().setJSON(key, { day: today, count: used + 1 }); } catch (e) { /* best effort */ }
  return { allowed: true, owner, limit, remaining: limit - used - 1 };
}

async function gradeRelease(owner) {
  if (!owner) return;
  try {
    const key = 'grade/' + owner;
    const rec = await usageStore().get(key, { type: 'json' });
    if (rec && rec.day === dayKey() && rec.count > 0) await usageStore().setJSON(key, { day: rec.day, count: rec.count - 1 });
  } catch (e) { /* best effort */ }
}

module.exports = { isOwner, requirePlanForUser, chargeFor,
  getUser, entitlement, requirePlan, consume, refund, peekUsage, podcastUsage, recordPodcast, PODCASTS_PER_MONTH, unitsFor,
  configured, admin, monthKey,
  FREE_GENERATIONS, PRO_MONTHLY_UNITS, TRIAL_DAYS, MODE_UNITS, CHAT_UNITS,
  fileFingerprint, freeFileCheck, freeFileResult, gradeSlot, gradeRelease, FREE_TRIES_PER_MODE,
  mcRegenRelease, FREE_MC_REGENS_PER_DAY,
  GRADES_PER_DAY_FREE, GRADES_PER_DAY_PRO,
};
