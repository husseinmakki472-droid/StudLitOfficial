// The free plan counts files, not requests: four uploads, and everything made
// from the same file (the methods picked, a method added later, one retry of
// a method that failed) is part of that one use. Regenerating a method that
// already worked is Pro. The Paper Grader uses no uploads; it has a daily limit.
const assert = require('assert');
const path = require('path');
const fn = (p) => path.join(__dirname, '..', 'netlify', 'functions', p);

const mem = new Map();
const store = {
  async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; },
  async setJSON(k, v) { mem.set(k, JSON.stringify(v)); },
  async set(k, v) { mem.set(k, String(v)); },
};
require.cache[require.resolve(fn('lib/blobs'))] = { exports: { connectBlobs() {}, blobStore() { return store; } } };
require.cache[require.resolve(fn('lib/identity'))] = { exports: {
  isDisposable: () => false, registerUser: async () => {}, usageOwner: async (id) => id,
} };
process.env.SUPABASE_URL = 'https://example.invalid';
process.env.SUPABASE_ANON_KEY = 'anon';
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.FREE_GENERATION_LIMIT;

const auth = require(fn('lib/auth'));
const free = { id: 'u-free', email: 'student@school.edu', email_confirmed_at: '2026-01-01', app_metadata: {} };
const pro = { ...free, id: 'u-pro', app_metadata: { plan: 'pro', plan_status: 'active' } };
const fileBody = (n) => ({ topic: 'x', files: [{ name: 'lecture' + n + '.pptx', textContent: 'Slide text of lecture ' + n }] });
const body = (n, modes, rid) => Object.assign(fileBody(n), { modes, requestId: rid });
const gate = (user, b) => auth.requirePlanForUser(user, {}, { modes: b.modes, idemKey: b.requestId, fileHash: auth.fileFingerprint(b) });
const code = (g) => g.response && JSON.parse(g.response.body);
let rid = 0; const id = () => 'req' + (++rid);

(async () => {
  // The fingerprint follows the file's content, not the page's word for it.
  assert.strictEqual(auth.fileFingerprint(fileBody(1)), auth.fileFingerprint(Object.assign(fileBody(1), { topic: 'the uploaded content' })), 'same file, same fingerprint whatever the topic says');
  assert.notStrictEqual(auth.fileFingerprint(fileBody(1)), auth.fileFingerprint(fileBody(2)), 'different files differ');
  assert.strictEqual(auth.fileFingerprint({ files: [], urls: [] }), null, 'nothing to fingerprint');

  // File 1: the student's set from the test (notes, quiz, summary, flashcards),
  // then two methods added later. All one use.
  let g = await gate(free, body(1, ['notes', 'quiz', 'summary', 'flashcards'], id()));
  assert.ok(g.ok, 'first set on file 1');
  await auth.freeFileResult(g.freeFile.owner, g.freeFile.hash, ['notes', 'quiz', 'summary']); // flashcards failed
  for (const m of ['tutor', 'keyconcepts']) {
    g = await gate(free, body(1, [m], id()));
    assert.ok(g.ok, 'adding ' + m + ' on the same file is free');
    await auth.freeFileResult(g.freeFile.owner, g.freeFile.hash, [m]);
  }
  assert.strictEqual((await auth.peekUsage(free.id, false)).remaining, 3, 'file 1 used one upload, not four');

  // Regenerating a method that worked is Pro...
  g = await gate(free, body(1, ['notes'], id()));
  assert.strictEqual(code(g).code, 'upgrade_required');
  assert.strictEqual(code(g).reason, 'regenerate');
  // ...except multiple choice: new questions are free, five a day, and use no upload.
  for (let i = 1; i <= auth.FREE_MC_REGENS_PER_DAY; i++) {
    g = await gate(free, body(1, ['quiz'], id()));
    assert.ok(g.ok && g.freeFile && g.freeFile.regen, 'free new questions ' + i);
    await auth.freeFileResult(g.freeFile.owner, g.freeFile.hash, ['quiz'], g.freeFile.regen);
  }
  assert.strictEqual((await auth.peekUsage(free.id, false)).remaining, 3, 'new questions used no upload');
  g = await gate(free, body(1, ['quiz'], id()));
  assert.strictEqual(code(g).reason, 'regen_daily', 'past the daily new-question sets');
  assert.ok(/free trial/.test(code(g).error), 'with the upgrade message');
  // A new set that came back empty gives its slot back.
  mem.set('mcregen/' + free.id, JSON.stringify({ day: new Date().toISOString().slice(0, 10), count: auth.FREE_MC_REGENS_PER_DAY - 1 }));
  const failId = id();
  g = await gate(free, body(1, ['quiz'], failId));
  assert.ok(g.ok, 'last slot');
  assert.ok((await gate(free, body(1, ['quiz'], failId))).ok, 'sync fallback of the same attempt takes no second slot');
  await auth.freeFileResult(g.freeFile.owner, g.freeFile.hash, [], g.freeFile.regen);
  assert.ok((await gate(free, body(1, ['quiz'], id()))).ok, 'slot given back after an empty run');
  // Asking for quiz with another method on the same file is still the Pro rule.
  g = await gate(free, body(1, ['quiz', 'notes'], id()));
  assert.strictEqual(code(g).reason, 'regenerate', 'quiz plus notes again is a Pro regenerate');
  // A quiz never made on this file is a first make, not a regenerate.
  g = await gate(free, body(2, ['quiz'], id()));
  assert.ok(g.ok && !g.freeFile.regen, 'first quiz on a new file');

  // The method that failed gets one free retry, and only one.
  const retryId = id();
  g = await gate(free, body(1, ['flashcards'], retryId));
  assert.ok(g.ok, 'one retry of the failed method');
  // The page's fallback to the sync endpoint reuses the id: not a second retry.
  assert.ok((await gate(free, body(1, ['flashcards'], retryId))).ok, 'sync fallback of the same attempt');
  g = await gate(free, body(1, ['flashcards'], id()));
  assert.strictEqual(code(g).reason, 'retry_used', 'a second retry is refused');

  // Files 2 to 4, then a fifth is refused.
  for (const n of [2, 3, 4]) assert.ok((await gate(free, body(n, ['notes'], id()))).ok, 'file ' + n);
  assert.strictEqual((await auth.peekUsage(free.id, false)).remaining, 0);
  g = await gate(free, body(5, ['notes'], id()));
  assert.strictEqual(code(g).code, 'upgrade_required', 'a fifth file is refused');
  assert.ok(!code(g).reason, 'as the plain out-of-uploads message');
  // Adding a method to a file already uploaded still works with none left.
  assert.ok((await gate(free, body(2, ['summary'], id()))).ok, 'adding to file 2 after the four are used');

  // A run that produced nothing gives the upload back, once.
  mem.clear();
  g = await gate(free, body(7, ['notes'], id()));
  await auth.refund(free.id, false, g.units, g.chargeKey);
  assert.strictEqual((await auth.peekUsage(free.id, false)).remaining, 4, 'refunded');

  // Pro is unchanged: charged by cost per request, regenerate allowed.
  mem.clear();
  const p1 = await gate(pro, body(1, ['notes', 'quiz'], id()));
  assert.ok(p1.ok && p1.units === 6 && !p1.freeFile, 'Pro charged by cost: ' + p1.units);
  assert.ok((await gate(pro, body(1, ['quiz'], id()))).ok, 'Pro can regenerate');

  // Paper Grader: no uploads used, five a day on the free plan.
  mem.clear();
  let last;
  for (let i = 1; i <= 5; i++) { last = await auth.gradeSlot(free, false); assert.ok(last.allowed, 'grade ' + i); }
  const sixth = await auth.gradeSlot(free, false);
  assert.ok(!sixth.allowed && sixth.reason === 'daily', 'sixth grade today refused');
  await auth.gradeRelease(last.owner);
  assert.ok((await auth.gradeSlot(free, false)).allowed, 'a failed grade gives its slot back');
  assert.strictEqual((await auth.peekUsage(free.id, false)).remaining, 4, 'grading used none of the four uploads');
  assert.ok((await auth.gradeSlot(pro, true)).allowed, 'Pro grades too');

  console.log('free files: all passed');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
