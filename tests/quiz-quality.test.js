// Problems found by running every mode on a real lecture (Dec 2026):
// a shuffled "Both B and C" answer, reworded repeat questions, and the
// source check deleting a lecture's own misconception.
const assert = require('assert');
const path = require('path');
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
const { balanceAnswers } = require(fn('lib/grounded'));
const { dedupeQuestions, checkLooseModes } = require(fn('study-background'));

// 1. Options that point at other options are never moved.
const cross = [
  { question: 'Which are direct products of the light reactions?', options: ['A) Glucose', 'B) NADPH', 'C) Oxygen', 'D) Both B and C'], correct: 3 },
  { question: 'Which apply?', options: ['A) All of the above', 'B) x', 'C) y', 'D) z'], correct: 0 },
  { question: 'Which pair?', options: ['A) only A or B', 'B) x', 'C) y', 'D) z'], correct: 0 },
];
const before = JSON.stringify(cross.map((q) => q.options));
balanceAnswers(cross);
assert.strictEqual(JSON.stringify(cross.map((q) => q.options)), before, 'cross-referencing options keep their order');
assert.deepStrictEqual(cross.map((q) => q.correct), [3, 0, 0]);

// Ordinary questions are still spread across the letters, and "Vitamin A and C"
// is a normal answer, not a reference to options.
const plain = Array.from({ length: 8 }, (_, i) => ({ question: 'Q' + i + ' about vitamins?', options: ['A) Vitamin A and C', 'B) Iron', 'C) Zinc', 'D) Fiber'], correct: 0 }));
balanceAnswers(plain);
const spread = [0, 0, 0, 0]; plain.forEach((q) => { spread[q.correct]++; assert.strictEqual(q.options[q.correct], ['A', 'B', 'C', 'D'][q.correct] + ') Vitamin A and C'); });
assert.deepStrictEqual(spread, [2, 2, 2, 2], 'answers still balanced');

// 2. Reworded repeats go; different questions with the same short answer stay.
const qs = [
  { question: 'What mnemonic is used to remember the stages of cellular respiration?', options: ['A) Good People Can Oxidize', 'B) x', 'C) y', 'D) z'], correct: 0 },
  { question: 'What is the mnemonic for the stages of cellular respiration provided by Dr. Alvarez?', options: ['A) x', 'B) Good People Can Oxidize', 'C) y', 'D) z'], correct: 1 },
  { question: 'How many ATP are used in the investment phase of glycolysis?', options: ['A) 2 ATP', 'B) 4', 'C) 6', 'D) 8'], correct: 0 },
  { question: 'How many ATP does fermentation of one glucose yield?', options: ['A) 4', 'B) 2 ATP', 'C) 6', 'D) 8'], correct: 1 },
  { question: 'What is the mnemonic for the stages of cellular respiration?', options: ['A) x', 'B) y', 'C) Great People Can Oxidize', 'D) z'], correct: 2 },
];
const kept = dedupeQuestions(qs);
assert.deepStrictEqual(kept.map((q) => qs.indexOf(q)), [0, 2, 3, 4], 'only the reworded repeat is removed');

// 3. The checker is told a misconception is a wrong belief; questions are judged by their answers.
(async () => {
  let seen = [];
  const results = {
    tutor: { sections: [{ heading: 'Krebs', paragraphs: ['The cycle runs in the matrix.'], misconception: 'The citric acid cycle uses oxygen directly.' }], quiz: [] },
    practicetest: { sections: [{ type: 'shortAnswer', questions: [{ question: 'How many ATP does one glucose yield?', sampleAnswer: 'About 30 to 32 ATP.' }] }] },
  };
  const report = await checkLooseModes(results, ['tutor', 'practicetest'], {
    check: async ({ claims }) => { seen = claims.map((c) => c.text); return claims.map(() => 'S'); },
  });
  assert.ok(seen.some((t) => /^MISCONCEPTION \(a belief students wrongly hold\): The citric acid cycle uses oxygen directly\.$/.test(t)), 'misconception labelled');
  assert.ok(!seen.some((t) => /How many ATP does one glucose yield/.test(t)), 'a question with an answer is judged through the answer');
  assert.ok(seen.includes('About 30 to 32 ATP.'), 'answer checked');
  assert.strictEqual(results.tutor.sections[0].misconception, 'The citric acid cycle uses oxygen directly.', 'stored text is unchanged');
  assert.strictEqual(report.tutor.removed, 0);
  console.log('quiz-quality: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
