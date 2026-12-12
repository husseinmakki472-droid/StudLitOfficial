// The fill-in-the-blank check: sentences whose filled-in version is false,
// broken, or hands over its own answer are removed; a second valid answer is
// kept (answers are revealed, not typed).
const assert = require('assert');
const path = require('path');
const { keepVerifiedFitb, fitbForm } = require(path.join(__dirname, '..', 'netlify', 'functions', 'lib', 'grounded'));

// Verdicts per model, by a tag in the sentence.
const MINI = { good: 'ok', swapped: 'wrong', twoways: 'ambiguous', minimiss: 'wrong', falsetrue: 'ok' };
const BIG = { swapped: 'wrong', twoways: 'ambiguous', minimiss: 'ok', falsetrue: 'ok' };
const prompts = [];
let down = false;
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const user = body.messages[1].content;
  const system = body.messages[0].content;
  prompts.push({ model: body.model, user, system });
  if (down) return { ok: false, status: 400, headers: { get: () => null }, json: async () => ({ error: { message: 'bad' } }), clone() { return this; } };
  let out;
  if (system.startsWith('Fill each numbered gap')) {
    const items = user.split('SENTENCES:\n')[1].split(/\n(?=\d+\. )/);
    out = { r: items.map((t, k) => ({ i: k + 1, fill: ['x', 'y'] })) };
  } else {
    const table = body.model === 'gpt-4o-mini' ? MINI : BIG;
    const items = user.split('ITEMS:\n')[1].split(/\n(?=\d+\. SENTENCE)/);
    out = { r: items.map((t, k) => {
      const key = Object.keys(table).find((w) => t.includes('[' + w + ']'));
      // "falsetrue": the verdict says ok but the model marks the sentence false.
      return { i: k + 1, why: 'x', true: key !== 'falsetrue', v: key ? table[key] : 'ok' };
    }) };
  }
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }) };
};

const s = (tag, blanks, text) => ({ text: text || ('The [' + tag + '] makes ___ from ___.'), blanks: blanks || ['ATP', 'glucose'] });

(async () => {
  // Shape: one answer per gap, none empty; any run of underscores is a gap.
  assert.ok(fitbForm(s('good')));
  assert.strictEqual(fitbForm(s('good', ['ATP'])), null, 'too few answers');
  assert.strictEqual(fitbForm(s('good', ['ATP', ' '])), null, 'empty answer');
  assert.ok(fitbForm({ text: 'A ____ b ___.', blanks: ['x', 'y'] }));

  const fitb = { sentences: [
    s('good'),
    s('swapped'),
    s('twoways'),
    s('minimiss'),
    s('falsetrue'),
    s('broken', ['only one']),
    // Its first answer is printed later in the sentence.
    { text: 'The cycle uses ___ directly; it stops without oxygen because ___ runs out. [give]', blanks: ['oxygen', 'NAD+'] },
    // "ATP" is short, so repeating it is not treated as a giveaway.
    { text: 'ATP synthase makes ____ from ADP. [good]', blanks: ['ATP'] },
  ] };
  const report = await keepVerifiedFitb(fitb, { apiKey: 'k' });
  assert.deepStrictEqual(fitb.sentences.map((x) => x.text.match(/\[(\w+)\]/)[1]), ['good', 'twoways', 'minimiss', 'good']);
  assert.deepStrictEqual(report, { checked: 7, wrong: 2, ambiguous: 1, giveaway: 1, broken: 1, unchecked: 0 });
  assert.ok(fitb.sentences.every((x) => !/_{4}/.test(x.text)), 'gaps normalised to three underscores');

  // The giveaway was never sent to a model; only non-ok items went to gpt-4o.
  assert.ok(prompts.every((p) => !p.user.includes('[give]')));
  const big = prompts.filter((p) => p.model === 'gpt-4o').map((p) => p.user).join('\n');
  assert.ok(big.includes('[minimiss]') && !big.includes('The [good]'));
  // The blind solver never sees the answers.
  assert.ok(prompts.filter((p) => p.system.startsWith('Fill')).every((p) => !p.user.includes('glucose')));
  // The judge is shown what the solver wrote.
  assert.ok(prompts.some((p) => p.user.includes('INDEPENDENT SOLVER FILLED')));

  // With an upload, the pages are the source.
  prompts.length = 0;
  await keepVerifiedFitb({ sentences: [s('good')] }, { apiKey: 'k', files: [{ name: 'L.pdf', textContent: '[Page 1]\nThe good cell makes ATP from glucose.' }] });
  assert.ok(prompts.length && prompts.every((p) => p.user.startsWith('SOURCE:')), 'source included');

  // If the check can't run, sentences stay and are counted as unchecked.
  down = true;
  const kept = { sentences: [s('swapped'), s('good')] };
  const r2 = await keepVerifiedFitb(kept, { apiKey: 'k' });
  assert.strictEqual(kept.sentences.length, 2);
  assert.strictEqual(r2.unchecked, 2);

  console.log('fitb-check: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
