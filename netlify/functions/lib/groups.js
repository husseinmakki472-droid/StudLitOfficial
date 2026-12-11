// Study groups: the rules, kept apart from storage so they can be tested.
//
// A group ranks its members by this week's points, focus hours, or both, and
// crowns last week's #1 when a new week starts. Scores come from each member's
// own points record (score.js / lib/points.js); groups never award anything.

const crypto = require('crypto');
const P = require('./points');
const H = require('./hours');

const MAX_MEMBERS = 30;
const MAX_GROUPS_PER_USER = 5;
const MODES = ['points', 'hours', 'both'];
const BOTH_POINTS_PER_MINUTE = 0.5;        // 1 hour of focus = 30 points
const EMOJIS = ['🧬', '📚', '🔥', '⚛️', '🧠', '☕', '🏆', '🧪', '📐', '💻', '🩺', '⚖️', '🎨', '🌍', '🚀', '⭐'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const CODE_LEN = 8;
const WEEK_MS = 7 * 86400000;
const ONLINE_MS = 5 * 60000;  // seen in the last 5 minutes = online (the page checks in every 2 minutes)

const BLOCKED = ['fuck', 'shit', 'bitch', 'cunt', 'nigg', 'fag', 'retard', 'whore', 'slut', 'dick', 'cock', 'pussy',
  'penis', 'vagina', 'porn', 'sex', 'rape', 'nazi', 'hitler', 'kys', 'asshole', 'bastard'];

function cleanName(raw) {
  const n = String(raw || '').replace(/\s+/g, ' ').trim();
  if (n.length < 2 || n.length > 30) return { error: 'Use 2 to 30 characters for the group name.' };
  if (!/^[A-Za-z0-9 _.,'&!#()+\-À-ſ]+$/.test(n)) return { error: 'Use letters, numbers and simple punctuation.' };
  const flat = n.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's');
  if (BLOCKED.some(w => flat.indexOf(w) !== -1)) return { error: 'Pick a different group name.' };
  return { name: n };
}
function cleanEmoji(e) { return EMOJIS.indexOf(e) !== -1 ? e : EMOJIS[0]; }
function cleanMode(m) { return MODES.indexOf(m) !== -1 ? m : null; }

function newCode() {
  const bytes = crypto.randomBytes(CODE_LEN);
  let out = '';
  for (let i = 0; i < CODE_LEN; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
function cleanCode(c) {
  const v = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return v.length === CODE_LEN ? v : '';
}
function newId() { return 'g' + crypto.randomBytes(9).toString('hex'); }

/** An id for a member that is safe to show (never the account id). */
function memberKey(gid, uid) { return crypto.createHash('sha256').update(gid + ':' + uid).digest('hex').slice(0, 12); }

function weekOf(now) { return P.weekKey(now); }
function lastWeekOf(now) { return P.weekKey(now - WEEK_MS); }
function nextWeekOf(now) { return P.weekKey(now + WEEK_MS); }

/** The challenge mode in force during week `wk`. */
function modeFor(group, wk) {
  const list = (group.modes || []).slice().sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  let m = list.length ? list[0].mode : 'points';
  for (const e of list) if (e.from <= wk) m = e.mode;
  return m;
}
/** A mode waiting to start next week, if any. */
function pendingMode(group, now) {
  const wk = weekOf(now);
  const later = (group.modes || []).filter(e => e.from > wk).sort((a, b) => (a.from < b.from ? -1 : 1));
  return later.length ? later[later.length - 1] : null;
}

/** One member's numbers for week `wk`, from their raw points record. */
function statsFor(raw, wk) {
  const r = raw || {};
  let p = 0, at = 0;
  if (r.weekKey === wk) { p = r.week || 0; at = r.at || 0; }
  else if (r.prevWeek && r.prevWeek.key === wk) { p = r.prevWeek.p || 0; at = r.prevWeek.at || 0; }
  const m = H.weekMinutes(P, r, wk);
  return { p, m, at };
}

function scoreOf(mode, s) {
  if (mode === 'hours') return s.m;
  if (mode === 'both') return Math.round(s.p + s.m * BOTH_POINTS_PER_MINUTE);
  return s.p;
}

/** Rank rows: highest score first; on a tie, whoever got there first. */
function rank(rows) {
  rows.sort((a, b) => b.score - a.score || (a.at || Infinity) - (b.at || Infinity) || String(a.name).localeCompare(String(b.name)));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

function displayName(raw, uid) {
  const r = raw || {};
  if (r.hidden) return 'Hidden student';
  return r.nick || P.defaultNick(uid);
}

/**
 * The board for week `wk`. `raws` maps uid -> raw points record (or null).
 * Rows carry no account ids; `me` marks the caller's own row.
 */
function isOnline(raw, seen, now) {
  if (!seen || !seen.t || (raw && (raw.hidden || raw.hideOnline))) return false;
  return now - seen.t < ONLINE_MS;
}
function board(group, raws, wk, mode, viewerUid, now, presence) {
  const rows = (group.members || []).map(m => {
    const raw = raws[m.u] || null;
    const s = statsFor(raw, wk);
    const hidden = !!(raw && raw.hidden);
    return {
      key: memberKey(group.id, m.u),
      name: displayName(raw, m.u),
      avatar: hidden ? '' : ((raw && raw.avatar) || ''),
      streak: (raw && raw.streak) || 0,
      points: s.p, minutes: s.m, score: scoreOf(mode, s), at: s.at,
      studying: !hidden && H.isStudying(raw, now),
      online: isOnline(raw, presence && presence[m.u], now),
      owner: m.u === group.owner,
      me: m.u === viewerUid,
      _u: m.u,
    };
  });
  return rank(rows);
}

/**
 * Crown last week's winner if that hasn't been done yet. Mutates and returns
 * the entry it added (or null). Weeks before the group existed, and weeks
 * where nobody scored, have no winner.
 */
function settleLastWeek(group, raws, now) {
  const lw = lastWeekOf(now);
  if (group.settled === lw) return null;
  if ((group.createdWeek || '') > lw) { group.settled = lw; return null; }
  const mode = modeFor(group, lw);
  const rows = board(group, raws, lw, mode, null, now);
  group.settled = lw;
  const top = rows[0];
  if (!top || top.score <= 0) return null;
  const totals = rows.reduce((t, r) => ({ p: t.p + r.points, m: t.m + r.minutes }), { p: 0, m: 0 });
  const byHours = rows.slice().sort((a, b) => b.minutes - a.minutes)[0];
  const entry = {
    week: lw, mode, uid: top._u, name: top.name, score: top.score,
    totals, topHours: byHours && byHours.minutes > 0 ? { name: byHours.name, m: byHours.minutes } : null,
  };
  group.winners = (group.winners || []).concat([entry]).slice(-52);
  return entry;
}

/** Who takes over when the owner leaves: the longest-standing member. */
function nextOwner(group, leavingUid) {
  const rest = (group.members || []).filter(m => m.u !== leavingUid).sort((a, b) => (a.at || 0) - (b.at || 0));
  return rest.length ? rest[0].u : null;
}

/** Group Champ and Grinder counts for one student across groups. */
function badgesFor(groups, uid) {
  let champ = 0, grinder = 0;
  for (const g of groups) for (const w of (g.winners || [])) {
    if (w.uid !== uid) continue;
    champ++;
    if (w.mode === 'hours') grinder++;
  }
  return { champ, grinder };
}

module.exports = {
  MAX_MEMBERS, MAX_GROUPS_PER_USER, MODES, EMOJIS, BOTH_POINTS_PER_MINUTE, CODE_LEN,
  cleanName, cleanEmoji, cleanMode, cleanCode, newCode, newId, memberKey,
  weekOf, lastWeekOf, nextWeekOf, modeFor, pendingMode, statsFor, scoreOf, rank, board,
  settleLastWeek, nextOwner, badgesFor, displayName, isOnline, ONLINE_MS,
};
