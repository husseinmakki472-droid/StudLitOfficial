// Deterministic tests for the parts of the grounded pipeline that involve no
// model call: page splitting, chunking, line splitting and the coverage rule.
// Run: node tests/grounded.test.js
const assert = require('assert');
const g = require('../netlify/functions/lib/grounded');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + e.message); fail++; }
}

console.log('\n── toPages ─────────────────────────────────────────────────');
test('splits on [Page N] markers and keeps the numbers', () => {
  const p = g.toPages([{ name: 'a.pdf', textContent: '[Page 1]\nAtoms.\n\n[Page 2]\nIsotopes.' }]);
  assert.deepStrictEqual(p.map(x => [x.id, x.label, x.text]), [['p1', 'p. 1', 'Atoms.'], ['p2', 'p. 2', 'Isotopes.']]);
});
test('slides are labelled as slides', () => {
  const p = g.toPages([{ name: 'd.pptx', textContent: '[Slide 3]\nTitle\nBullet' }]);
  assert.strictEqual(p[0].id, 's3'); assert.strictEqual(p[0].label, 'Slide 3');
});
test('a page keeps its diagram reading', () => {
  const p = g.toPages([{ name: 'a.pdf', textContent: '[Page 48]\nEarthquakes – Canada and USA\nFrom the page image: Map 1: Canada…' }]);
  assert.ok(/From the page image: Map 1/.test(p[0].text));
});
test('an empty page is kept so it can be reported, not dropped', () => {
  const p = g.toPages([{ name: 'a.pdf', textContent: '[Page 1]\n\n[Page 2]\nText here.' }]);
  assert.strictEqual(p.length, 2); assert.strictEqual(p[0].text, '');
});
test('text with no markers becomes numbered parts', () => {
  const para = 'Sentence about cells. '.repeat(60);
  const p = g.toPages([{ name: 'n.txt', textContent: para + '\n\n' + para + '\n\n' + para }]);
  assert.ok(p.length >= 2, 'expected several parts, got ' + p.length);
  assert.ok(p.every((x, i) => x.id === 'pt' + (i + 1)));
});
test('one giant paragraph is split on sentences, not left whole', () => {
  const p = g.toPages([{ name: 'n.txt', textContent: 'Mitochondria make ATP. '.repeat(600) }]);
  assert.ok(p.length >= 3 && p.every(x => x.text.length <= 3100), p.map(x => x.text.length).join(','));
});
test('several files get distinct ids and file-named labels', () => {
  const p = g.toPages([{ name: 'a.pdf', textContent: '[Page 1]\nA' }, { name: 'b.pdf', textContent: '[Page 1]\nB' }]);
  assert.deepStrictEqual(p.map(x => x.id), ['f1-p1', 'f2-p1']);
  assert.deepStrictEqual(p.map(x => x.label), ['a.pdf · p. 1', 'b.pdf · p. 1']);
});
test('a marker inside a sentence is not mistaken for a page break', () => {
  const p = g.toPages([{ name: 'a.pdf', textContent: '[Page 1]\nSee [Page 9] of the reader.' }]);
  assert.strictEqual(p.length, 1); assert.ok(p[0].text.includes('[Page 9]'));
});

console.log('\n── chunkPages ──────────────────────────────────────────────');
test('never splits a page across chunks, and keeps order', () => {
  const pages = Array.from({ length: 10 }, (_, i) => ({ id: 'p' + (i + 1), text: 'x'.repeat(1800) }));
  const ch = g.chunkPages(pages, 5000);
  assert.deepStrictEqual([].concat(...ch).map(p => p.id), pages.map(p => p.id));
  assert.ok(ch.every(c => c.reduce((n, p) => n + p.text.length, 0) <= 5000 || c.length === 1));
});
test('a page bigger than the budget still gets its own chunk', () => {
  const ch = g.chunkPages([{ id: 'p1', text: 'x'.repeat(9000) }, { id: 'p2', text: 'y' }], 5000);
  assert.strictEqual(ch.length, 2);
});

console.log('\n── fragmentsOf (line-by-line completeness check) ───────────');
test('splits slide bullets exported as Wingdings glyphs (U+F075)', () => {
  const f = g.fragmentsOf('Natural Hazards  Living in areas prone to hazards, such as floodplains  Damming or diking rivers');
  assert.deepStrictEqual(f, ['Natural Hazards', 'Living in areas prone to hazards, such as floodplains', 'Damming or diking rivers']);
});
test('splits ordinary bullets and sentences', () => {
  const f = g.fragmentsOf('• Protons are positive. Neutrons have no charge.\n- Electrons orbit the nucleus');
  assert.deepStrictEqual(f, ['Protons are positive.', 'Neutrons have no charge.', 'Electrons orbit the nucleus']);
});
test('content words ignore filler and keep the terms', () => {
  assert.deepStrictEqual(g.contentWords('Living in areas prone to hazards, such as floodplains'), ['liv', 'area', 'prone', 'hazard', 'floodplain']);
});

console.log('\n── coveredBy (the coverage rule) ───────────────────────────');
const item = t => ({ ids: [], norm: g.norm(t) });
const tambora = { id: 'C9', name: 'Tambora', statement: 'Tambora in 1815 cooled global temperature by 0.4 to 0.7 C.', keywords: ['Tambora', '1815'] };
test('covered when one item mentions every keyword', () => {
  assert.ok(g.coveredBy(tambora, [item('Mount Tambora erupted in 1815 and cooled the planet')]));
});
test('not covered when the keywords are split across items', () => {
  assert.ok(!g.coveredBy(tambora, [item('Tambora was a volcano'), item('In 1815 something happened')]));
});
test('a card about one table row does not cover another', () => {
  const chile = { id: 'C2', name: 'Chile 2010', statement: 'Maule, Chile 2010: 500 deaths, magnitude 8.8.', keywords: ['Chile', '8.8'] };
  assert.ok(!g.coveredBy(chile, [item('Haiti 2010 had 236,000 deaths at magnitude 7.0')]));
});
test('a keyword not in the statement is ignored (never a permanent false gap)', () => {
  const c = { id: 'C1', name: 'Oil spill', statement: 'It is best to prevent release in the first place.', keywords: ['prevention message', 'prevent'] };
  assert.ok(g.coveredBy(c, [item('Best practice: prevent release in the first place')]));
});
test('subscript digits are normalised (CO₂ = CO2)', () => {
  const c = { id: 'C5', name: 'Photosynthesis', statement: 'Uses CO2 and H2O.', keywords: ['CO2'] };
  assert.ok(g.coveredBy(c, [item('Plants take in CO₂ from the air')]));
});
test('translated output is matched by id, not by English words', () => {
  const c = { id: 'C7', name: 'Cristae', statement: 'The folds are called cristae.', keywords: ['cristae'] };
  assert.ok(g.coveredBy(c, [{ ids: ['C7'], norm: g.norm('Los pliegues se llaman crestas') }], true));
  assert.ok(!g.coveredBy(c, [{ ids: ['C8'], norm: g.norm('Los pliegues se llaman crestas') }], true));
});

console.log(`\n${fail ? '✗ FAILED' : '✓ PASSED'} — ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
