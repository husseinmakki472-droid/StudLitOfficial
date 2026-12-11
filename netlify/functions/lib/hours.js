// Study hours: focus-timer minutes, timed by the server.
//
// Hours decide who wins an hours challenge in a study group, so the browser's
// word is not enough. When a focus block starts (or resumes) the browser says
// so and the server notes its own clock; when the block ends the server credits
// only the real time that passed, minus pauses, and never more than the browser
// claims or 180 minutes. A block nobody started, or one finished twice, earns
// nothing. A day can hold at most 12 hours.

const MAX_BLOCK_MIN = 180;
const DAY_CAP_MIN = 12 * 60;
const KEEP_DAYS = 56;               // 8 weeks of daily history
const STALE_MS = 12 * 60 * 60 * 1000;

function dayKeyOf(P, t) { return P.dayKey(t); }

function blankStudy() { return { run: null, days: {}, total: 0 }; }

function study(rec) {
  const s = rec.study && typeof rec.study === 'object' ? rec.study : blankStudy();
  if (!s.days || typeof s.days !== 'object') s.days = {};
  if (typeof s.total !== 'number') s.total = 0;
  if (s.run && (!s.run.id || !s.run.start)) s.run = null;
  rec.study = s;
  return s;
}

function cleanId(id) {
  const v = String(id || '');
  return /^[A-Za-z0-9_-]{6,64}$/.test(v) ? v : '';
}

/** Active (unpaused) milliseconds of a run up to `now`. */
function activeMs(run, now) {
  const end = run.pauseAt ? run.pauseAt : now;
  return Math.max(0, end - run.start - (run.pausedMs || 0));
}

/** Spread `minutes` ending at `end` over the calendar days they fall on. */
function splitByDay(P, minutes, end) {
  const out = {};
  const startT = end - minutes * 60000;
  const a = dayKeyOf(P, startT), b = dayKeyOf(P, end);
  if (a === b) { out[b] = minutes; return out; }
  for (let i = 0; i < minutes; i++) {
    const k = dayKeyOf(P, startT + i * 60000 + 30000);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

function prune(P, s, now) {
  const keys = Object.keys(s.days).sort();
  const oldest = dayKeyOf(P, now - KEEP_DAYS * 86400000);
  for (const k of keys) if (k < oldest) delete s.days[k];
}

/**
 * Apply a timer event to the record. Returns { minutes, flags }.
 * types: timer_start (start or resume), timer_pause, timer_stop (ended early),
 * timer_complete (block finished).
 */
function timerEvent(P, rec, type, data, now) {
  const s = study(rec);
  const d = data && typeof data === 'object' ? data : {};
  const id = cleanId(d.id);
  const flags = [];
  if (s.run && now - s.run.start > STALE_MS) s.run = null;

  if (type === 'timer_start') {
    if (!id) return { minutes: 0, flags: ['no_id'] };
    if (s.run && s.run.id === id) {
      if (s.run.pauseAt) { s.run.pausedMs = (s.run.pausedMs || 0) + Math.max(0, now - s.run.pauseAt); s.run.pauseAt = 0; }
    } else {
      s.run = { id, start: now, pausedMs: 0, pauseAt: 0 };
    }
    return { minutes: 0, flags };
  }
  if (type === 'timer_pause') {
    if (s.run && s.run.id === id && !s.run.pauseAt) s.run.pauseAt = now;
    return { minutes: 0, flags };
  }
  if (type === 'timer_complete' || type === 'timer_stop') {
    if (!s.run || !id || s.run.id !== id) return { minutes: 0, flags: ['no_running_block'] };
    const claimed = Math.max(0, Math.min(MAX_BLOCK_MIN, parseInt(d.minutes, 10) || 0));
    const real = Math.floor(activeMs(s.run, now) / 60000);
    let minutes = Math.min(real, claimed, MAX_BLOCK_MIN);
    s.run = null;
    if (minutes <= 0) return { minutes: 0, flags: real < claimed ? ['too_fast'] : flags };
    if (real < claimed) flags.push('trimmed_to_real_time');
    const parts = splitByDay(P, minutes, now);
    let credited = 0;
    for (const k of Object.keys(parts)) {
      const room = Math.max(0, DAY_CAP_MIN - (s.days[k] || 0));
      const add = Math.min(room, parts[k]);
      if (add < parts[k]) flags.push('daily_cap');
      if (add > 0) { s.days[k] = (s.days[k] || 0) + add; credited += add; }
    }
    s.total += credited;
    prune(P, s, now);
    return { minutes: credited, flags };
  }
  return { minutes: 0, flags: ['unknown_type'] };
}

/** Minutes studied in the week named `wk` (a Monday date). */
function weekMinutes(P, rec, wk) {
  const s = rec && rec.study;
  if (!s || !s.days) return 0;
  let m = 0;
  for (const k of Object.keys(s.days)) if (P.weekKey(new Date(k + 'T12:00:00Z').getTime()) === wk) m += s.days[k];
  return m;
}

/** True while a focus block is running (started, not paused, not stale). */
function isStudying(rec, now) {
  const r = rec && rec.study && rec.study.run;
  return !!(r && !r.pauseAt && now - r.start < MAX_BLOCK_MIN * 60000 + 60000);
}

/** What the student sees: today, this week, all time, the last 7 days. */
function summary(P, rec, now) {
  const s = (rec && rec.study) || blankStudy();
  const days = s.days || {};
  const last7 = [];
  for (let i = 6; i >= 0; i--) {
    const k = P.dayKey(now - i * 86400000);
    last7.push({ d: k, m: days[k] || 0 });
  }
  return {
    today: days[P.dayKey(now)] || 0,
    week: weekMinutes(P, rec, P.weekKey(now)),
    total: s.total || 0,
    last7,
    studying: isStudying(rec, now),
  };
}

module.exports = { timerEvent, weekMinutes, isStudying, summary, splitByDay, activeMs,
  MAX_BLOCK_MIN, DAY_CAP_MIN, KEEP_DAYS };
