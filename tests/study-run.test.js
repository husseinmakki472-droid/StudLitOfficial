// Runs the whole study generator once with a fake AI and fake storage, so a
// mistake in the end-of-run steps (saving the result, logging cost) fails
// here instead of on the live site.
const assert = require('assert');
const path = require('path');
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);
const mem = new Map();
const store = {
  async get(k, o) { if (!mem.has(k)) return null; const v = mem.get(k); return o && o.type === 'json' ? JSON.parse(v) : v; },
  async set(k, v) { mem.set(k, v); }, async setJSON(k, v) { mem.set(k, JSON.stringify(v)); }, async delete(k) { mem.delete(k); },
};
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return store; } } };
require.cache[require.resolve(fn('lib/auth'))] = { exports: {
  requirePlan: async () => ({ ok: true, user: { id: 'u-test' }, ent: { isPro: true }, units: 1 }),
  refund: async () => true,
  fileFingerprint: () => null,
  freeFileResult: async () => {},
} };
process.env.OPENAI_API_KEY = 'test';
// A fake OpenAI that answers every call with something usable for its mode.
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body || '{}');
  const text = JSON.stringify(body.messages || '');
  let content = { summary: { overview: 'Matter is conserved.', keyPoints: ['Energy flows'], mustRemember: 'x' } };
  if (/flashcard/i.test(text)) content = { cards: [{ front: 'What is matter?', back: 'Anything with mass that takes up space. (C1, p1)', difficulty: 'easy' }] };
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 1000, completion_tokens: 200 } }) };
};
const logs = [];
const origLog = console.log;
console.log = (...a) => { logs.push(a.join(' ')); };
const { handler } = require(fn('study-background'));
(async () => {
  await handler({ body: JSON.stringify({ requestId: 'sl_testrun0001', topic: 'Matter', modes: ['summary'], files: [{ name: 'x.txt', content: 'Matter is anything with mass. Energy is the capacity to do work.' }] }), headers: {} });
  console.log = origLog;
  const result = JSON.parse(mem.get('sl_testrun0001') || '{}');
  assert.strictEqual(result.status, 'done', 'run finished: ' + (result.error || ''));
  assert.ok(logs.some((l) => l.includes('"study_cost"')), 'cost logged');
  const dayKeys = [...mem.keys()].filter((k) => k.startsWith('cost/'));
  assert.strictEqual(dayKeys.length, 1, 'cost saved to the daily log');
  const day = JSON.parse(mem.get(dayKeys[0]));
  assert.strictEqual(day.runs[0].kind, 'study');
  assert.ok(day.runs[0].cost > 0);
  assert.ok(!JSON.stringify(day).includes('u-test'), 'student id is not stored');
  console.log('study-run: all passed');
})().catch((e) => { console.log = origLog; console.error(e); process.exit(1); });
