// Saved page readings: the second read of the same page image skips the AI.
const assert = require('assert');
const path = require('path');
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
const mem = new Map();
const st = { async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; }, async setJSON(k, v) { mem.set(k, JSON.stringify(v)); } };
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return st; } } };
require.cache[require.resolve(fn('lib/auth'))] = { exports: { requirePlan: async () => ({ ok: true }) } };
require.cache[require.resolve(fn('lib/guard'))] = { exports: { guard: (e) => ({ headers: {}, body: JSON.parse(e.body) }) } };
process.env.OPENAI_API_KEY = 'x';
let calls = 0;
global.fetch = async (url, opts) => {
  calls++;
  const body = JSON.parse(opts.body);
  const ns = body.messages[1].content.filter((c) => c.type === 'text').map((c) => +c.text.match(/Page (\d+)/)[1]);
  return { ok: true, json: async () => ({ usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [{ message: { content: JSON.stringify({ pages: ns.map((n) => ({ n, text: 'read ' + n })) }) } }] }) };
};
const { handler } = require(fn('read-pages'));
const run = async (pages) => JSON.parse((await handler({ body: JSON.stringify({ pages }), headers: {} })).body);
(async () => {
  const A = { n: 1, data: 'QUFBQQ==' }, B = { n: 2, data: 'QkJCQg==' };
  let r = await run([A, B]);
  assert.strictEqual(calls, 1); assert.strictEqual(r.pages.length, 2);
  r = await run([A, B]);
  assert.strictEqual(calls, 1, 'second read of same pages must not call the AI');
  assert.strictEqual(r.cost, 0); assert.deepStrictEqual(r.pages.map((p) => p.text).sort(), ['read 1', 'read 2']);
  r = await run([A, { n: 3, data: 'Q0NDQw==' }]);
  assert.strictEqual(calls, 2); assert.strictEqual(r.pages.length, 2); assert.strictEqual(r.cached, 1);
  console.log('read-cache: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
