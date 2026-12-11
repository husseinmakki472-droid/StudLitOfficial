// Textbook-style notes: slides grouped into topics, each topic one section
// that opens with a checked explanation and keeps every original point.
// Offline: the model is a fake fetch. Run: node tests/textbook-notes.test.js
const assert = require('assert');
const g = require('../netlify/functions/lib/grounded');
const PAGES = 12;
const WORDS = ['Kinetic energy is the energy of motion.', 'Potential energy is stored energy of position.', 'The first law says energy is conserved.', 'The second law says transformations lose heat.', 'Entropy measures unavailable energy.', 'Photosynthesis stores solar energy in sugars.',
  'Atoms contain protons, neutrons and electrons.', 'Isotopes differ in neutron number.', 'Ions form when atoms gain or lose electrons.', 'Covalent bonds share electrons.', 'Ionic bonds join oppositely charged ions.', 'Polymers are chains of monomers.'];
const rows = WORDS.map((w, i) => ({ name: w.split(' ').slice(0, 2).join(' '), kind: 'definition', statement: w, keywords: [w.split(' ')[0]], importance: 'core', page: 'p' + (i + 1) }));
global.fetch = async (url, opts) => {
  const b = JSON.parse(opts.body), sys = b.messages[0].content, user = String(b.messages[1].content);
  let out = {};
  if (/inventory of everything/.test(sys)) out = { sections: rows.map(r => ({ heading: r.name, items: [r] })) };
  else if (/You check study material/.test(sys)) {
    const lines = user.split('\n').filter(l => /^\d+\. /.test(l));
    out = { v: lines.map((l, i) => ({ i: i + 1, v: /invented claim/.test(l) ? 'N' : 'S' })) };
  } else if (/organise study notes into topics/.test(sys)) out = { topics: [{ title: 'Energy', start: 0 }, { title: 'Matter', start: 6 }] };
  else if (/textbook explanation/.test(sys)) out = { paragraphs: ['Energy and matter connect through these facts. This is an invented claim about rockets.', 'Each fact leads to the next one.'] };
  else if (/study notes a student/.test(sys)) {
    const lines = user.split('INVENTORY')[1].split('\n').filter(l => /^C\d+ /.test(l));
    out = { sections: lines.map(l => ({ heading: l.split(') ')[1].split(':')[0], pages: [l.match(/\[(p\d+)\]/)[1]], conceptIds: [l.match(/^(C\d+)/)[1]], overview: '', content: '', bullets: ['**Point**: ' + l.split(': ').slice(1).join(': ')] })) };
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
};
(async () => {
  const text = rows.map((r, i) => '[Page ' + (i + 1) + ']\n' + r.statement).join('\n\n');
  const r = await g.runGrounded({ files: [{ name: 'c.pdf', textContent: text }], modes: ['notes'], apiKey: 'k' });
  const secs = r.results.notes.sections;
  assert.deepStrictEqual(secs.map(s => s.heading), ['Energy', 'Matter'], secs.map(s => s.heading).join(','));
  assert.ok(/Energy and matter connect/.test(secs[0].content), secs[0].content);
  assert.ok(!/invented claim/.test(JSON.stringify(secs)), 'unsupported sentence removed');
  const allText = JSON.stringify(secs);
  rows.forEach(x => assert.ok(allText.includes(x.statement), 'kept: ' + x.statement));
  assert.strictEqual(r.coverage.modes.notes.pct, 100);
  console.log('textbook-notes: all passed');
})().catch(e => { console.error(e); process.exit(1); });
