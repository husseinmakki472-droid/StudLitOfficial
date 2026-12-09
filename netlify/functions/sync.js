// Keeps each student's study sets and flashcard progress in their account, so
// they follow them to any device instead of living in one browser.
//
// Storage is a private Netlify Blobs store, keyed by the Supabase user id the
// request's token proves. Nothing here trusts an id from the body.
//
//   u/<uid>/set/<setId>/<t>   the set as the page packed it (opaque string),
//                             t = when it last changed
//   u/<uid>/del/<setId>/<t>   a deleted set's marker
//   u/<uid>/srs               flashcard progress: { <cardKey>: { ..., last } }
//
// The timestamp lives in the key so there is no shared index to read, change
// and write back. Blobs reads are only eventually consistent here, and an
// index rewritten by two uploads a second apart lost sets (seen in testing:
// 4 sets uploaded, 2 in the index). With one key per version, a late read can
// only be out of date for a moment, never drop anything.
//
// Sets are last-write-wins by t; a delete beats any older copy. Flashcard
// progress merges card by card, newest review wins.
//
// Actions (POST { action, ... }):
//   index                     -> { sets: { id: { t } }, deleted: { id: t }, srs }
//   get    { ids: [...] }     -> { sets: { id: packed }, more: [...] }
//   put    { sets: [{ id, t, data }], deletes: [{ id, t }], srs }
//                             -> { ok, skipped, srs }

const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');
const { connectBlobs, blobStore } = require('./lib/blobs');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SET_BYTES = 4.5 * 1024 * 1024;   // one packed set, after compression
const MAX_GET_BYTES = 4.5 * 1024 * 1024;   // per response, under the 6MB limit
const MAX_SETS = 3000;

function store() { return blobStore('user-data'); }
const k = (uid, rest) => 'u/' + uid + '/' + rest;

async function readJSON(s, key, fallback) {
  try { const v = await s.get(key, { type: 'json' }); return v || fallback; }
  catch (e) { return fallback; }
}

function mergeSrs(a, b) {
  const out = Object.assign({}, a || {});
  Object.keys(b || {}).forEach((key) => {
    const x = out[key], y = b[key];
    if (!y || typeof y !== 'object') return;
    if (!x || (y.last || 0) >= (x.last || 0)) out[key] = y;
  });
  return out;
}

const handler = async (event) => {
  connectBlobs(event);
  const g = guard(event, { name: 'sync', limit: 600, maxBytes: 5.5 * 1024 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;

  // Signed in only; syncing is free and never charged.
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;
  if (!gate.user) {
    return { statusCode: 200, headers: cors, body: JSON.stringify({ disabled: true }) };
  }
  const uid = gate.user.id;
  const reply = (status, obj) => ({ statusCode: status, headers: cors, body: JSON.stringify(obj) });

  let s;
  try { s = store(); }
  catch (e) {
    console.error(JSON.stringify({ event: 'sync_store_unavailable', error: e.message }));
    return reply(503, { error: 'Sync is unavailable right now.' });
  }

  const action = body && body.action;
  const prefix = k(uid, '');

  // Every version and marker this user has, as { sets: id -> [t...], dels: id -> [t...] }.
  async function scan() {
    const out = { sets: {}, dels: {} };
    const res = await s.list({ prefix });
    for (const b of (res.blobs || [])) {
      const parts = b.key.slice(prefix.length).split('/');
      if (parts.length !== 3) continue;
      const [kind, id, t] = parts;
      const bucket = kind === 'set' ? out.sets : kind === 'del' ? out.dels : null;
      if (!bucket || !ID_RE.test(id)) continue;
      (bucket[id] = bucket[id] || []).push(Number(t) || 0);
    }
    return out;
  }
  const newest = (arr) => (arr && arr.length ? Math.max.apply(null, arr) : 0);

  try {
    if (action === 'index') {
      const sc = await scan();
      const sets = {}, deleted = {};
      Object.keys(sc.sets).forEach((id) => {
        const t = newest(sc.sets[id]);
        if (newest(sc.dels[id]) >= t) return;
        sets[id] = { t };
      });
      Object.keys(sc.dels).forEach((id) => { if (!sets[id]) deleted[id] = newest(sc.dels[id]); });
      const srs = await readJSON(s, k(uid, 'srs'), {});
      return reply(200, { sets, deleted, srs });
    }

    if (action === 'get') {
      const ids = (Array.isArray(body.ids) ? body.ids : []).filter((id) => ID_RE.test(String(id)));
      const sc = await scan();
      const out = {}, more = [];
      let bytes = 0;
      for (const id of ids) {
        const t = newest(sc.sets[id]);
        if (!t || newest(sc.dels[id]) >= t) continue;
        if (bytes >= MAX_GET_BYTES) { more.push(id); continue; }
        const v = await s.get(k(uid, 'set/' + id + '/' + t), { type: 'text' }).catch(() => null);
        if (v == null) continue;
        if (bytes && bytes + v.length > MAX_GET_BYTES) { more.push(id); continue; }
        out[id] = v; bytes += v.length;
      }
      return reply(200, { sets: out, more });
    }

    if (action === 'put') {
      const sc = await scan();
      const skipped = [];

      for (const item of (Array.isArray(body.sets) ? body.sets : [])) {
        const id = String(item && item.id || '');
        const t = Math.floor(Number(item && item.t) || 0);
        const data = item && typeof item.data === 'string' ? item.data : '';
        if (!ID_RE.test(id) || !data || !t) continue;
        if (data.length > MAX_SET_BYTES) { skipped.push({ id, reason: 'too_large' }); continue; }
        if (!sc.sets[id] && Object.keys(sc.sets).length >= MAX_SETS) { skipped.push({ id, reason: 'limit' }); continue; }
        if (newest(sc.sets[id]) > t) { skipped.push({ id, reason: 'stale' }); continue; }
        if (newest(sc.dels[id]) >= t) { skipped.push({ id, reason: 'deleted' }); continue; }
        await s.set(k(uid, 'set/' + id + '/' + t), data);
        for (const old of (sc.sets[id] || [])) {
          if (old !== t) await s.delete(k(uid, 'set/' + id + '/' + old)).catch(() => {});
        }
        sc.sets[id] = [t];
      }

      for (const d of (Array.isArray(body.deletes) ? body.deletes : [])) {
        const id = String(d && d.id || '');
        const t = Math.floor(Number(d && d.t) || Date.now());
        if (!ID_RE.test(id)) continue;
        if (newest(sc.sets[id]) > t) continue;   // edited elsewhere after the delete
        await s.set(k(uid, 'del/' + id + '/' + t), '1');
        for (const old of (sc.sets[id] || [])) await s.delete(k(uid, 'set/' + id + '/' + old)).catch(() => {});
        delete sc.sets[id];
      }

      let srs;
      if (body.srs && typeof body.srs === 'object') {
        srs = mergeSrs(await readJSON(s, k(uid, 'srs'), {}), body.srs);
        await s.setJSON(k(uid, 'srs'), srs);
      }

      return reply(200, { ok: true, skipped, srs });
    }

    return reply(400, { error: 'Unknown action.' });
  } catch (e) {
    console.error(JSON.stringify({ event: 'sync_failed', action, error: e.message }));
    return reply(500, { error: 'Sync failed.' });
  }
};

module.exports = { handler, mergeSrs };
