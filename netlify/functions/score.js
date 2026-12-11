// Leaderboard points and rankings.
//
// Every point is worked out and saved here, on the student's account. The
// browser only reports what happened ("finished a quiz") and shows what comes
// back, so editing the browser cannot add points.
//
// Actions (POST JSON):
//   { action:'event', type, data, state }  earn points for something
//   { action:'me', state, local }           my points (and carry over old on-device points once)
//   { action:'board', period, state }       top 50 for 'week' | 'month' | 'all', plus my rank
//   { action:'profile', nick?, hidden?, school?, showSchool?, avatar?, state }
//       avatar: a small JPEG data URL (checked for anything inappropriate
//       before it is accepted), or null to go back to the default letter.
//   { action:'avatars', ids:[...] }         picture data for avatar ids on a board
//   Timer events (timer_start / timer_pause / timer_stop / timer_complete, with a
//   block id) also move study hours; see lib/hours.js.
//
// Blobs reads here can be a little behind a write that just happened. So each
// answer includes the student's own record, signed, and the browser sends it
// back next time; the newer of the two (by `seq`) is used. That way two quick
// events in a row never lose points. Boards are fixed up the same way: every
// request puts the student's own row back in.

const crypto = require('crypto');
const { guard } = require('./lib/guard');
const { requirePlan, admin, configured } = require('./lib/auth');
const { blobStore } = require('./lib/blobs');
const P = require('./lib/points');
const H = require('./lib/hours');

const SECRET = process.env.SCORE_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'studlit-dev-only';
const TOP = 50;

function store() { try { return blobStore('leaderboard'); } catch (e) { return null; } }
function sign(s) { return crypto.createHmac('sha256', SECRET).update(s).digest('hex').slice(0, 32); }
function seal(uid, rec) {
  const body = Buffer.from(JSON.stringify({ uid, rec })).toString('base64');
  return body + '.' + sign(body);
}
function unseal(uid, token) {
  if (typeof token !== 'string' || token.length > 200000) return null;
  const i = token.lastIndexOf('.');
  if (i < 1) return null;
  const body = token.slice(0, i);
  const a = Buffer.from(sign(body)), b = Buffer.from(token.slice(i + 1));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64').toString('utf8')); return o && o.uid === uid ? o.rec : null; }
  catch (e) { return null; }
}

async function getJSON(st, key) { try { return await st.get(key, { type: 'json' }); } catch (e) { return null; } }
async function putJSON(st, key, val) { await st.setJSON(key, val); }

async function loadRecord(st, uid, token) {
  const saved = await getJSON(st, 'p/' + uid);
  const sent = unseal(uid, token);
  const pick = (sent && (!saved || (sent.seq || 0) > (saved.seq || 0))) ? sent : saved;
  return P.roll(pick || P.blankRecord());
}
async function saveRecord(st, uid, rec) {
  rec.seq = (rec.seq || 0) + 1;
  await putJSON(st, 'p/' + uid, rec);
  return rec;
}

function boardKeys(rec) { return { week: 'b/w/' + rec.weekKey, month: 'b/m/' + rec.monthKey, all: 'b/all' }; }
function entryFor(uid, rec, period) {
  const p = period === 'week' ? rec.week : period === 'month' ? rec.month : rec.total;
  const e = { n: rec.nick || P.defaultNick(uid), p, s: rec.streak || 0, st: rec.sets || 0 };
  if (rec.avatar) e.av = rec.avatar;
  if (rec.showSchool && rec.school) e.sc = rec.school;
  return e;
}
const sameEntry = (a, b) => a && b && a.p === b.p && a.n === b.n && a.s === b.s && a.st === b.st && (a.av || '') === (b.av || '') && (a.sc || '') === (b.sc || '');

const AVATAR_MAX = 60000; // characters of data URL; a 128px JPEG is ~8,000
/** Ask OpenAI's moderation check whether a picture is OK to show publicly. */
async function pictureIsOk(dataUrl) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { ok: false, why: 'no_key' };
  try {
    const r = await fetch('https://api.openai.com/v1/moderations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: 'omni-moderation-latest', input: [{ type: 'image_url', image_url: { url: dataUrl } }] }),
    });
    if (!r.ok) return { ok: false, why: 'status_' + r.status };
    const j = await r.json();
    const res = j.results && j.results[0];
    return { ok: !!res && !res.flagged, why: res && res.flagged ? 'flagged' : '' };
  } catch (e) { return { ok: false, why: String(e && e.message).slice(0, 80) }; }
}
/** Put this student's own row on each board (or take it off if hidden). */
async function syncBoards(st, uid, rec, only) {
  const keys = boardKeys(rec);
  const periods = only ? [only] : ['week', 'month', 'all'];
  const out = {};
  for (const period of periods) {
    const b = (await getJSON(st, keys[period])) || {};
    const e = entryFor(uid, rec, period);
    const cur = b[uid];
    const want = !rec.hidden && e.p > 0;
    let changed = false;
    if (want && !sameEntry(cur, e)) { b[uid] = e; changed = true; }
    if (!want && cur) { delete b[uid]; changed = true; }
    if (changed) await putJSON(st, keys[period], b);
    out[period] = b;
  }
  return out;
}

function me(uid, rec) {
  return {
    total: rec.total, week: rec.week, month: rec.month, sets: rec.sets || 0, streak: rec.streak || 0,
    nick: rec.nick || '', defaultNick: P.defaultNick(uid), hidden: !!rec.hidden, migrated: !!rec.migrated,
    school: rec.school || '', showSchool: !!rec.showSchool, avatar: rec.avatar || '',
    study: H.summary(P, rec, Date.now()), hideOnline: !!rec.hideOnline,
  };
}

// ── Leaderboard rows in Supabase (tools/counters.sql) ─────────────────────
// One row per student, upserted on its own, so two students earning points at
// the same moment can't overwrite each other the way the shared Blobs board
// could. The Blobs board stays as the fallback if the database is down.
let _boardDbDownUntil = 0;
function boardDbOk() { return configured() && Date.now() > _boardDbDownUntil; }
function boardDbFailed(e) {
  _boardDbDownUntil = Date.now() + 60 * 1000;
  console.error(JSON.stringify({ event: 'board_db_fallback', error: String(e && (e.message || e.code) || e).slice(0, 200) }));
}
async function upsertBoardRow(uid, rec) {
  const row = {
    user_id: uid, name: rec.nick || P.defaultNick(uid), avatar: rec.avatar || '',
    school: rec.showSchool && rec.school ? rec.school : '', hidden: !!rec.hidden,
    total: rec.total || 0, week_key: rec.weekKey || '', week: rec.week || 0,
    month_key: rec.monthKey || '', month: rec.month || 0, streak: rec.streak || 0, sets: rec.sets || 0,
    updated_at: new Date().toISOString(),
  };
  const { error } = await admin().from('sl_board').upsert(row, { onConflict: 'user_id' });
  if (error) throw error;
}
const PERIOD_COL = { week: ['week', 'week_key', r => r.weekKey], month: ['month', 'month_key', r => r.monthKey], all: ['total', null, null] };
function boardQuery(period, rec, cols, opts) {
  const [col, keyCol, keyOf] = PERIOD_COL[period];
  let q = admin().from('sl_board').select(cols, opts).eq('hidden', false);
  if (keyCol) q = q.eq(keyCol, keyOf(rec));
  return { q, col };
}
async function rankingDb(uid, rec, period) {
  const top = boardQuery(period, rec, 'user_id,name,avatar,school,streak,sets,week,month,total');
  const { data, error } = await top.q.gt(top.col, 0).order(top.col, { ascending: false }).order('name').limit(TOP);
  if (error) throw error;
  const cnt = boardQuery(period, rec, 'user_id', { count: 'exact', head: true });
  const { count: players, error: e2 } = await cnt.q.gt(cnt.col, 0);
  if (e2) throw e2;
  const mine = entryFor(uid, rec, period);
  let rank = null;
  if (!rec.hidden && mine.p > 0) {
    const above = boardQuery(period, rec, 'user_id', { count: 'exact', head: true });
    const { count, error: e3 } = await above.q.gt(above.col, mine.p);
    if (e3) throw e3;
    rank = (count || 0) + 1;
  }
  return {
    period, players: players || 0,
    top: (data || []).map((r, i) => ({ rank: i + 1, name: r.name, points: r[top.col], streak: r.streak, sets: r.sets, avatar: r.avatar || '', school: r.school || '', me: r.user_id === uid })),
    me: { rank, points: mine.p, name: mine.n, avatar: mine.av || '', school: mine.sc || '', hidden: !!rec.hidden },
  };
}
/** Write this student's row (database first, Blobs board as fallback). */
async function saveBoards(st, uid, rec) {
  if (boardDbOk()) {
    try { await upsertBoardRow(uid, rec); return; } catch (e) { boardDbFailed(e); }
  }
  await syncBoards(st, uid, rec);
}
// The first board read after the move copies everyone already on the old
// Blobs boards into the database, so nobody drops off until their next point.
// Only fills in students the database doesn't have yet.
let _boardMigrated = false;
async function migrateBoardsOnce(st, rec) {
  if (_boardMigrated) return;
  if (await getJSON(st, 'meta/board-db-migrated-v1')) { _boardMigrated = true; return; }
  const all = (await getJSON(st, 'b/all')) || {};
  const week = (await getJSON(st, 'b/w/' + rec.weekKey)) || {};
  const month = (await getJSON(st, 'b/m/' + rec.monthKey)) || {};
  const ids = Object.keys(all).filter(id => /^[0-9a-f-]{36}$/i.test(id));
  if (ids.length) {
    const { data: have, error } = await admin().from('sl_board').select('user_id').in('user_id', ids);
    if (error) throw error;
    const known = new Set((have || []).map(r => r.user_id));
    const rows = ids.filter(id => !known.has(id)).map(id => {
      const a = all[id] || {};
      return { user_id: id, name: a.n || P.defaultNick(id), avatar: a.av || '', school: a.sc || '', hidden: false,
        total: a.p || 0, week_key: week[id] ? rec.weekKey : '', week: (week[id] && week[id].p) || 0,
        month_key: month[id] ? rec.monthKey : '', month: (month[id] && month[id].p) || 0,
        streak: a.s || 0, sets: a.st || 0, updated_at: new Date().toISOString() };
    });
    if (rows.length) {
      const { error: e2 } = await admin().from('sl_board').upsert(rows, { onConflict: 'user_id', ignoreDuplicates: true });
      if (e2) throw e2;
    }
    console.log(JSON.stringify({ event: 'board_migrated', copied: rows.length }));
  }
  await putJSON(st, 'meta/board-db-migrated-v1', { at: new Date().toISOString() });
  _boardMigrated = true;
}
async function readBoard(st, uid, rec, period) {
  if (boardDbOk()) {
    try { await migrateBoardsOnce(st, rec); await upsertBoardRow(uid, rec); return await rankingDb(uid, rec, period); } catch (e) { boardDbFailed(e); }
  }
  const boards = await syncBoards(st, uid, rec, period);
  return ranking(boards[period], uid, rec, period);
}

function ranking(board, uid, rec, period) {
  const rows = Object.keys(board).map(id => Object.assign({ id }, board[id])).filter(r => r.p > 0);
  rows.sort((a, b) => b.p - a.p || a.n.localeCompare(b.n));
  const idx = rows.findIndex(r => r.id === uid);
  const mine = entryFor(uid, rec, period);
  return {
    period,
    players: rows.length,
    top: rows.slice(0, TOP).map((r, i) => ({ rank: i + 1, name: r.n, points: r.p, streak: r.s, sets: r.st, avatar: r.av || '', school: r.sc || '', me: r.id === uid })),
    me: { rank: idx === -1 ? null : idx + 1, points: mine.p, name: mine.n, avatar: mine.av || '', school: mine.sc || '', hidden: !!rec.hidden },
  };
}

const handler = async (event) => {
  const g = guard(event, { name: 'score', limit: 240, maxBytes: 300 * 1024 });
  if (g.response) return g.response;
  const { headers, body } = g;
  const json = (status, obj) => ({ statusCode: status, headers, body: JSON.stringify(obj) });

  const gate = await requirePlan(event, headers, { charge: false });
  if (gate.response) return gate.response;
  const uid = gate.user && gate.user.id;
  const action = body.action || (body.type ? 'event' : '');

  // Local development without accounts: score, but nothing to save to.
  if (!uid) {
    if (action !== 'event') return json(200, { ok: true, signedOut: true });
    const r = P.award(P.blankRecord(), body.type, body.data);
    return json(r.error ? 400 : 200, r.error ? { error: r.error } : { xp: r.xp, flags: r.flags, detail: r.detail || '' });
  }

  const st = store();
  if (!st) return json(503, { error: 'Points are not available right now.', code: 'storage' });

  try {
    if (action === 'event') {
      let rec = await loadRecord(st, uid, body.state);
      const r = P.award(rec, body.type, body.data);
      if (r.error) return json(400, { error: r.error });
      rec = await saveRecord(st, uid, r.rec);
      if (r.xp > 0 || body.type === 'set_generate') await saveBoards(st, uid, rec);
      return json(200, { xp: r.xp, minutes: r.minutes || 0, flags: r.flags, detail: r.detail || '', me: me(uid, rec), state: seal(uid, rec) });
    }

    if (action === 'me') {
      let rec = await loadRecord(st, uid, body.state);
      let added = 0;
      if (!rec.migrated) {
        const m = P.migrate(rec, body.local);
        rec = await saveRecord(st, uid, m.rec);
        added = m.added;
        await saveBoards(st, uid, rec);
      }
      return json(200, { me: me(uid, rec), carried: added, state: seal(uid, rec) });
    }

    if (action === 'board') {
      const period = ['week', 'month', 'all'].indexOf(body.period) !== -1 ? body.period : 'week';
      const rec = await loadRecord(st, uid, body.state);
      const board = await readBoard(st, uid, rec, period);
      return json(200, Object.assign(board, { me2: me(uid, rec), state: seal(uid, rec) }));
    }

    if (action === 'profile') {
      let rec = await loadRecord(st, uid, body.state);
      if (body.nick !== undefined) {
        const c = P.cleanNick(body.nick);
        if (c.error) return json(400, { error: c.error, code: 'bad_nick' });
        rec.nick = c.nick;
      }
      if (body.hidden !== undefined) rec.hidden = !!body.hidden;
      if (body.school !== undefined) {
        const c = P.cleanSchool(body.school);
        if (c.error) return json(400, { error: c.error, code: 'bad_school' });
        rec.school = c.school;
      }
      if (body.showSchool !== undefined) rec.showSchool = !!body.showSchool;
      if (body.hideOnline !== undefined) rec.hideOnline = !!body.hideOnline;
      if (body.avatar !== undefined) {
        if (body.avatar === null || body.avatar === '') rec.avatar = '';
        else {
          const a = String(body.avatar);
          if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(a) || a.length > AVATAR_MAX) {
            return json(400, { error: 'That picture is too big. Try a smaller one.', code: 'bad_avatar' });
          }
          const check = await pictureIsOk(a);
          if (!check.ok) {
            console.log(JSON.stringify({ event: 'avatar_rejected', why: check.why }));
            return json(400, check.why === 'flagged'
              ? { error: 'That picture can\'t be used. Try a different one.', code: 'avatar_flagged' }
              : { error: 'We couldn\'t check that picture right now. Try again in a minute.', code: 'avatar_check_failed' });
          }
          const id = crypto.createHash('sha256').update(a).digest('hex').slice(0, 24);
          await st.set('a/' + id, a);
          rec.avatar = id;
        }
      }
      rec = await saveRecord(st, uid, rec);
      await saveBoards(st, uid, rec);
      return json(200, { me: me(uid, rec), state: seal(uid, rec) });
    }

    if (action === 'avatars') {
      const ids = (Array.isArray(body.ids) ? body.ids : []).filter(x => typeof x === 'string' && /^[a-f0-9]{24}$/.test(x)).slice(0, 60);
      const out = {};
      await Promise.all(ids.map(async id => { try { const d = await st.get('a/' + id); if (d) out[id] = d; } catch (e) { /* skip */ } }));
      return json(200, { avatars: out });
    }

    return json(400, { error: 'Unknown action' });
  } catch (e) {
    console.error(JSON.stringify({ event: 'score_failed', action, error: String(e && e.message).slice(0, 200) }));
    return json(500, { error: 'Points are not available right now.', code: 'storage' });
  }
};

module.exports = { handler, seal, unseal, ranking, entryFor };
