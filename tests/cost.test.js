// Cost metering and the saved file map. The model is replaced by a fake
// fetch, so this runs offline and spends nothing.
// Run: node tests/cost.test.js
const assert = require('assert');
const g = require('../netlify/functions/lib/grounded');

let pass = 0, fail = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

console.log('\n── cost metering ───────────────────────────────────────────');
test('gpt-4o-mini and gpt-4o are priced per million tokens', () => {
  assert.strictEqual(Math.round(g.usageCost('gpt-4o-mini', { prompt_tokens: 1e6, completion_tokens: 1e6 }) * 100) / 100, 0.75);
  assert.strictEqual(Math.round(g.usageCost('gpt-4o', { prompt_tokens: 1e6, completion_tokens: 1e6 }) * 100) / 100, 12.5);
});
test('input OpenAI served from its cache is billed at half price', () => {
  const full = g.usageCost('gpt-4o', { prompt_tokens: 10000, completion_tokens: 0 });
  const half = g.usageCost('gpt-4o', { prompt_tokens: 10000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 10000 } });
  assert.ok(Math.abs(half - full / 2) < 1e-9);
});
test('dated model names are priced like their family', () => {
  assert.ok(g.usageCost('gpt-4o-2024-08-06', { prompt_tokens: 1000, completion_tokens: 0 }) > 0);
});
test('the meter splits cost by what each call was for', () => {
  const m = g.makeMeter();
  m.add('map', 'gpt-4o-mini', { prompt_tokens: 1000, completion_tokens: 500 });
  m.add('map', 'gpt-4o-mini', { prompt_tokens: 1000, completion_tokens: 500 });
  m.add('tutor', 'gpt-4o', { prompt_tokens: 2000, completion_tokens: 3000 });
  const s = m.summary();
  assert.strictEqual(s.calls, 3);
  assert.strictEqual(s.by.map.calls, 2);
  assert.ok(s.by.tutor.cost > s.by.map.cost);
  assert.ok(Math.abs(s.total - (s.by.map.cost + s.by.tutor.cost)) < 0.0002);
});

console.log('\n── saved map ───────────────────────────────────────────────');
test('the key follows the file: same text same key, any change a new one', () => {
  const a = g.mapKeyFor([{ name: 'a.pdf', textContent: '[Page 1]\nAtoms.' }], []);
  assert.strictEqual(a, g.mapKeyFor([{ name: 'renamed.pdf', textContent: '[Page 1]\nAtoms.' }], []));
  assert.notStrictEqual(a, g.mapKeyFor([{ name: 'a.pdf', textContent: '[Page 1]\nAtoms!' }], []));
  assert.notStrictEqual(a, g.mapKeyFor([{ name: 'a.pdf', textContent: '[Page 1]\nAtoms.' }], [{ type: 'image_url', image_url: { url: 'data:x' } }]));
});

// A fake OpenAI: answers each kind of call from the system prompt.
function fakeOpenAI(log) {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    const sys = body.messages[0].content;
    const user = String(body.messages[1].content);
    let out;
    if (/inventory of everything a student must learn/.test(sys)) {
      log.push('map');
      out = { sections: [{ heading: 'Atoms', items: [
        { name: 'Atom', kind: 'definition', statement: 'Atoms are the smallest units of matter that keep an element\'s properties.', keywords: ['smallest units'], importance: 'core', page: 'p1' },
        { name: 'Isotopes', kind: 'definition', statement: 'Isotopes are atoms of one element with different numbers of neutrons.', keywords: ['isotopes', 'neutrons'], importance: 'core', page: 'p2' },
      ] }] };
    } else if (/You check study material/.test(sys)) {
      log.push('check');
      const n = (user.match(/^\d+\. /gm) || []).length;
      out = { v: Array.from({ length: n }, (_, i) => ({ i: i + 1, v: 'S' })) };
    } else if (/study notes/.test(sys)) {
      log.push('notes');
      out = { sections: [{ heading: 'Atoms', pages: ['p1', 'p2'], conceptIds: ['C1', 'C2'], overview: 'Atoms are the smallest units of matter.',
        content: 'Atoms are the smallest units of matter that keep an element\'s properties. Isotopes are atoms of one element with different numbers of neutrons.',
        bullets: [], keyTerms: [], examples: [], applications: [], causeEffect: '', keyTakeaway: '', beyondSource: [] }] };
    } else {
      log.push('other');
      out = {};
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 2000, completion_tokens: 800 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('a second run on the same file reuses the map: no mapping calls, same notes, lower cost', async () => {
  const saved = new Map();
  const mapCache = { get: async k => saved.get(k) || null, set: async (k, v) => { saved.set(k, JSON.parse(JSON.stringify(v))); } };
  const files = [{ name: 'ch2.pdf', textContent: '[Page 1]\nAtoms are the smallest units of matter that keep an element\'s properties.\n\n[Page 2]\nIsotopes are atoms of one element with different numbers of neutrons.' }];
  const realFetch = global.fetch;
  try {
    const log1 = [];
    global.fetch = fakeOpenAI(log1);
    const m1 = g.makeMeter();
    const r1 = await g.runGrounded({ files, modes: ['notes'], apiKey: 'k', meter: m1, mapCache });
    assert.ok(log1.includes('map'), 'first run maps the file');
    assert.strictEqual(saved.size, 1, 'and saves the map');
    assert.strictEqual(r1.coverage.mapReused, false);

    const log2 = [];
    global.fetch = fakeOpenAI(log2);
    const m2 = g.makeMeter();
    const r2 = await g.runGrounded({ files, modes: ['notes'], apiKey: 'k', meter: m2, mapCache });
    assert.ok(!log2.includes('map'), 'second run does not map again');
    assert.strictEqual(r2.coverage.mapReused, true);
    assert.strictEqual(r2.coverage.concepts, r1.coverage.concepts);
    assert.deepStrictEqual(r2.results.notes, r1.results.notes);
    assert.strictEqual(r2.coverage.modes.notes.pct, r1.coverage.modes.notes.pct);
    assert.ok(!m2.summary().by.map, 'no cost recorded for mapping');
    assert.ok(m2.summary().total < m1.summary().total, 'cheaper: ' + m2.summary().total + ' < ' + m1.summary().total);
  } finally { global.fetch = realFetch; }
});

test('a map is not saved when part of the mapping failed', async () => {
  const saved = new Map();
  const mapCache = { get: async k => saved.get(k) || null, set: async (k, v) => { saved.set(k, v); } };
  const files = [{ name: 'x.pdf', textContent: '[Page 1]\nAtoms are the smallest units of matter that keep an element\'s properties.' }];
  const realFetch = global.fetch;
  try {
    const ok = fakeOpenAI([]);
    global.fetch = async (url, opts) => {
      const sys = JSON.parse(opts.body).messages[0].content;
      if (/inventory of everything/.test(sys)) return new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400 });
      return ok(url, opts);
    };
    await g.runGrounded({ files, modes: ['notes'], apiKey: 'k', mapCache });
    assert.strictEqual(saved.size, 0);
  } finally { global.fetch = realFetch; }
});

test('a broken saved map is ignored, not trusted', async () => {
  const files = [{ name: 'x.pdf', textContent: '[Page 1]\nAtoms are the smallest units of matter that keep an element\'s properties.\n\n[Page 2]\nIsotopes are atoms of one element with different numbers of neutrons.' }];
  const key = g.mapKeyFor(files, []);
  const mapCache = { get: async k => (k === key ? { v: g.MAP_VERSION, at: Date.now(), pages: 'nope' } : null), set: async () => {} };
  const realFetch = global.fetch;
  try {
    const log = [];
    global.fetch = fakeOpenAI(log);
    const r = await g.runGrounded({ files, modes: ['notes'], apiKey: 'k', mapCache });
    assert.ok(log.includes('map'));
    assert.strictEqual(r.coverage.mapReused, false);
  } finally { global.fetch = realFetch; }
});

console.log('\n── line audit (rescueMissedLines) ─────────────────────────');
test('a whole example slide the map skipped is added word for word', () => {
  const pages = g.toPages([{ name: 'd.pptx', textContent: '[Slide 7]\nPassenger pigeons were hunted to extinction by 1914.\n\n[Slide 8]\nBobolink\nBreeding pairs of bobolink in Ontario declined from 400 000 in 2005 to just 285 000 in 2010 Fig. 29.1\nSpeaker notes: Figure 28.1: Bobolink\n\n[Slide 9]\nCaptive breeding helps small populations.' }]);
  const concepts = [
    { page: 's7', name: 'Passenger pigeon', statement: 'Passenger pigeons were hunted to extinction by 1914.' },
    { page: 's9', name: 'Captive breeding', statement: 'Captive breeding helps small populations.' },
  ];
  const r = g.rescueMissedLines(pages, concepts, null);
  assert.strictEqual(r.length, 1, JSON.stringify(r));
  assert.strictEqual(r[0].page, 's8');
  assert.ok(/400 000 in 2005 to just 285 000 in 2010/.test(r[0].statement));
});
test('lines already in the map, captions, image readings and questions are not added', () => {
  const pages = g.toPages([{ name: 'd.pptx', textContent: '[Slide 1]\nAtoms are the smallest units of matter with element properties.\nFigure 2.3: an atom drawn to scale with labels\nHow does habitat fragmentation change predator movement?\nFrom the slide image: DETROIT ZOO | DALLAS ZOO captive breeding enclosure photo with keepers\nSpeaker notes: Atoms are the smallest units of matter.' }]);
  const concepts = [{ page: 's1', name: 'Atom', statement: 'Atoms are the smallest units of matter that keep element properties.' }];
  assert.deepStrictEqual(g.rescueMissedLines(pages, concepts, null), []);
});
test('a pass that failed on a page is not second-guessed line by line', () => {
  const pages = g.toPages([{ name: 'd.pptx', textContent: '[Slide 1]\nBreeding pairs of bobolink in Ontario declined sharply over five years.' }]);
  assert.deepStrictEqual(g.rescueMissedLines(pages, [], new Set()), []);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log('  ✓ ' + name); pass++; }
    catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); fail++; }
  }
  console.log('\n' + (fail ? '✗ FAILED' : '✓ PASSED') + ' — ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
