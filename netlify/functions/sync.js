// Keeps each student's study sets and flashcard progress in their account, so
// they follow them to any device instead of living in one browser.
//
// Storage is a private Netlify Blobs store, keyed by the Supabase user id the
// request's token proves. Nothing here trusts an id from the body.
//
//   u/<uid>/set/<setId>   the set as the page packed it (opaque string)
//   u/<uid>/index         { sets: { <setId>: { t } }, deleted: { <setId>: t } }
//   u/<uid>/srs           flashcard progress: { <cardKey>: { ..., last } }
//
// Why every request carries the device's own list: reads from Blobs here are
// only eventually consistent (and listing keys isn't available to these
// functions), so two uploads a second apart can each read an index missing
// the other's set and the later write drops it. Each device therefore sends
// what it has uploaded (`have`) and deleted (`gone`) with every request, and
// the server merges that in. A dropped entry comes back on that device's next
// sync instead of being lost.
//
// Sets are last-write-wins by the time the page stamps on a change; a delete
// beats any older copy. Flashcard progress merges card by card.
//
// Actions (POST { action, have?, gone?, ... }):
//   index                     -> { sets, deleted, srs }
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

// Folds a device's own record of what it uploaded and deleted into the index.
// Returns true if anything changed.
function mergeDevice(idx, have, gone) {
  let changed = false;
  for (const h of (Array.isArray(gone) ? gone : [])) {
    const id = String(h && h.id || ''), t = Number(h && h.t) || 0;
    if (!ID_RE.test(id) || !t) continue;
    if ((idx.deleted[id] || 0) < t && !((idx.sets[id] && idx.sets[id].t) > t)) {
      idx.deleted[id] = t; delete idx.sets[id]; changed = true;
    }
  }
  for (const h of (Array.isArray(have) ? have : [])) {
    const id = String(h && h.id || ''), t = Number(h && h.t) || 0;
    if (!ID_RE.test(id) || !t) continue;
    if ((idx.deleted[id] || 0) >= t) continue;
    if (!idx.sets[id] || idx.sets[id].t < t) {
      if (!idx.sets[id] && Object.keys(idx.sets).length >= MAX_SETS) continue;
      idx.sets[id] = { t }; changed = true;
    }
  }
  return changed;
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
  try {
    const idx = await readJSON(s, k(uid, 'index'), { sets: {}, deleted: {} });
    idx.sets = idx.sets || {}; idx.deleted = idx.deleted || {};
    let dirty = mergeDevice(idx, body.have, body.gone);

    if (action === 'index') {
      if (dirty) await s.setJSON(k(uid, 'index'), idx);
      const srs = await readJSON(s, k(uid, 'srs'), {});
      return reply(200, { sets: idx.sets, deleted: idx.deleted, srs });
    }

    if (action === 'get') {
      if (dirty) await s.setJSON(k(uid, 'index'), idx);
      const ids = (Array.isArray(body.ids) ? body.ids : []).filter((id) => ID_RE.test(String(id)));
      const out = {}, more = [];
      let bytes = 0;
      for (const id of ids) {
        if (bytes >= MAX_GET_BYTES) { more.push(id); continue; }
        const v = await s.get(k(uid, 'set/' + id), { type: 'text' }).catch(() => null);
        if (v == null) continue;
        if (bytes && bytes + v.length > MAX_GET_BYTES) { more.push(id); continue; }
        out[id] = v; bytes += v.length;
      }
      return reply(200, { sets: out, more });
    }

    if (action === 'put') {
      const skipped = [];
      for (const item of (Array.isArray(body.sets) ? body.sets : [])) {
        const id = String(item && item.id || '');
        const t = Number(item && item.t) || 0;
        const data = item && typeof item.data === 'string' ? item.data : '';
        if (!ID_RE.test(id) || !data || !t) continue;
        if (data.length > MAX_SET_BYTES) { skipped.push({ id, reason: 'too_large' }); continue; }
        if (!idx.sets[id] && Object.keys(idx.sets).length >= MAX_SETS) { skipped.push({ id, reason: 'limit' }); continue; }
        if (idx.sets[id] && idx.sets[id].t > t) { skipped.push({ id, reason: 'stale' }); continue; }
        if (idx.deleted[id] && idx.deleted[id] >= t) { skipped.push({ id, reason: 'deleted' }); continue; }
        await s.set(k(uid, 'set/' + id), data);
        idx.sets[id] = { t };
        delete idx.deleted[id];
        dirty = true;
      }

      for (const d of (Array.isArray(body.deletes) ? body.deletes : [])) {
        const id = String(d && d.id || '');
        const t = Number(d && d.t) || Date.now();
        if (!ID_RE.test(id)) continue;
        if (idx.sets[id] && idx.sets[id].t > t) continue;   // edited elsewhere after the delete
        delete idx.sets[id];
        idx.deleted[id] = t;
        dirty = true;
        await s.delete(k(uid, 'set/' + id)).catch(() => {});
      }

      let srs;
      if (body.srs && typeof body.srs === 'object') {
        srs = mergeSrs(await readJSON(s, k(uid, 'srs'), {}), body.srs);
        await s.setJSON(k(uid, 'srs'), srs);
      }

      if (dirty) await s.setJSON(k(uid, 'index'), idx);
      return reply(200, { ok: true, skipped, srs });
    }

    return reply(400, { error: 'Unknown action.' });
  } catch (e) {
    console.error(JSON.stringify({ event: 'sync_failed', action, error: e.message }));
    return reply(500, { error: 'Sync failed.' });
  }
};

module.exports = { handler, mergeSrs, mergeDevice };
