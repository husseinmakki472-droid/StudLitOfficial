// Keeps each student's study sets and flashcard progress in their account, so
// they follow them to any device instead of living in one browser.
//
// Storage is a private Netlify Blobs store, keyed by the Supabase user id the
// request's token proves. Nothing here trusts an id from the body.
//
//   u/<uid>/set/<setId>   the set as the page packed it (opaque string)
//   u/<uid>/index         { sets: { <setId>: { t } }, deleted: { <setId>: t } }
//   u/<uid>/srs           flashcard progress: { <cardKey>: { ..., last } }
//   u/<uid>/extras        exam plans, folders and the questions the student
//                         got wrong: { exams: { <id>: {..., t} }, examsGone:
//                         { <id>: t }, folders: { <name>: t }, foldersGone:
//                         { <name>: t }, missed: { <setId>|<key>: {..., last} } }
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
//   index                     -> { sets, deleted, srs, extras }
//   get    { ids: [...] }     -> { sets: { id: packed }, more: [...] }
//   put    { sets: [{ id, t, data }], deletes: [{ id, t }], srs }
//      extras? (merged item by item, newest wins; a delete beats older copies)
//                             -> { ok, skipped, srs, extras }

const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');
const { connectBlobs, blobStore } = require('./lib/blobs');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SET_BYTES = 4.5 * 1024 * 1024;   // one packed set, after compression
const MAX_GET_BYTES = 4.5 * 1024 * 1024;   // per response, under the 6MB limit
const MAX_SETS = 3000;
const MAX_EXTRAS_BYTES = 1.5 * 1024 * 1024;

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

// Exam plans, folders and missed questions from two places, item by item.
// The newer copy of each item wins; a delete wins over anything older.
function mergeExtras(a, b) {
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const A = obj(a), B = obj(b);
  const out = { exams: {}, examsGone: {}, folders: {}, foldersGone: {}, missed: {} };
  const maxMap = (x, y, cap) => {
    const m = Object.assign({}, obj(x));
    Object.keys(obj(y)).forEach((key) => { const t = Number(y[key]) || 0; if (t > (Number(m[key]) || 0)) m[key] = t; });
    const keys = Object.keys(m);
    if (keys.length > cap) keys.sort((p, q) => m[q] - m[p]).slice(cap).forEach((key) => delete m[key]);
    return m;
  };
  out.examsGone = maxMap(A.examsGone, B.examsGone, 500);
  out.foldersGone = maxMap(A.foldersGone, B.foldersGone, 500);
  [obj(A.exams), obj(B.exams)].forEach((src) => Object.keys(src).forEach((id) => {
    const e = src[id];
    if (!ID_RE.test(id) || !e || typeof e !== 'object') return;
    if (!out.exams[id] || (Number(e.t) || 0) > (Number(out.exams[id].t) || 0)) out.exams[id] = e;
  }));
  Object.keys(out.exams).forEach((id) => { if ((out.examsGone[id] || 0) >= (Number(out.exams[id].t) || 0)) delete out.exams[id]; else delete out.examsGone[id]; });
  out.folders = maxMap(A.folders, B.folders, 300);
  Object.keys(out.folders).forEach((n) => { if (!n || n.length > 60 || (out.foldersGone[n] || 0) >= out.folders[n]) delete out.folders[n]; else delete out.foldersGone[n]; });
  const when = (m) => Math.max(Number(m && m.last) || 0, Number(m && m.fixed) || 0);
  [obj(A.missed), obj(B.missed)].forEach((src) => Object.keys(src).forEach((key) => {
    const m = src[key];
    if (!m || typeof m !== 'object' || key.length > 400) return;
    if (!out.missed[key] || when(m) > when(out.missed[key])) out.missed[key] = m;
  }));
  const mk = Object.keys(out.missed);
  if (mk.length > 6000) mk.sort((p, q) => when(out.missed[q]) - when(out.missed[p])).slice(6000).forEach((key) => delete out.missed[key]);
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
      const extras = await readJSON(s, k(uid, 'extras'), null);
      return reply(200, { sets: idx.sets, deleted: idx.deleted, srs, extras });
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

      let extras;
      if (body.extras && typeof body.extras === 'object') {
        extras = mergeExtras(await readJSON(s, k(uid, 'extras'), {}), body.extras);
        if (JSON.stringify(extras).length > MAX_EXTRAS_BYTES) {
          // Too big to keep: drop the oldest exam plans' day-by-day detail first.
          const ids = Object.keys(extras.exams).sort((p, q) => (extras.exams[p].t || 0) - (extras.exams[q].t || 0));
          for (const id of ids) { if (JSON.stringify(extras).length <= MAX_EXTRAS_BYTES) break; delete extras.exams[id]; }
        }
        await s.setJSON(k(uid, 'extras'), extras);
      }

      if (dirty) await s.setJSON(k(uid, 'index'), idx);
      return reply(200, { ok: true, skipped, srs, extras });
    }

    return reply(400, { error: 'Unknown action.' });
  } catch (e) {
    console.error(JSON.stringify({ event: 'sync_failed', action, error: e.message }));
    return reply(500, { error: 'Sync failed.' });
  }
};

module.exports = { handler, mergeSrs, mergeDevice, mergeExtras };
