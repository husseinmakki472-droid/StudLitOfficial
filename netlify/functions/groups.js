// Study groups: create, invite, compete on a private weekly board.
//
// Actions (POST JSON, signed in):
//   { action:'list' }                         my groups, my rank in each, my group badges
//   { action:'create', name, emoji, mode }    mode: 'points' | 'hours' | 'both'
//   { action:'preview', code }                name, icon, mode and size, for the join screen
//   { action:'join', code }
//   { action:'view', id }                     the board, last week's champ, pending mode
//   { action:'leave', id }
//   { action:'remove', id, member }           owner only; member = a row key from 'view'
//   { action:'regen', id }                    owner only; new invite code, old one stops working
//   { action:'rename', id, name?, emoji? }    owner only
//   { action:'mode', id, mode }               owner only; takes effect next week
//   { action:'delete', id }                   owner only
//   { action:'ping', away? }                  "I'm online" (sent every 2 minutes while the page is open);
//                                              away:true when the tab is hidden. Ignored if the student
//                                              turned off "Show when I'm online" (hideOnline in score.js).
//
// Anyone who isn't a member gets 404 for a group, as if it didn't exist.
// The user id always comes from the verified sign-in, never the request.
//
// Storage (Netlify Blobs, store 'groups'):
//   g/<id>    the group     c/<CODE>  { id }     u/<uid>  { ids: [...] }     o/<uid>  { t } last seen
// Members' scores are read from their own points records in 'leaderboard'.

const { guard, rateLimit, HOUR } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');
const { blobStore } = require('./lib/blobs');
const G = require('./lib/groups');
const P = require('./lib/points');

function gstore() { return blobStore('groups'); }
function lstore() { return blobStore('leaderboard'); }
async function getJSON(st, key) { try { return await st.get(key, { type: 'json' }); } catch (e) { return null; } }

async function myIds(st, uid) {
  const r = await getJSON(st, 'u/' + uid);
  return Array.isArray(r && r.ids) ? r.ids.filter(x => typeof x === 'string') : [];
}
async function setMyIds(st, uid, ids) { await st.setJSON('u/' + uid, { ids: Array.from(new Set(ids)).slice(0, G.MAX_GROUPS_PER_USER) }); }

async function loadRaws(groups) {
  const ls = lstore();
  const uids = new Set();
  groups.forEach(g => (g.members || []).forEach(m => uids.add(m.u)));
  const raws = {};
  await Promise.all(Array.from(uids).map(async u => { raws[u] = await getJSON(ls, 'p/' + u); }));
  return raws;
}

function publicRow(r) {
  return { key: r.key, rank: r.rank, name: r.name, avatar: r.avatar, streak: r.streak, points: r.points,
    minutes: r.minutes, score: r.score, studying: r.studying, online: r.online, owner: r.owner, me: r.me };
}
async function loadPresence(st, group) {
  const out = {};
  await Promise.all((group.members || []).map(async m => { out[m.u] = await getJSON(st, 'o/' + m.u); }));
  return out;
}

function summaryFor(group, raws, uid, now) {
  const wk = G.weekOf(now);
  const mode = G.modeFor(group, wk);
  const rows = G.board(group, raws, wk, mode, uid, now);
  const mine = rows.find(r => r.me) || null;
  const last = (group.winners || [])[group.winners ? group.winners.length - 1 : 0];
  const champ = last && last.week === G.lastWeekOf(now) ? last : null;
  return {
    id: group.id, name: group.name, emoji: group.emoji, mode, members: (group.members || []).length,
    myRank: mine ? mine.rank : null, myScore: mine ? mine.score : 0, myMinutes: mine ? mine.minutes : 0, myPoints: mine ? mine.points : 0,
    iAmChamp: !!(champ && champ.uid === uid), owner: group.owner === uid,
  };
}

const handler = async (event) => {
  // Generous per-IP budget: a whole school can share one IP.
  const g = guard(event, { name: 'groups', limit: 600, maxBytes: 8 * 1024 });
  if (g.response) return g.response;
  const { headers, body } = g;
  const json = (status, obj) => ({ statusCode: status, headers, body: JSON.stringify(obj) });
  const notFound = () => json(404, { error: 'That group doesn\'t exist or you\'re not in it.', code: 'not_found' });

  const gate = await requirePlan(event, headers, { charge: false });
  if (gate.response) return gate.response;
  const uid = gate.user && gate.user.id;
  if (!uid) return json(401, { error: 'Sign in to use study groups.', code: 'signin_required' });

  let st;
  try { st = gstore(); } catch (e) { return json(503, { error: 'Study groups aren\'t available right now.', code: 'storage' }); }
  const action = String(body.action || '');
  const now = Date.now();

  async function loadGroup(id) {
    if (typeof id !== 'string' || !/^g[a-f0-9]{18}$/.test(id)) return null;
    return await getJSON(st, 'g/' + id);
  }
  async function memberGroup(id) {
    const grp = await loadGroup(id);
    if (!grp || !(grp.members || []).some(m => m.u === uid)) return null;
    return grp;
  }
  async function saveGroup(grp) { await st.setJSON('g/' + grp.id, grp); }

  try {
    if (action === 'list') {
      const ids = await myIds(st, uid);
      const groups = (await Promise.all(ids.map(loadGroup))).filter(x => x && (x.members || []).some(m => m.u === uid));
      const raws = await loadRaws(groups);
      // Crown last week's winners here too, so badges are right even before a group is opened.
      for (const grp of groups) { if (G.settleLastWeek(grp, raws, now)) await saveGroup(grp); }
      return json(200, {
        groups: groups.map(grp => summaryFor(grp, raws, uid, now)),
        badges: G.badgesFor(groups, uid),
        weekEnds: Date.parse(G.nextWeekOf(now) + 'T05:00:00Z'),
        limit: G.MAX_GROUPS_PER_USER,
      });
    }

    if (action === 'ping') {
      const ids = await myIds(st, uid);
      if (!ids.length) return json(200, { ok: true, groups: 0 });
      const raw = await getJSON(lstore(), 'p/' + uid);
      if (body.away || (raw && (raw.hideOnline || raw.hidden))) { await st.delete('o/' + uid).catch(() => {}); return json(200, { ok: true, shown: false }); }
      await st.setJSON('o/' + uid, { t: now });
      return json(200, { ok: true, shown: true });
    }

    if (action === 'create') {
      const ids = await myIds(st, uid);
      if (ids.length >= G.MAX_GROUPS_PER_USER) return json(400, { error: 'You can be in up to ' + G.MAX_GROUPS_PER_USER + ' groups. Leave one to start another.', code: 'too_many_groups' });
      const c = G.cleanName(body.name);
      if (c.error) return json(400, { error: c.error, code: 'bad_name' });
      const mode = G.cleanMode(body.mode) || 'points';
      let code = '';
      for (let i = 0; i < 5 && !code; i++) { const k = G.newCode(); if (!(await getJSON(st, 'c/' + k))) code = k; }
      if (!code) return json(503, { error: 'Couldn\'t make an invite code. Try again.', code: 'code' });
      const wk = G.weekOf(now);
      const grp = {
        id: G.newId(), name: c.name, emoji: G.cleanEmoji(body.emoji), owner: uid, code,
        members: [{ u: uid, at: now }], modes: [{ from: wk, mode }],
        created: now, createdWeek: wk, settled: G.lastWeekOf(now), winners: [],
      };
      await saveGroup(grp);
      await st.setJSON('c/' + code, { id: grp.id });
      await setMyIds(st, uid, ids.concat([grp.id]));
      return json(200, { id: grp.id, code });
    }

    if (action === 'preview' || action === 'join') {
      // Codes can't be guessed, but don't let anyone try thousands anyway.
      if (rateLimit(event, 'groups-code', 40, HOUR).limited) return json(429, { error: 'Too many tries. Wait a bit and try again.', code: 'rate_limited' });
      const code = G.cleanCode(body.code);
      const ref = code ? await getJSON(st, 'c/' + code) : null;
      const grp = ref && await loadGroup(ref.id);
      if (!grp || grp.code !== code) return json(404, { error: 'That invite code doesn\'t work. Ask your friend for a new link.', code: 'bad_code' });
      const isMember = (grp.members || []).some(m => m.u === uid);
      const info = { id: grp.id, name: grp.name, emoji: grp.emoji, mode: G.modeFor(grp, G.weekOf(now)), members: grp.members.length, isMember };
      if (action === 'preview') return json(200, info);
      if (isMember) return json(200, Object.assign(info, { already: true }));
      if (grp.members.length >= G.MAX_MEMBERS) return json(400, { error: 'This group is full (' + G.MAX_MEMBERS + ' members).', code: 'group_full' });
      const ids = await myIds(st, uid);
      if (ids.length >= G.MAX_GROUPS_PER_USER) return json(400, { error: 'You can be in up to ' + G.MAX_GROUPS_PER_USER + ' groups. Leave one to join this.', code: 'too_many_groups' });
      grp.members.push({ u: uid, at: now });
      await saveGroup(grp);
      await setMyIds(st, uid, ids.concat([grp.id]));
      return json(200, Object.assign(info, { members: grp.members.length, joined: true }));
    }

    if (action === 'view') {
      const grp = await memberGroup(body.id);
      if (!grp) return notFound();
      const raws = await loadRaws([grp]);
      if (G.settleLastWeek(grp, raws, now)) await saveGroup(grp);
      const wk = G.weekOf(now);
      const mode = G.modeFor(grp, wk);
      const rows = G.board(grp, raws, wk, mode, uid, now, await loadPresence(st, grp));
      const last = (grp.winners || [])[(grp.winners || []).length - 1] || null;
      const champ = last && last.week === G.lastWeekOf(now) ? last : null;
      const champKey = champ ? G.memberKey(grp.id, champ.uid) : null;
      const pend = G.pendingMode(grp, now);
      return json(200, {
        id: grp.id, name: grp.name, emoji: grp.emoji, mode, pendingMode: pend ? pend.mode : null,
        owner: grp.owner === uid, code: grp.code,
        members: grp.members.length, max: G.MAX_MEMBERS, week: wk,
        weekEnds: Date.parse(G.nextWeekOf(now) + 'T05:00:00Z'),
        rows: rows.map(r => Object.assign(publicRow(r), { champ: r.key === champKey })),
        champ: champ ? { week: champ.week, mode: champ.mode, name: champ.name, score: champ.score, totals: champ.totals, topHours: champ.topHours, me: champ.uid === uid } : null,
        history: (grp.winners || []).slice(-8).reverse().map(w => ({ week: w.week, mode: w.mode, name: w.name, score: w.score })),
        bothRate: G.BOTH_POINTS_PER_MINUTE,
      });
    }

    if (action === 'leave') {
      const grp = await memberGroup(body.id);
      if (!grp) return notFound();
      grp.members = grp.members.filter(m => m.u !== uid);
      await setMyIds(st, uid, (await myIds(st, uid)).filter(x => x !== grp.id));
      if (!grp.members.length) {
        await st.delete('g/' + grp.id).catch(() => {});
        await st.delete('c/' + grp.code).catch(() => {});
        return json(200, { left: true, deleted: true });
      }
      if (grp.owner === uid) grp.owner = G.nextOwner(grp, uid);
      await saveGroup(grp);
      return json(200, { left: true });
    }

    // Everything below is for the group's owner only.
    const grp = await memberGroup(body.id);
    if (!grp) return notFound();
    if (['remove', 'regen', 'rename', 'mode', 'delete'].indexOf(action) === -1) return json(400, { error: 'Unknown action' });
    if (grp.owner !== uid) return json(403, { error: 'Only the group\'s creator can do that.', code: 'not_owner' });

    if (action === 'remove') {
      const target = (grp.members || []).find(m => G.memberKey(grp.id, m.u) === body.member);
      if (!target) return json(404, { error: 'That member isn\'t in the group.', code: 'no_member' });
      if (target.u === uid) return json(400, { error: 'Use Leave group to leave.', code: 'self' });
      grp.members = grp.members.filter(m => m.u !== target.u);
      await saveGroup(grp);
      await setMyIds(st, target.u, (await myIds(st, target.u)).filter(x => x !== grp.id));
      return json(200, { removed: true });
    }
    if (action === 'regen') {
      let code = '';
      for (let i = 0; i < 5 && !code; i++) { const k = G.newCode(); if (!(await getJSON(st, 'c/' + k))) code = k; }
      if (!code) return json(503, { error: 'Couldn\'t make a new code. Try again.', code: 'code' });
      await st.delete('c/' + grp.code).catch(() => {});
      grp.code = code;
      await st.setJSON('c/' + code, { id: grp.id });
      await saveGroup(grp);
      return json(200, { code });
    }
    if (action === 'rename') {
      if (body.name !== undefined) {
        const c = G.cleanName(body.name);
        if (c.error) return json(400, { error: c.error, code: 'bad_name' });
        grp.name = c.name;
      }
      if (body.emoji !== undefined) grp.emoji = G.cleanEmoji(body.emoji);
      await saveGroup(grp);
      return json(200, { name: grp.name, emoji: grp.emoji });
    }
    if (action === 'mode') {
      const mode = G.cleanMode(body.mode);
      if (!mode) return json(400, { error: 'Pick Points, Study Hours or Both.', code: 'bad_mode' });
      const next = G.nextWeekOf(now);
      grp.modes = (grp.modes || []).filter(e => e.from <= G.weekOf(now)).concat([{ from: next, mode }]);
      // Changing back to this week's mode just cancels the pending change.
      if (G.modeFor(grp, G.weekOf(now)) === mode) grp.modes = grp.modes.filter(e => e.from !== next);
      await saveGroup(grp);
      return json(200, { mode: G.modeFor(grp, G.weekOf(now)), pendingMode: (G.pendingMode(grp, now) || {}).mode || null, from: next });
    }
    if (action === 'delete') {
      await Promise.all(grp.members.map(async m => setMyIds(st, m.u, (await myIds(st, m.u)).filter(x => x !== grp.id))));
      await st.delete('c/' + grp.code).catch(() => {});
      await st.delete('g/' + grp.id).catch(() => {});
      return json(200, { deleted: true });
    }
    return json(400, { error: 'Unknown action' });
  } catch (e) {
    console.error(JSON.stringify({ event: 'groups_failed', action, error: String(e && e.message).slice(0, 200) }));
    return json(500, { error: 'Study groups aren\'t available right now. Try again in a moment.', code: 'storage' });
  }
};

module.exports = { handler };
