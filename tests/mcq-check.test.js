// The blind multiple-choice answer check: every question is answered again
// without the marked answer; anything not confirmed is removed.
const assert = require('assert');
const path = require('path');
const { keepVerifiedMcq, keepVerifiedPracticeMcq } = require(path.join(__dirname, '..', 'netlify', 'functions', 'lib', 'grounded'));

// What each model "answers", by a word in the question.
const MINI = { agree: 'B', minimiss: 'A', bothmiss: 'C', twoRight: 'B', none: 'none' };
const BIG = { minimiss: 'B', bothmiss: 'D', twoRight: 'B', none: 'none' };
const ALSO = { twoRight: ['A'] };
const prompts = [];
let down = false;
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const user = body.messages[1].content;
  prompts.push({ model: body.model, user, system: body.messages[0].content });
  if (down) return { ok: false, status: 400, headers: { get: () => null }, json: async () => ({ error: { message: 'bad' } }), clone() { return this; } };
  const table = body.model === 'gpt-4o-mini' ? MINI : BIG;
  const items = user.split('QUESTIONS:\n')[1].split(/\n(?=\d+\. )/);
  const a = items.map((t, k) => {
    const key = Object.keys(table).find((w) => t.includes('[' + w + ']'));
    return { i: k + 1, why: 'x', answer: key ? table[key] : 'B', also: (key && ALSO[key]) || [] };
  });
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: JSON.stringify({ a }) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }) };
};

const q = (tag, correct) => ({ question: 'Question [' + tag + ']?', options: ['A) one', 'B) two', 'C) three', 'D) four'], correct, explanation: 'SECRET-EXPLANATION ' + tag });

(async () => {
  const list = [q('agree', 1), q('minimiss', 1), q('bothmiss', 1), q('twoRight', 1), q('none', 1)];
  const { kept, report } = await keepVerifiedMcq(list, { apiKey: 'k' });
  assert.deepStrictEqual(kept.map((x) => x.question), ['Question [agree]?', 'Question [minimiss]?'],
    'kept: agreed by mini, or confirmed by gpt-4o after mini missed');
  assert.deepStrictEqual(report, { checked: 5, wrong: 2, ambiguous: 1, unchecked: 0 });

  // Only the unconfirmed questions went to gpt-4o.
  const big = prompts.filter((p) => p.model === 'gpt-4o').map((p) => p.user).join('\n');
  assert.ok(!big.includes('[agree]') && big.includes('[minimiss]'));
  // The checker never sees which option is marked, or the explanation.
  assert.ok(prompts.every((p) => !p.user.includes('SECRET-EXPLANATION') && !/correct/i.test(p.user)), 'blind');

  // With an upload, the student's pages are given as the source.
  prompts.length = 0;
  await keepVerifiedMcq([q('agree', 1)], { apiKey: 'k', files: [{ name: 'L.pdf', textContent: '[Page 1]\nQuestion agree facts: two is right.' }] });
  assert.ok(prompts[0].user.startsWith('SOURCE:'), 'source included');

  // Old object-shaped options (the backup generator's format) are checked too.
  const obj = [{ question: 'Question [bothmiss]?', options: { A: 'one', B: 'two', C: 'three', D: 'four' }, correct_answer: 'B' },
    { question: 'Question [agree]?', options: { A: 'one', B: 'two', C: 'three', D: 'four' }, correct_answer: 'B' }];
  const r2 = await keepVerifiedMcq(obj, { apiKey: 'k' });
  assert.deepStrictEqual(r2.kept.map((x) => x.question), ['Question [agree]?']);

  // Practice test: only multiple choice is checked; written questions stay; empty sections go.
  const pt = { sections: [
    { type: 'multipleChoice', questions: [q('bothmiss', 1)] },
    { type: 'shortAnswer', questions: [{ question: 'Explain [bothmiss].', sampleAnswer: 'x' }] },
    { type: 'multipleChoice', questions: [q('agree', 1), q('twoRight', 1)] },
  ] };
  const r3 = await keepVerifiedPracticeMcq(pt, { apiKey: 'k' });
  assert.deepStrictEqual(pt.sections.map((s) => s.type + ':' + s.questions.length), ['shortAnswer:1', 'multipleChoice:1']);
  assert.deepStrictEqual(r3, { checked: 3, wrong: 1, ambiguous: 1, unchecked: 0 });

  // If the check can't run at all, questions are kept and counted as unchecked.
  down = true;
  const r4 = await keepVerifiedMcq([q('bothmiss', 1), q('agree', 1)], { apiKey: 'k' });
  assert.strictEqual(r4.kept.length, 2);
  assert.strictEqual(r4.report.unchecked, 2);
  console.log('mcq-check: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
