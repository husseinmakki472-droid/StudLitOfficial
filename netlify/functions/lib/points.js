// Leaderboard points: the rules, kept apart from storage so they can be tested.
//
// Only the server decides how many points something is worth. It also keeps
// its own daily counts, so a student cannot claim a "first set of the day"
// over and over by editing their browser.

const H = require('./hours');

const DIFF_XP = { Easy: 5, Medium: 12, Hard: 20 };
const CAPS = { quiz_complete: 100 };
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_CAP_XP = 150;               // most points in any 10 minutes
const DAILY_CAP_XP = 500;              // most points in one day
const MIGRATE_CAP = 300;               // most old on-device points carried over

const TZ = 'America/Toronto';

function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

/** Calendar day in Eastern time, e.g. "2026-12-08". */
function dayKey(now) {
  const d = new Date(now || Date.now());
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function addDays(key, n) {
  const d = new Date(key + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** The week starts on Monday; it is named by that Monday's date. */
function weekKey(now) {
  const k = dayKey(now);
  const dow = new Date(k + 'T12:00:00Z').getUTCDay(); // 0 = Sunday
  return addDays(k, -((dow + 6) % 7));
}
function monthKey(now) { return dayKey(now).slice(0, 7); }

function topicKey(t) { return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60); }

function blankRecord() {
  return { total: 0, week: 0, weekKey: '', month: 0, monthKey: '', sets: 0, streak: 0, lastStudy: '', lastVisit: '',
    day: { key: '', xp: 0, counts: {}, topics: {} }, rate: { start: 0, xp: 0 }, nick: '', hidden: false, migrated: false };
}

/** Bring the week, month and day counters up to date. */
function roll(rec, now) {
  const r = Object.assign(blankRecord(), rec || {});
  const dk = dayKey(now), wk = weekKey(now), mk = monthKey(now);
  if (r.weekKey !== wk) {
    // Keep last week's score so a study group can still crown last week's winner.
    if (r.weekKey) r.prevWeek = { key: r.weekKey, p: r.week || 0, at: r.at || 0 };
    r.weekKey = wk; r.week = 0;
  }
  if (r.monthKey !== mk) { r.monthKey = mk; r.month = 0; }
  if (!r.day || r.day.key !== dk) r.day = { key: dk, xp: 0, counts: {}, topics: {} };
  return r;
}

function scoreQuiz(data, seen, streak) {
  const answers = Array.isArray(data.answers) ? data.answers.slice(0, 100) : [];
  if (!answers.length) return { xp: 0, flags: ['no_answers'] };
  let xp = 0, fast = 0, right = 0;
  for (const a of answers) {
    if (!a || typeof a.correct !== 'boolean') continue;
    const diff = DIFF_XP[a.difficulty] ? a.difficulty : 'Medium';
    if (a.correct) { xp += DIFF_XP[diff]; right++; }
    const ms = typeof a.timeMs === 'number' ? a.timeMs : 5000;
    if (ms < 1200) fast++;
  }
  const flags = [];
  if (fast / answers.length > 0.3) { flags.push('suspicious_speed'); xp = Math.floor(xp * 0.1); }
  if (right / answers.length < 0.5) xp = Math.floor(xp * 0.6);
  if (seen === 1) xp = Math.floor(xp * 0.5);
  else if (seen >= 2) { xp = 0; flags.push('repeated_content'); }
  if (streak >= 3 && xp > 0) xp = Math.floor(xp * 1.1);
  return { xp: clamp(xp, 0, CAPS.quiz_complete), flags, detail: right + '/' + answers.length + ' correct' };
}

/**
 * Work out the points for one event and apply them to the record.
 * Returns { rec, xp, flags, detail }.
 */
function award(recIn, type, data, now) {
  const t = now || Date.now();
  const rec = roll(recIn, t);
  const d = data && typeof data === 'object' ? data : {};
  const counts = rec.day.counts;
  const seenCount = k => counts[k] || 0;
  const today = rec.day.key;
  let xp = 0, flags = [], detail = '';
  let studied = false;
  let minutes = 0;

  // Focus-timer start/pause/stop only move study hours, never points.
  if (type === 'timer_start' || type === 'timer_pause' || type === 'timer_stop') {
    const h = H.timerEvent(module.exports, rec, type, d, t);
    if (h.minutes > 0) rec.at = t;
    return { rec, xp: 0, flags: h.flags, detail: '', minutes: h.minutes };
  }

  if (type === 'quiz_complete') {
    const tk = 'q:' + topicKey(d.topic);
    const seen = rec.day.topics[tk] || 0;
    const r = scoreQuiz(d, seen, rec.streak);
    xp = r.xp; flags = r.flags; detail = r.detail;
    rec.day.topics[tk] = seen + 1;
    studied = true;
  } else if (type === 'set_generate') {
    const tk = 's:' + topicKey(d.topic);
    const seen = rec.day.topics[tk] || 0;
    xp = seen === 0 ? 15 : seen === 1 ? 7 : 0;
    if (seen >= 2) flags.push('repeated_content');
    rec.day.topics[tk] = seen + 1;
    rec.sets = (rec.sets || 0) + 1;
    studied = true;
  } else if (type === 'timer_complete') {
    // Points work exactly as before; study hours are credited separately,
    // by the server's own clock (lib/hours.js).
    const claimed = clamp(parseInt(d.minutes, 10) || 0, 0, 180);
    const n = seenCount('timer');
    xp = n >= 8 ? 0 : claimed >= 25 ? 8 : claimed >= 10 ? 4 : 0;
    counts.timer = n + 1;
    const h = H.timerEvent(module.exports, rec, 'timer_complete', d, t);
    minutes = h.minutes;
    if (h.flags.length) flags = flags.concat(h.flags);
  } else if (type === 'save_set') {
    const n = seenCount('save');
    xp = n === 0 ? 5 : n === 1 ? 2 : 0;
    counts.save = n + 1;
    studied = true;
  } else if (type === 'flashcard_complete') {
    const n = seenCount('flash');
    xp = n < 2 ? 3 : 0;
    counts.flash = n + 1;
    studied = true;
  } else if (type === 'perfect_quiz') {
    const q = clamp(parseInt(d.questions, 10) || 0, 0, 100);
    const n = seenCount('perfect');
    xp = q >= 3 && n < 1 ? 8 : 0;
    counts.perfect = n + 1;
  } else if (type === 'daily_visit') {
    if (rec.lastVisit === today) { xp = 0; }
    else {
      rec.lastVisit = today;
      const s = rec.streak || 0;
      const milestone = [3, 7, 14, 30].indexOf(s) !== -1 || (s > 30 && s % 30 === 0);
      xp = milestone ? 10 : 2;
      if (milestone) flags.push('streak_milestone');
    }
  } else {
    return { rec, xp: 0, flags: ['unknown_type'], error: 'Unknown event type' };
  }

  // Streak: days in a row with real studying.
  if (studied && rec.lastStudy !== today) {
    rec.streak = rec.lastStudy === addDays(today, -1) ? (rec.streak || 0) + 1 : 1;
    rec.lastStudy = today;
  }

  // Limits: 150 points in any 10 minutes, 500 in a day.
  if (!rec.rate || t - (rec.rate.start || 0) > RATE_WINDOW_MS) rec.rate = { start: t, xp: 0 };
  if (rec.rate.xp + xp > RATE_CAP_XP) { xp = Math.max(0, RATE_CAP_XP - rec.rate.xp); flags.push('rate_limited'); }
  if (rec.day.xp + xp > DAILY_CAP_XP) { xp = Math.max(0, DAILY_CAP_XP - rec.day.xp); flags.push('daily_cap'); }

  rec.rate.xp += xp;
  rec.day.xp += xp;
  rec.total += xp; rec.week += xp; rec.month += xp;
  if (xp > 0 || minutes > 0) rec.at = t;
  return { rec, xp, flags, detail, minutes };
}

/** Old on-device points, carried over once and capped. */
function migrate(recIn, local, now) {
  const rec = roll(recIn, now);
  if (rec.migrated) return { rec, added: 0 };
  const l = local && typeof local === 'object' ? local : {};
  const added = clamp(parseInt(l.xp, 10) || 0, 0, MIGRATE_CAP);
  rec.total += added;
  rec.sets = Math.max(rec.sets || 0, clamp(parseInt(l.sets, 10) || 0, 0, 200));
  rec.migrated = true;
  return { rec, added };
}

// Nicknames: short, plain, and nothing rude.
const BLOCKED = ['fuck', 'shit', 'bitch', 'cunt', 'nigg', 'fag', 'retard', 'whore', 'slut', 'dick', 'cock', 'pussy',
  'penis', 'vagina', 'porn', 'sex', 'rape', 'nazi', 'hitler', 'kys', 'asshole', 'bastard', 'admin', 'studlit', 'moderator'];
function cleanNick(raw) {
  const n = String(raw || '').replace(/\s+/g, ' ').trim();
  if (n.length < 3 || n.length > 20) return { error: 'Use 3 to 20 characters.' };
  if (!/^[A-Za-z0-9 _.-]+$/.test(n)) return { error: 'Use letters, numbers, spaces, dots, dashes or underscores.' };
  const flat = n.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/\$/g, 's');
  if (BLOCKED.some(w => flat.indexOf(w) !== -1)) return { error: 'Pick a different nickname.' };
  return { nick: n };
}

function cleanSchool(raw) {
  const n = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!n) return { school: '' };
  if (n.length < 2 || n.length > 60) return { error: 'Use 2 to 60 characters for your school.' };
  if (!/^[A-Za-z0-9 .,'&()\-\u00C0-\u017F]+$/.test(n)) return { error: 'Use letters, numbers and simple punctuation for your school.' };
  const flat = n.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (BLOCKED.filter(w => w !== 'studlit' && w !== 'admin').some(w => flat.indexOf(w) !== -1)) return { error: 'Check the school name and try again.' };
  return { school: n };
}

/** Default name until a student picks one: "Student 4821". */
function defaultNick(uid) {
  let h = 0; for (const c of String(uid)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 'Student ' + String(1000 + (h % 9000));
}

module.exports = { award, migrate, roll, cleanNick, cleanSchool, defaultNick, dayKey, weekKey, monthKey, blankRecord,
  RATE_CAP_XP, DAILY_CAP_XP, MIGRATE_CAP };
