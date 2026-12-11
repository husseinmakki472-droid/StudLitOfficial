// Course logistics stay out of flashcards and the quiz, land in one compact
// Course info box at the end of the notes, and notes lose filler, repeats and
// name-list junk. The model is a fake fetch: offline, costs nothing.
// Run: node tests/logistics.test.js
const assert = require('assert');
const g = require('../netlify/functions/lib/grounded');
let pass = 0, fail = 0; const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const CONTENT = [
  ['Ecology', 'definition', 'Ecology is the study of the relationships of organisms and their environment.', ['ecology'], 'core', 'p1', 'Definition of Ecology'],
  ['Natural history', 'definition', 'Natural history is the descriptive study of organisms in their wild habitats.', ['natural history'], 'core', 'p1', 'Definition of Ecology'],
  ['Mutualism', 'definition', 'Mutualism is an interaction in which both species benefit.', ['mutualism'], 'core', 'p2', 'A symbiosis in Costa Rica'],
  ['Acacia ant', 'fact', 'The acacia ant receives food and lodging from the bullhorn acacia.', ['acacia ant'], 'core', 'p2', 'A symbiosis in Costa Rica'],
  ['Ecosystem', 'definition', 'The fundamental unit in ecology is the ecosystem, which includes abiotic and biotic components.', ['ecosystem'], 'core', 'p3', 'Fundamental Unit'],
  ['Productivity', 'definition', 'Productivity is the rate of increase in biomass.', ['productivity'], 'supporting', 'p3', 'Ecosystem Function'],
  ['Hypothesis testing', 'process', 'Ecologists propose testable hypotheses and follow the scientific method.', ['hypotheses'], 'core', 'p4', 'Hypothesis Testing'],
];
const ADMIN = [
  ['Term tests', 'fact', 'Term tests are on Thursday, October 8, and Tuesday, November 17.', ['October 8'], 'supporting', 'p5', 'Course Information'],
  ['Email', 'fact', "Candy Donaldson's email is candy@uwindsor.ca.", ['candy@uwindsor.ca'], 'supporting', 'p5', 'Course Information'],
  ['GA 1', 'fact', 'The list includes Madison Bygrove.', ['Madison Bygrove'], 'detail', 'p6', 'Graduate Assistants'],
  ['GA 2', 'fact', 'The list includes Cam Chevalier.', ['Cam Chevalier'], 'detail', 'p6', 'Graduate Assistants'],
  ['Lab weight', 'fact', 'Lab activities are worth 30% of your final grade in Ecology.', ['30%'], 'supporting', 'p6', 'Laboratory Outline'],
];
const item = ([name, kind, statement, keywords, importance, page]) => ({ name, kind, statement, keywords, importance, page });

function fakeOpenAI(log, { inventory, notesFiller = true }) {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    const sys = body.messages[0].content, user = String(body.messages[1].content);
    let out = {};
    const ids = Array.from(new Set((user.match(/\bC\d+\b/g) || [])));
    if (/inventory of everything a student must learn/.test(sys)) {
      log.push({ tag: 'map' });
      const bySec = new Map();
      inventory.forEach(r => { if (!bySec.has(r[6])) bySec.set(r[6], []); bySec.get(r[6]).push(item(r)); });
      out = { sections: Array.from(bySec, ([heading, items]) => ({ heading, items })) };
    } else if (/You check study material/.test(sys)) {
      const n = (user.match(/^\d+\. /gm) || []).length;
      out = { v: Array.from({ length: n }, (_, i) => ({ i: i + 1, v: 'S' })) };
    } else if (/study notes a student/.test(sys)) {
      log.push({ tag: 'notes', user });
      const lines = user.split('INVENTORY')[1].split('\n').filter(l => /^C\d+ /.test(l));
      out = { sections: lines.map((l, i) => {
        const id = l.match(/^(C\d+)/)[1], page = l.match(/\[(p\d+)\]/)[1], st = l.split(': ').slice(1).join(': ');
        return { heading: 'Part ' + i, pages: [page], conceptIds: [id],
          overview: notesFiller ? 'This section provides details about part ' + i + '.' : st,
          content: (notesFiller ? 'This section outlines the key ideas. ' : '') + 'Lab activities are worth 30% of your final grade in Ecology.',
          bullets: ['**Point**: ' + st, '**Repeat**: Ecology is the study of the relationships of organisms and their environment.'],
          keyTerms: [], examples: [], applications: [], causeEffect: '', keyTakeaway: '', beyondSource: [] };
      }) };
    } else if (/flashcards that each test/.test(sys)) {
      log.push({ tag: 'flashcards', user });
      out = { cards: ids.map(id => ({ front: 'What does item ' + id + ' say?', back: 'It says the thing about ' + id + '.', conceptIds: [id], page: 'p1' })) };
    } else if (/multiple-choice questions/.test(sys)) {
      log.push({ tag: 'quiz', user });
      out = { questions: ids.map(id => ({ question: 'Which is true of ' + id + '?', options: ['A) one', 'B) two', 'C) three', 'D) four'], correct: 0, explanation: 'Because.', conceptIds: [id], page: 'p1' })) };
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}
const fileOf = rows => [{ name: 'lecture.pdf', textContent: Array.from(new Set(rows.map(r => r[5]))).map(p => '[Page ' + p.slice(1) + ']\n' + rows.filter(r => r[5] === p).map(r => r[2]).join('\n')).join('\n\n') }];
async function run(rows, opts = {}) {
  const log = []; const real = global.fetch;
  global.fetch = fakeOpenAI(log, Object.assign({ inventory: rows }, opts));
  try { const r = await g.runGrounded({ files: fileOf(rows), modes: ['notes', 'flashcards', 'quiz'], apiKey: 'k' }); return { r, log }; }
  finally { global.fetch = real; }
}

test('logistics never reach the flashcard or quiz writers', async () => {
  const { log } = await run(CONTENT.concat(ADMIN));
  const writers = log.filter(x => x.tag === 'flashcards' || x.tag === 'quiz');
  assert.ok(writers.length, 'cards and quiz were written');
  writers.forEach(x => assert.ok(!/October 8|candy@|Madison|30% of your final grade/.test(x.user), x.tag + ' saw logistics'));
});
test('notes end with one Course info box holding every logistics line, names joined', async () => {
  const { r } = await run(CONTENT.concat(ADMIN));
  const secs = r.results.notes.sections, last = secs[secs.length - 1];
  assert.strictEqual(last.heading, 'Course info');
  assert.strictEqual(secs.filter(s => s.heading === 'Course info').length, 1);
  const txt = last.bullets.join(' | ');
  assert.ok(/October 8/.test(txt) && /candy@uwindsor\.ca/.test(txt), txt);
  assert.ok(/Names listed: Madison Bygrove, Cam Chevalier\./.test(txt), txt);
  assert.ok(!/The list includes/.test(JSON.stringify(secs)));
});
test('no "This section…" filler survives anywhere in the notes', async () => {
  const { r } = await run(CONTENT.concat(ADMIN));
  const all = r.results.notes.sections.map(s => [s.overview, s.content].join(' ')).join(' ');
  assert.ok(!/this section/i.test(all), all.slice(0, 300));
});
test('the same point is kept once across sections', async () => {
  const { r } = await run(CONTENT.concat(ADMIN));
  const all = JSON.stringify(r.results.notes.sections);
  const n = (all.match(/Ecology is the study of the relationships of organisms and their environment/g) || []).length;
  assert.strictEqual(n, 1, 'appears ' + n + ' times');
});
test('coverage counts content only for cards and quiz, everything for notes', async () => {
  const { r } = await run(CONTENT.concat(ADMIN));
  const m = r.coverage.modes;
  assert.strictEqual(m.flashcards.target, CONTENT.filter(x => x[4] === 'core' || x[4] === 'supporting').length);
  assert.strictEqual(m.notes.target, CONTENT.length + ADMIN.length);
  assert.strictEqual(m.notes.pct, 100, JSON.stringify(m.notes.missing));
});
test('a syllabus (nearly all logistics) still gets flashcards about it', async () => {
  const { r } = await run(ADMIN.concat(CONTENT.slice(0, 2)));
  assert.ok(r.results.flashcards.cards.length > 0);
  assert.ok(!r.results.notes.sections.some(s => s.heading === 'Course info'), 'no separate box when it is all logistics');
});
test('biology wording is not mistaken for logistics', () => {
  ['Contact inhibition stops cells dividing when they touch.', 'Environmental policies protect wetlands.', 'Room temperature is about 20 C.', 'Grading of soil particles affects drainage.']
    .forEach(st => assert.ok(!g.isAdminConcept({ name: 'x', statement: st, section: 'Cells' }), st));
  assert.ok(g.isAdminConcept({ name: 'x', statement: 'Office hours are Tuesdays 3:30-4:30.', section: 'Intro' }));
  assert.ok(g.isAdminConcept({ name: 'x', statement: 'Anything', section: 'Laboratory Outline' }));
});

test('vague praise sentences are removed, real ones kept', () => {
  const out = g.stripVague('The Rufous-and-white Wren is a notable species in this course. It eats insects. The acacia ant plays a vital role in mutualism. The ant clears vegetation around the acacia.');
  assert.ok(!/notable|vital role/.test(out), out);
  assert.ok(/eats insects/.test(out) && /clears vegetation/.test(out), out);
});
test('a person on a class list is logistics; a biology list is not', () => {
  assert.ok(g.isAdminConcept({ statement: 'The list includes Madison Bygrove.' }));
  assert.ok(!g.isAdminConcept({ statement: 'The list includes mitochondria.' }));
  assert.ok(g.isAdminConcept({ statement: 'The course is Integrative Biology at the University of Windsor.' }));
});
test('sections with a logistics heading fold into the Course info box, names joined', () => {
  const secs = [{ heading: 'Ecology', bullets: ['**Ecology**: the study of organisms and their environment.'], pages: ['s1'], conceptIds: [] },
    { heading: 'Class List', bullets: ['The list includes Madison Bygrove.', 'The list includes Cam Chevalier.'], pages: ['s9'], conceptIds: [] },
    { heading: 'Classroom Expectations', content: 'Students should raise their hand to ask questions.', bullets: [], pages: ['s10'], conceptIds: [] }];
  const out = g.foldAdminSections(secs);
  assert.deepStrictEqual(out.map(s => s.heading), ['Ecology', 'Course info']);
  const box = out[1].bullets.join(' | ');
  assert.ok(/Names listed: Madison Bygrove, Cam Chevalier\./.test(box) && /raise their hand/.test(box), box);
});
test('thin one-slide sections under one source heading become one section', () => {
  const cb = new Map([['C1', { section: 'A symbiosis in Costa Rica' }], ['C2', { section: 'A symbiosis in Costa Rica' }], ['C3', { section: 'A symbiosis in Costa Rica' }], ['C4', { section: 'Ecosystems' }]]);
  const sec = (h, id, b) => ({ heading: h, conceptIds: [id], pages: ['s' + id.slice(1)], bullets: [b], content: '' });
  const out = g.mergeThinRuns([sec('Wren', 'C1', 'Wren: Thryophilus rufalbus.'), sec('Acacia', 'C2', 'Acacia: Vachellia collinsii.'), sec('Ant', 'C3', 'Ant: Pseudomyrmex ferruginea.'), sec('Ecosystems', 'C4', 'Ecosystem: biotic and abiotic parts.')], cb);
  assert.deepStrictEqual(out.map(s => s.heading), ['A symbiosis in Costa Rica', 'Ecosystems']);
  assert.strictEqual(out[0].bullets.length, 3);
});

test('species slides with different titles merge; nearby short topic sections do not', () => {
  const cb = new Map([['C1', { section: 'Named Examples' }], ['C2', { section: 'Beltian body' }], ['C3', { section: 'White-tailed Deer' }], ['C4', { section: 'Mutualism' }], ['C5', { section: 'Vine Snake' }], ['C6', { section: 'Ecosystems' }], ['C7', { section: 'Ecosystem Function' }], ['C8', { section: 'Levels' }]]);
  const S = (h, id, b, a, z) => ({ heading: h, conceptIds: [id], pages: ['s' + a], bullets: [b], content: '', _o: { a, b: z || a } });
  const out = g.mergeThinRuns([S('Named Examples', 'C1', 'The Rufous-and-white Wren is scientifically named Thryophilus rufalbus.', 4, 12), S('Beltian body', 'C2', 'Beltian bodies are food for ants.', 15),
    S('White-tailed Deer', 'C3', 'The White-tailed Deer is scientifically named Odocoileus virginianus.', 16), S('Mutualism', 'C4', 'Mutualism: both species benefit.', 19),
    S('Vine Snake', 'C5', 'The Vine Snake is scientifically named Oxybelis aeneus.', 22), S('Ecosystems', 'C6', 'Ecosystems include biotic and abiotic parts.', 50),
    S('Ecosystem Function', 'C7', 'Function: productivity, nutrients, energy and water.', 51), S('Levels', 'C8', 'Levels: cells to biosphere.', 52)], cb, s => s._o);
  assert.deepStrictEqual(out.map(s => s.heading), ['Named Examples', 'Ecosystems', 'Ecosystem Function', 'Levels']);
});
test('a fluffy clause is trimmed but the fact in the sentence stays', () => {
  const out = g.stripVague('One species provides food and lodging while another offers protection, showcasing the interconnectedness of species in ecosystems.');
  assert.strictEqual(out, 'One species provides food and lodging while another offers protection.');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log('  ✓ ' + name); pass++; } catch (e) { console.log('  ✗ ' + name + '\n      ' + e.message); fail++; }
  }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
