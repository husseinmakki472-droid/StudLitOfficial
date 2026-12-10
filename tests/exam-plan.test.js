// Exam plan checker: keeps only real dates, adds any topic the plan skipped,
// and marks a topic "big part" only when the student's text says so.
const assert = require('assert');
const path = require('path');
const { cleanPlan, buildPrompt } = require(path.join(__dirname, '..', 'netlify', 'functions', 'exam-plan-background.js'));
const args = { today: '2026-12-10', examDate: '2026-12-19', about: 'Lectures 17-22, Lecture 20 is worth 30%', examName: 'Eco', minutes: 60 };
assert.ok(buildPrompt(args).includes('Lectures 17-22'));
const r = cleanPlan({ summary: 's', topics: [{ name: 'L17' }, { name: 'L20', heavy: true }, 'L21'], days: [
  { date: '2026-12-10', tasks: [{ what: 'Learn L17', how: 'h', minutes: 40, topics: [1] }] },
  { date: '2026-12-25', tasks: [{ what: 'after the exam' }] },
  { date: '2026-12-09', tasks: [{ what: 'before today' }] },
  { date: '2026-12-15', tasks: [{ what: 'Review', topics: [1, 99] }] },
  { date: '2026-12-18', tasks: [] },
] }, args);
assert.deepStrictEqual(r.days.map((d) => d.date), ['2026-12-10', '2026-12-15', '2026-12-18']);
const all = r.days.flatMap((d) => d.tasks.map((t) => t.what));
assert.ok(all.includes('Cover L20') && all.includes('Cover L21'), 'skipped topics are added');
assert.strictEqual(r.topics[1].heavy, true);
const vague = cleanPlan({ topics: [{ name: 'Part 2', heavy: true }], days: [{ date: '2026-12-10', tasks: [{ what: 'Learn Part 2', topics: [1] }] }] }, { ...args, about: 'midterm 2-6' });
assert.strictEqual(vague.topics[0].heavy, false, 'no "big part" unless the text says so');
assert.strictEqual(cleanPlan({}, args).ok, false);
console.log('exam-plan: all passed');
