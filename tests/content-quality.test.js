// Deterministic tests for answer balancing, duplicate-section merging, page
// matching for uncited modes, and the tutor / practice test / summary / fitb
// source check (with the model call stubbed).
// Run: node tests/content-quality.test.js
const assert = require('assert');
const g = require('../netlify/functions/lib/grounded');
const { checkLooseModes } = require('../netlify/functions/study-background');

let pass = 0, fail = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

console.log('\n── balanceAnswers ──────────────────────────────────────────');
test('a quiz skewed like the real one (A44/B133/C67/D7) comes out even', () => {
  const skew = [].concat(Array(44).fill(0), Array(133).fill(1), Array(67).fill(2), Array(7).fill(3));
  const qs = skew.map((c, i) => ({
    question: 'Question ' + i + ' about topic ' + (i % 13),
    options: ['A) first ' + i, 'B) second ' + i, 'C) third ' + i, 'D) fourth ' + i],
    correct: c, explanation: 'The correct answer is ' + 'ABCD'[c] + ') ' + ['first', 'second', 'third', 'fourth'][c] + ' ' + i + '.',
  }));
  const rightText = qs.map(q => q.options[q.correct].slice(3));
  g.balanceAnswers(qs);
  const dist = [0, 0, 0, 0];
  qs.forEach(q => dist[q.correct]++);
  dist.forEach(n => assert.ok(n >= 62 && n <= 63, 'distribution ' + dist.join('/')));
  qs.forEach((q, i) => {
    assert.strictEqual(q.options[q.correct].slice(3), rightText[i], 'correct option text moved with the key');
    assert.ok(q.explanation.startsWith('The correct answer is ' + 'ABCD'[q.correct] + ')'), q.explanation);
  });
});
test('options keep their text and get fresh A) B) C) D) labels', () => {
  const q = { question: 'q', options: ['A) one', 'B) two', 'C) three', 'D) four'], correct: 1 };
  g.balanceAnswers([q]);
  assert.deepStrictEqual(q.options.map(o => o.slice(0, 3)), ['A) ', 'B) ', 'C) ', 'D) ']);
  assert.deepStrictEqual(q.options.map(o => o.slice(3)).sort(), ['four', 'one', 'three', 'two']);
  assert.strictEqual(q.options[q.correct], 'ABCD'[q.correct] + ') two');
});
test('the same quiz balances the same way twice', () => {
  const mk = () => Array.from({ length: 9 }, (_, i) => ({ question: 'Q' + i, options: ['A) a', 'B) b', 'C) c', 'D) d'], correct: 1 }));
  const a = mk(), b = mk();
  g.balanceAnswers(a); g.balanceAnswers(b);
  assert.deepStrictEqual(a.map(q => q.correct), b.map(q => q.correct));
});
test('a quiz published in batches stays even, and shown questions never move', () => {
  const mk = (i) => ({ question: 'Batch question ' + i, options: ['A) a' + i, 'B) b' + i, 'C) c' + i, 'D) d' + i], correct: 1 });
  const list = Array.from({ length: 10 }, (_, i) => mk(i));
  g.balanceAnswers(list);
  const firstView = list.map(q => q.options.join('|') + '#' + q.correct);
  for (let i = 10; i < 127; i++) list.push(mk(i));
  g.balanceAnswers(list);
  assert.deepStrictEqual(list.slice(0, 10).map(q => q.options.join('|') + '#' + q.correct), firstView);
  const dist = [0, 0, 0, 0]; list.forEach(q => dist[q.correct]++);
  assert.ok(Math.max(...dist) - Math.min(...dist) <= 1, dist.join('/'));
});
test('malformed questions are left alone, not crashed on', () => {
  const qs = [{ question: 'x', options: 'nope', correct: 0 }, { question: 'y', options: ['A) a'], correct: 5 }, null];
  g.balanceAnswers(qs);
  assert.strictEqual(qs[0].options, 'nope');
});

console.log('\n── remapLetters ────────────────────────────────────────────');
test('rewrites every letter reference once, in one pass', () => {
  const map = { A: 'C', B: 'A', C: 'D', D: 'B' };
  assert.strictEqual(g.remapLetters('The correct answer is B) water. Option A is the earthquake; options C and D are unrelated. (A) is tempting.', map),
    'The correct answer is A) water. Option C is the earthquake; options D and B are unrelated. (C) is tempting.');
});
test('ordinary words and lower-case prose are untouched', () => {
  const map = { A: 'D', B: 'C', C: 'B', D: 'A' };
  const t = 'A tsunami is a wave. The answer is about Atlantic currents, and choice matters. Vitamin C is unrelated.';
  assert.strictEqual(g.remapLetters(t, map), t);
});

console.log('\n── mergeNoteSections ───────────────────────────────────────');
test('two sections from the same slide become one, without repeating sentences', () => {
  const secs = [
    { heading: 'Plate Tectonics', pages: ['p34'], overview: 'Plates move 2 to 15 cm per year.', content: 'Earth\'s lithosphere is broken up into plates that move relative to one another. Heat from the interior drives convection currents in the mantle.', bullets: ['Plates move about 2 to 15 cm per year'], keyTerms: [{ term: 'Plate Tectonics', definition: 'Movement of plates' }] },
    { heading: 'Plate Tectonics Shapes Earth\'s Surface', pages: ['p34'], overview: '', content: 'Earth\'s lithosphere is broken up into plates that move relative to one another. The movement of large lithospheric plates is called Plate Tectonics.', bullets: [], keyTerms: [{ term: 'plate tectonics', definition: 'The movement of large lithospheric plates' }] },
    { heading: 'Plate Tectonic Engine', pages: ['p35'], content: 'The lithosphere can be up to 100 km thick.' },
  ];
  const out = g.mergeNoteSections(secs);
  assert.strictEqual(out.length, 2);
  const c = out[0].content;
  assert.strictEqual((c.match(/broken up into plates/g) || []).length, 1, c);
  assert.ok(/called Plate Tectonics/.test(c), 'new sentence kept');
  assert.strictEqual(out[0].keyTerms.length, 1);
  assert.strictEqual(out[1].heading, 'Plate Tectonic Engine');
});
test('a single-slide section folds into its neighbour that spans that slide', () => {
  const out = g.mergeNoteSections([
    { heading: 'Atoms and Elements', pages: ['p7'], content: 'Atoms are the smallest units of matter.' },
    { heading: 'Atoms and Elements Are Chemical Building Blocks', pages: ['p7', 'p8', 'p9', 'p10'], content: 'Isotopes have different numbers of neutrons.' },
  ]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].heading, 'Atoms and Elements Are Chemical Building Blocks');
  assert.deepStrictEqual(out[0].pages, ['p7', 'p8', 'p9', 'p10']);
});
test('neighbouring sections on different slides stay separate', () => {
  const out = g.mergeNoteSections([{ heading: 'A', pages: ['p1'], content: 'x is y.' }, { heading: 'B', pages: ['p2'], content: 'z is w.' }]);
  assert.strictEqual(out.length, 2);
});

console.log('\n── pagesForClaims ──────────────────────────────────────────');
test('a claim is matched to the page that shares its words', () => {
  const pages = g.toPages([{ name: 'a.pdf', textContent: '[Page 1]\nRespiration releases chemical energy using oxygen.\n\n[Page 2]\nVolcanoes erupt molten rock, ash and gases.' }]);
  const ids = g.pagesForClaims(pages, ['Volcanic eruptions release ash and gases.', 'Oxygen is used in respiration to release energy.'], 1);
  assert.deepStrictEqual(ids, [['p2'], ['p1']]);
});

console.log('\n── checkLooseModes (model stubbed) ─────────────────────────');
// A stub that marks a claim by keyword: "contradicts" → C, "outside" → N.
const stub = async ({ claims }) => claims.map(c => /contradicts/.test(c.text) ? 'C' : /outside/.test(c.text) ? 'N' : 'S');
test('tutor: outside sentences move to Beyond your file, contradictions and invented examples go', async () => {
  const results = { tutor: {
    realWorldApplication: 'A roller coaster shows energy conversion, which is outside the slides.',
    summary: 'Energy is conserved. This contradicts the slides on purpose.',
    quiz: [{ question: 'What is energy?', answer: 'The capacity to change matter.' }],
    sections: [{
      heading: 'Energy', paragraphs: ['Energy is the capacity to change matter. Moist air cools on the windward side, an outside mechanism.'],
      definitions: [{ term: 'Energy', definition: 'Capacity to change the position of matter.' }],
      examples: ['River water behind a dam has potential energy.', 'A roller coaster example from outside the material.'],
      misconception: 'Students think heat is not energy, an outside claim.',
      keyTakeaway: 'Energy can be converted between forms.',
    }],
  } };
  const rep = await checkLooseModes(results, ['tutor'], { apiKey: 'x', files: [], check: stub });
  const s = results.tutor.sections[0];
  assert.strictEqual(s.paragraphs.join(' '), 'Energy is the capacity to change matter.');
  assert.deepStrictEqual(s.beyondSource, ['Moist air cools on the windward side, an outside mechanism.']);
  assert.deepStrictEqual(s.examples, ['River water behind a dam has potential energy.']);
  assert.strictEqual(s.misconception, '');
  assert.strictEqual(results.tutor.realWorldApplication, '');
  assert.strictEqual(results.tutor.summary, 'Energy is conserved.');
  assert.strictEqual(rep.tutor.movedBeyond, 1);
});
test('practice test: outside essay outline sentences go; a question left with no answer goes', async () => {
  const results = { practicetest: { sections: [
    { type: 'essayPrompt', questions: [
      { question: 'Discuss Fukushima using the chapter.', sampleAnswer: 'The tsunami flooded the backup generators. The essay should cover improved safety measures, which is outside.' },
      { question: 'Discuss biodiversity in trophic levels.', sampleAnswer: 'Trophic levels and biodiversity are outside the material.' },
    ] },
    { type: 'multipleChoice', questions: [
      { question: 'What flooded the generators?', options: ['A) tsunami', 'B) fire'], correct: 0, explanation: 'The slides say so.' },
      { question: 'An outside question?', options: ['A) x', 'B) y'], correct: 1, explanation: 'outside' },
    ] },
  ] } };
  await checkLooseModes(results, ['practicetest'], { apiKey: 'x', files: [], check: stub });
  const [essay, mc] = results.practicetest.sections;
  assert.strictEqual(essay.questions.length, 1);
  assert.strictEqual(essay.questions[0].sampleAnswer, 'The tsunami flooded the backup generators.');
  assert.strictEqual(mc.questions.length, 1);
});
test('summary and fill-in-the-blanks drop outside items', async () => {
  const results = {
    summary: { overview: 'Matter has mass. Industrial emissions are outside.', keyPoints: ['Atoms have protons.', 'Deforestation is outside.'], mustRemember: 'Energy is conserved in every system.' },
    fitb: { sentences: [{ text: 'Energy is the capacity to change the ___ of matter.', blanks: ['position'] }, { text: 'Hydrothermal ___ are outside.', blanks: ['vents'] }] },
  };
  await checkLooseModes(results, ['summary', 'fitb'], { apiKey: 'x', files: [], check: stub });
  assert.strictEqual(results.summary.overview, 'Matter has mass.');
  assert.deepStrictEqual(results.summary.keyPoints, ['Atoms have protons.']);
  assert.strictEqual(results.fitb.sentences.length, 1);
});
test('unchecked items (time ran out) are all kept', async () => {
  const results = { summary: { overview: 'An outside sentence that was never checked.', keyPoints: [] } };
  const rep = await checkLooseModes(results, ['summary'], { apiKey: 'x', files: [], check: async ({ claims }) => claims.map(() => '?') });
  assert.strictEqual(results.summary.overview, 'An outside sentence that was never checked.');
  assert.strictEqual(rep.summary.unchecked, 1);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log('  ✓ ' + name); pass++; }
    catch (e) { console.log('  ✗ ' + name + '\n      ' + e.message); fail++; }
  }
  console.log('\n' + (fail ? '✗ FAILED' : '✓ PASSED') + ' — ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
