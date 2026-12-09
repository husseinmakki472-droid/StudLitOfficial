// Sends back one piece of a student's podcast audio, or deletes a podcast.
// Only the account that made a podcast can read it: the store key starts
// with the user id the request's token proves.

const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');
const { connectBlobs, blobStore } = require('./lib/blobs');

const PID_RE = /^[a-z0-9]{8,40}$/;

const handler = async (event) => {
  connectBlobs(event);
  const g = guard(event, { name: 'podcast-audio', limit: 600, maxBytes: 8 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;
  const uid = gate.user ? gate.user.id : 'anon';

  const pid = String(body.pid || '');
  const n = Math.floor(Number(body.n) || 0);
  if (!PID_RE.test(pid) || n < 0 || n > 50) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Bad request.' }) };
  }
  const store = blobStore('podcasts');

  if (body.action === 'delete') {
    for (let i = 0; i < 50; i++) {
      const key = uid + '/' + pid + '/' + i;
      const v = await store.get(key, { type: 'arrayBuffer' }).catch(() => null);
      if (!v) break;
      await store.delete(key).catch(() => {});
    }
    return { statusCode: 200, headers: cors, body: JSON.stringify({ ok: true }) };
  }

  const buf = await store.get(uid + '/' + pid + '/' + n, { type: 'arrayBuffer' }).catch(() => null);
  if (!buf) return { statusCode: 404, headers: cors, body: JSON.stringify({ error: 'Not found.' }) };
  return {
    statusCode: 200,
    headers: Object.assign({}, cors, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, max-age=86400' }),
    body: Buffer.from(buf).toString('base64'),
    isBase64Encoded: true,
  };
};

module.exports = { handler };
