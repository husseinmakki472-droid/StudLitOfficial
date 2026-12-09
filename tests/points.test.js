const assert = require('assert');
const P = require('../netlify/functions/lib/points');
const S = require('../netlify/functions/score');
const T = Date.parse('2026-12-08T17:00:00Z'); // Tuesday
const q = n => ({ answers: Array.from({ length: n }, () => ({ correct: true, difficulty: 'Medium', timeMs: 6000 })), topic: 'Cells' });

// Weeks start Monday, Eastern time.
assert.strictEqual(P.weekKey(T), '2026-12-07');
assert.strictEqual(P.weekKey(Date.parse('2026-12-07T04:30:00Z')), '2026-11-30'); // still Sunday night in Toronto
assert.strictEqual(P.monthKey(T), '2026-12');

// Quiz: 5 medium right = 60; same topic again same day = half; third = 0.
let r = P.award(P.blankRecord(), 'quiz_complete', q(5), T); assert.strictEqual(r.xp, 60);
r = P.award(r.rec, 'quiz_complete', q(5), T + 1000); assert.strictEqual(r.xp, 30);
r = P.award(r.rec, 'quiz_complete', q(5), T + 2000); assert.strictEqual(r.xp, 0);
assert.strictEqual(r.rec.total, 90); assert.strictEqual(r.rec.week, 90); assert.strictEqual(r.rec.streak, 1);

// Too fast = 90% cut.
const fast = { answers: q(5).answers.map(a => Object.assign({}, a, { timeMs: 300 })), topic: 'X' };
assert.strictEqual(P.award(P.blankRecord(), 'quiz_complete', fast, T).xp, 6);

// Daily counts kept by the server, not the browser.
r = P.award(P.blankRecord(), 'save_set', { savedToday: 0 }, T); assert.strictEqual(r.xp, 5);
r = P.award(r.rec, 'save_set', { savedToday: 0 }, T + 1); assert.strictEqual(r.xp, 2);
r = P.award(r.rec, 'save_set', { savedToday: 0 }, T + 2); assert.strictEqual(r.xp, 0);

// Daily visit once a day; streak builds across days.
let rec = P.blankRecord();
for (let d = 0; d < 3; d++) {
  const t = T + d * 86400000;
  rec = P.award(rec, 'set_generate', { topic: 'a' }, t).rec;
  const v = P.award(rec, 'daily_visit', {}, t); rec = v.rec;
  assert.strictEqual(P.award(rec, 'daily_visit', {}, t + 5).xp, 0);
}
assert.strictEqual(rec.streak, 3); assert.strictEqual(rec.sets, 3);

// 10-minute cap of 150.
rec = P.blankRecord(); let got = 0;
for (let i = 0; i < 6; i++) { const x = P.award(rec, 'quiz_complete', { answers: q(10).answers.map(a => Object.assign({}, a, { difficulty: 'Hard' })), topic: 't' + i }, T + i); rec = x.rec; got += x.xp; }
assert.strictEqual(got, 150);

// New week resets weekly points, keeps all-time.
const nextWeek = P.award(rec, 'set_generate', { topic: 'z' }, T + 7 * 86400000);
assert.strictEqual(nextWeek.rec.week, 15); assert.strictEqual(nextWeek.rec.total, 165);

// Old points carried over once, capped.
let m = P.migrate(P.blankRecord(), { xp: 5000, sets: 4 }, T);
assert.strictEqual(m.added, 300); assert.strictEqual(P.migrate(m.rec, { xp: 50 }, T).added, 0);

// Nicknames.
assert.ok(P.cleanNick('Hussein M').nick);
assert.ok(P.cleanNick('ab').error); assert.ok(P.cleanNick('B1tch_king').error); assert.ok(P.cleanNick('<script>').error);
assert.ok(/^Student \d{4}$/.test(P.defaultNick('abc')));

// Signed records: tamper-proof and tied to one account.
const tok = S.seal('u1', { total: 10, seq: 3 });
assert.strictEqual(S.unseal('u1', tok).total, 10);
assert.strictEqual(S.unseal('u2', tok), null);
assert.strictEqual(S.unseal('u1', tok.replace(/.$/, c => c === 'a' ? 'b' : 'a')), null);

// Ranking: top list, my rank, no ids leaked.
const board = { a: { n: 'Ann', p: 50, s: 1, st: 2 }, b: { n: 'Bo', p: 90, s: 0, st: 1 }, me: { n: 'Me', p: 70, s: 2, st: 3 } };
const rk = S.ranking(board, 'me', Object.assign(P.blankRecord(), { week: 70, nick: 'Me' }), 'week');
assert.deepStrictEqual(rk.top.map(x => x.name), ['Bo', 'Me', 'Ann']);
assert.strictEqual(rk.me.rank, 2); assert.ok(!JSON.stringify(rk).includes('"id"'));
assert.strictEqual(P.cleanSchool('University of Windsor').school, 'University of Windsor');
assert.strictEqual(P.cleanSchool('').school, '');
assert.ok(P.cleanSchool('Fuck U').error); assert.ok(P.cleanSchool('<b>x</b>').error);
console.log('points tests pass');
