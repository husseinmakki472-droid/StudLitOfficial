// What each paid feature cost, kept so the owner can see spend in the app
// (Netlify keeps no log lines for background functions). One small JSON per
// day in a private Blobs store: { runs: [{ at, kind, cost, ... }] }.
// Nothing here identifies a student beyond a short hash of their id.

const crypto = require('crypto');
const { blobStore } = require('./blobs');

const MAX_RUNS_PER_DAY = 5000;
const dayKey = (t) => 'cost/' + new Date(t).toISOString().slice(0, 10);

function shortUser(uid) {
  return uid ? crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 10) : '';
}

/** Records one run. Never throws: losing a cost line must not break a feature. */
async function recordCost(kind, cost, extra) {
  try {
    const s = blobStore('cost-log');
    const now = Date.now();
    const key = dayKey(now);
    const day = (await s.get(key, { type: 'json' }).catch(() => null)) || { runs: [] };
    const e = extra || {};
    day.runs.push({
      at: now, kind: String(kind).slice(0, 20),
      cost: Math.round((Number(cost) || 0) * 1e5) / 1e5,
      user: shortUser(e.uid),
      pages: Number(e.pages) || undefined,
      modes: Array.isArray(e.modes) ? e.modes.slice(0, 12) : undefined,
      seconds: Number(e.seconds) || undefined,
    });
    if (day.runs.length > MAX_RUNS_PER_DAY) day.runs = day.runs.slice(-MAX_RUNS_PER_DAY);
    await s.setJSON(key, day);
  } catch (err) {
    console.warn('cost_log_failed', err && err.message);
  }
}

/** Totals for the last `days` days (today included). */
async function costSummary(days) {
  const s = blobStore('cost-log');
  const n = Math.max(1, Math.min(62, days || 30));
  const out = { days: n, total: 0, runs: 0, byKind: {}, byDay: [] };
  for (let i = n - 1; i >= 0; i--) {
    const t = Date.now() - i * 86400000;
    const day = (await s.get(dayKey(t), { type: 'json' }).catch(() => null)) || { runs: [] };
    let dayTotal = 0;
    for (const r of day.runs) {
      dayTotal += r.cost || 0;
      const k = out.byKind[r.kind] || (out.byKind[r.kind] = { runs: 0, total: 0 });
      k.runs++; k.total += r.cost || 0;
    }
    out.total += dayTotal; out.runs += day.runs.length;
    out.byDay.push({ date: new Date(t).toISOString().slice(0, 10), runs: day.runs.length, total: Math.round(dayTotal * 100) / 100 });
  }
  const r2 = (x) => Math.round(x * 1000) / 1000;
  out.total = r2(out.total);
  Object.values(out.byKind).forEach((k) => { k.average = r2(k.total / (k.runs || 1)); k.total = r2(k.total); });
  return out;
}

module.exports = { recordCost, costSummary, shortUser };
