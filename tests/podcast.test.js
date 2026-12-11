// A long lecture is split into sections in page order and every part of the
// episode is written from its own section, so the episode covers the whole
// lecture instead of only its opening pages.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
const mem = new Map();
const store = { async get(k, o) { if (!mem.has(k)) return null; const v = mem.get(k); return o && o.type === 'json' ? JSON.parse(v) : v; },
  async set(k, v) { mem.set(k, v); }, async setJSON(k, v) { mem.set(k, JSON.stringify(v)); }, async delete(k) { mem.delete(k); } };
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return store; } } };
require.cache[require.resolve(fn('lib/auth'))] = { exports: { requirePlan: async () => ({ ok: true, user: { id: 'u1' } }), refund: async () => true, podcastUsage: async () => ({ used: 0, limit: 20 }), recordPodcast: async () => true } };
require.cache[require.resolve(fn('lib/guard'))] = { exports: { guard: (e) => ({ headers: {}, body: JSON.parse(e.body) }) } };
process.env.OPENAI_API_KEY = 'test';

// Lecture text: a real long one if present, else a made-up 120-page one.
let lecture = '';
const real = '/tmp/ch2/paged.txt';
if (fs.existsSync(real)) lecture = fs.readFileSync(real, 'utf8');
else for (let i = 1; i <= 120; i++) lecture += '[Page ' + i + ']\nTopic ' + i + ' explains idea number ' + i + ' in detail. '.repeat(20) + '\n';

const calls = [];
global.fetch = async (url, opts) => {
  if (url.includes('audio/speech')) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(10) };
  const body = JSON.parse(opts.body);
  const user = body.messages[1].content;
  calls.push(user);
  let content;
  if (/Return EXACTLY|EPISODE PLAN/.test(user) === false || /Return EXACTLY/.test(user)) {
    const n = Number((/Return EXACTLY (\d+) parts/.exec(user) || [])[1] || 3);
    content = { title: 'Ep', parts: Array.from({ length: n }, (_, i) => ({ heading: 'H' + (i + 1), points: [] })) };
  } else {
    content = { lines: [{ speaker: 'Alex', text: 'Talking about this part of the lecture now.' }, { speaker: 'Jordan', text: 'Right, and it connects to the big ideas.' }] };
  }
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }) };
};

const { handler, splitSections } = require(fn('podcast-background'));
(async () => {
  // splitting: in order, at page breaks, nothing lost
  const parts = splitSections(lecture, 6);
  assert.strictEqual(parts.length, 6);
  assert.ok(parts.slice(1).every((p) => /^\[(Page|Slide) \d+\]/.test(p)), 'sections start at a page break');
  const joined = parts.join('').replace(/\s+/g, '');
  assert.strictEqual(joined, lecture.replace(/\s+/g, ''), 'no text lost or repeated');

  console.log = () => {};
  await handler({ body: JSON.stringify({ requestId: 'sl_testpod0001', topic: 'Chapter 2', context: lecture }), headers: {} });
  const result = JSON.parse(mem.get('sl_testpod0001') || '{}');
  assert.strictEqual(result.status, 'done', 'episode finished: ' + (result.error || ''));
  const writes = calls.filter((c) => /WRITE PART/.test(c));
  const n = writes.length;
  assert.ok(n >= 3 && n <= 8, 'one write per section, got ' + n);
  // every write gets a different stretch, and the last one reaches the end of the lecture
  const firstPages = writes.map((w) => Number((/\[Page (\d+)\]/.exec(w) || [])[1] || 0));
  assert.strictEqual(new Set(firstPages).size, n, 'each part has its own section');
  const lastPage = Number((lecture.match(/\[Page (\d+)\]/g) || []).pop().replace(/\D/g, ''));
  assert.ok(writes[n - 1].includes('[Page ' + lastPage + ']'), 'last part reaches the last page');
  // Measured in pages, not characters: each part's prompt also carries the
  // instructions and its section's slide titles, which on a short test lecture
  // is a large share of the length without being any of the lecture.
  const pageCount = (t) => (t.match(/\[Page \d+\]/g) || []).length;
  assert.ok(writes.every((w) => pageCount(w) < lastPage / 2), 'parts do not each get the whole lecture');
  assert.ok(/recap/i.test(writes[n - 1]), 'last part ends with a recap');
  process.stdout.write('podcast: all passed (' + n + ' sections, last page ' + lastPage + ')\n');
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });

// Skipped-slide check: biomes must be flagged when the script never says them,
// generic words like "Earth" don't count, and dates are never flagged.
{
  const { missedTitles } = require('../netlify/functions/podcast-background.js');
  const lines = [{ speaker: 'Alex', text: 'Primary succession starts on bare rock on Earth, with lichens.' }];
  const m = missedTitles(["Earth's Biomes", '1) Tundra', 'Primary succession', 'September 25, 2023', 'Image 1'], lines);
  if (m.join('|') !== "Earth's Biomes|1) Tundra") throw new Error('missedTitles wrong: ' + m.join('|'));
  const ok = missedTitles(["Earth's Biomes"], [{ speaker: 'Jordan', text: 'There are ten major terrestrial biomes.' }]);
  if (ok.length) throw new Error('biomes said but still flagged');
  process.stdout.write('podcast missedTitles ok\n');
}

// Repeat filter: extra lines that re-say the part are dropped, new topics kept
// (real lines from a live Chapter 2 episode).
{
  const { dropRepeats } = require('../netlify/functions/podcast-background.js');
  const said = [
    { speaker: 'Alex', text: 'Exactly! And it can happen within a species, called intraspecific competition, or between different species, which is interspecific competition.' },
    { speaker: 'Jordan', text: 'Totally! We have the fundamental niche, which is the idealized role, and the realized niche, which is the actual role the organism occupies.' },
    { speaker: 'Alex', text: 'Primary succession happens in areas with no soil, like bare rock. Pioneer species, like lichens, are the first to colonize.' },
  ];
  const extra = [
    { speaker: 'Jordan', text: 'Right! There\'s intraspecific competition within a species and interspecific competition between different species.' },
    { speaker: 'Alex', text: 'Yes! The fundamental niche is the ideal space, while the realized niche is what the organism actually occupies.' },
    { speaker: 'Alex', text: 'Oh, and we should mention the tundra. It has minimal precipitation, almost as dry as a desert.' },
    { speaker: 'Jordan', text: 'Then there are temperate grasslands, with fertile soils and few trees, and the savannah, grassland dotted with trees.' },
  ];
  const kept = dropRepeats(extra, said).map((l) => l.text.slice(0, 20));
  if (kept.length !== 2 || !/tundra/.test(kept[0] + extra[2].text) || !/grasslands/.test(extra[3].text)) throw new Error('dropRepeats wrong: ' + JSON.stringify(kept));
  process.stdout.write('podcast dropRepeats ok\n');
}

// Extra lines keep the hosts alternating and land before the recap in the last part.
{
  const { insertExtra } = require('../netlify/functions/podcast-background.js');
  const L = (s, t) => ({ speaker: s, text: t });
  const out = [L('Alex', 'Experiments test predictions.'), L('Jordan', 'Then data is collected.'), L('Alex', 'To recap, we covered the method.'), L('Jordan', 'Thanks for studying!')];
  const r = insertExtra(out, [L('Alex', 'Oh, and sustainability matters.'), L('Alex', 'The triple bottom line too.')], true);
  const sp = r.map((l) => l.speaker).join(',');
  if (sp !== 'Alex,Jordan,Alex,Jordan,Alex,Jordan') throw new Error('speakers: ' + sp);
  if (!/recap/.test(r[4].text)) throw new Error('extra not before recap');
  const mid = insertExtra([L('Jordan', 'Plates move.')], [L('Jordan', 'Boundaries differ.')], false);
  if (mid[1].speaker !== 'Alex') throw new Error('middle part speaker');
  process.stdout.write('podcast insertExtra ok\n');
}
