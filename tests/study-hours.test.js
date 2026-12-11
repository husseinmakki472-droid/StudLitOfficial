// Study hours are timed by the server: real time only, pauses don't count,
// fake or repeated completions earn nothing, 12h a day at most, and a block
// that runs past midnight is split across the two days.
const assert = require('assert');
const P = require('../netlify/functions/lib/points');
const H = require('../netlify/functions/lib/hours');

const MIN = 60000;
const T0 = Date.parse('2026-12-10T15:00:00Z');   // Thu Dec 10, 10:00 Toronto

function run(rec, steps) {
  let r = rec || P.blankRecord(), last = null;
  for (const [type, data, at] of steps) { last = P.award(r, type, data, at); r = last.rec; }
  return { rec: r, last };
}

// 1. A real 25-minute block counts 25 minutes, and points are unchanged (8).
let x = run(null, [['timer_start', { id: 'blk_aaaaaa' }, T0], ['timer_complete', { id: 'blk_aaaaaa', minutes: 25 }, T0 + 25 * MIN + 3000]]);
assert.strictEqual(x.last.minutes, 25);
assert.strictEqual(x.last.xp, 8);
assert.strictEqual(H.summary(P, x.rec, T0 + 26 * MIN).week, 25);
assert.strictEqual(H.summary(P, x.rec, T0 + 26 * MIN).total, 25);

// 2. Fake minutes: claims 120, only 5 real minutes passed -> 5.
x = run(x.rec, [['timer_start', { id: 'blk_bbbbbb' }, T0 + 60 * MIN], ['timer_complete', { id: 'blk_bbbbbb', minutes: 120 }, T0 + 65 * MIN]]);
assert.strictEqual(x.last.minutes, 5);
assert.ok(x.last.flags.indexOf('trimmed_to_real_time') !== -1);

// 3. Finishing the same block twice credits 0 the second time.
const again = P.award(x.rec, 'timer_complete', { id: 'blk_bbbbbb', minutes: 5 }, T0 + 70 * MIN);
assert.strictEqual(again.minutes, 0);

// 4. A completion with no start credits 0 hours (points still work as before).
const nostart = P.award(P.blankRecord(), 'timer_complete', { id: 'blk_never1', minutes: 25 }, T0);
assert.strictEqual(nostart.minutes, 0);
assert.strictEqual(nostart.xp, 8);

// 5. Pauses don't count: 10 min, pause 30 min, 15 min -> 25.
x = run(null, [
  ['timer_start', { id: 'blk_cccccc' }, T0],
  ['timer_pause', { id: 'blk_cccccc' }, T0 + 10 * MIN],
  ['timer_start', { id: 'blk_cccccc' }, T0 + 40 * MIN],
  ['timer_complete', { id: 'blk_cccccc', minutes: 25 }, T0 + 55 * MIN + 1000],
]);
assert.strictEqual(x.last.minutes, 25);

// 6. Stopping early counts the real minutes studied.
x = run(null, [['timer_start', { id: 'blk_dddddd' }, T0], ['timer_stop', { id: 'blk_dddddd', minutes: 12 }, T0 + 12 * MIN + 500]]);
assert.strictEqual(x.last.minutes, 12);
assert.strictEqual(x.last.xp, 0);

// 7. A second device starting a block replaces the first; the first then credits 0.
x = run(null, [['timer_start', { id: 'blk_phone1' }, T0], ['timer_start', { id: 'blk_laptop' }, T0 + MIN]]);
assert.strictEqual(P.award(x.rec, 'timer_complete', { id: 'blk_phone1', minutes: 25 }, T0 + 26 * MIN).minutes, 0);

// 8. 180 minutes is the most one block can count.
x = run(null, [['timer_start', { id: 'blk_eeeeee' }, T0], ['timer_complete', { id: 'blk_eeeeee', minutes: 600 }, T0 + 300 * MIN]]);
assert.strictEqual(x.last.minutes, 180);

// 9. 12 hours a day at most.
let r = P.blankRecord(), total = 0;
for (let i = 0; i < 6; i++) {
  const s = T0 - 5 * 3600000 + i * 181 * MIN;  // starts 05:00 Toronto, back to back
  const id = 'blk_cap' + i + 'xx';
  r = P.award(r, 'timer_start', { id }, s).rec;
  const out = P.award(r, 'timer_complete', { id, minutes: 180 }, s + 180 * MIN);
  r = out.rec; total += out.minutes;
}
assert.strictEqual(total, 720);
assert.strictEqual(r.study.days['2026-12-10'], 720);

// 10. Past midnight: 23:40 to 00:20 Toronto splits 20 + 20.
const lateStart = Date.parse('2026-12-11T04:40:00Z'); // 23:40 Dec 10 Toronto
x = run(null, [['timer_start', { id: 'blk_night1' }, lateStart], ['timer_complete', { id: 'blk_night1', minutes: 40 }, lateStart + 40 * MIN]]);
assert.strictEqual(x.last.minutes, 40);
assert.strictEqual(x.rec.study.days['2026-12-10'], 20);
assert.strictEqual(x.rec.study.days['2026-12-11'], 20);

// 11. Past the end of the week (Sun 23:50 -> Mon 00:10): 10 in each week.
const sunLate = Date.parse('2026-12-14T04:50:00Z'); // Sun Dec 13 23:50 Toronto
x = run(null, [['timer_start', { id: 'blk_week01' }, sunLate], ['timer_complete', { id: 'blk_week01', minutes: 20 }, sunLate + 20 * MIN]]);
assert.strictEqual(H.weekMinutes(P, x.rec, '2026-12-07'), 10);
assert.strictEqual(H.weekMinutes(P, x.rec, '2026-12-14'), 10);

// 12. "Studying now" is on while running, off when paused or done.
x = run(null, [['timer_start', { id: 'blk_live01' }, T0]]);
assert.strictEqual(H.isStudying(x.rec, T0 + 5 * MIN), true);
x = run(x.rec, [['timer_pause', { id: 'blk_live01' }, T0 + 6 * MIN]]);
assert.strictEqual(H.isStudying(x.rec, T0 + 7 * MIN), false);

// 13. Last week's points are kept when the week rolls over.
let w = P.award(P.blankRecord(), 'set_generate', { topic: 'cells' }, T0).rec;
w = P.roll(w, T0 + 7 * 86400000);
assert.strictEqual(w.prevWeek.key, '2026-12-07');
assert.strictEqual(w.prevWeek.p, 15);
assert.strictEqual(w.week, 0);

// 14. Bad ids are ignored.
assert.deepStrictEqual(P.award(P.blankRecord(), 'timer_start', { id: '../x' }, T0).flags, ['no_id']);

console.log('study-hours: all passed');
