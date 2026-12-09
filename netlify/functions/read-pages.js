// Reads pages that text extraction cannot: diagrams, labelled figures,
// tables drawn as images, scanned pages. The browser renders those pages
// (the ones with little or no text layer) to images and sends a few at a
// time; this returns what is on them as text, which is merged into the
// upload under each page's own number.
//
// Sync, and deliberately small per call (three pages): a vision reply for
// three pages fits comfortably inside the 26-second function limit.

const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');
const { usageCost } = require('./lib/grounded');
const { connectBlobs, blobStore } = require('./lib/blobs');
const crypto = require('crypto');

// Saved readings. The same slide image (same pixels, same known text) is read
// once; uploading the same lecture again reuses what was read, which was about
// $0.14 of a $0.37 set. Keyed by a hash of the image, so it is shared only
// between identical pages and holds no account information. 30 days, and the
// version is in the key so a change to the reading prompt starts fresh.
const READ_VERSION = 'v1';
const READ_TTL_MS = 30 * 24 * 60 * 60 * 1000;
function readKey(p) {
  return READ_VERSION + '/' + crypto.createHash('sha256').update(p.data).update('|' + String(p.known || '').slice(0, 1500)).digest('hex');
}
function readStore() { try { return blobStore('page-reads'); } catch (e) { return null; } }

const MAX_PAGES_PER_CALL = 3;

const SYSTEM = [
  'You read pages from course material (lecture slides, textbook pages, scanned notes) for a study app.',
  'For each page image, write down everything on it that a student might need, as plain text:',
  '- all text in reading order, including text inside diagrams, charts and tables;',
  '- every label on a diagram, with what it points to;',
  '- tables as one line per row, cells separated by " | ";',
  '- equations exactly;',
  '- for diagrams, charts and maps: what they show — the parts, arrows, stages, axes, trends or relationships.',
  'Some text from the page may already be known; it is given as KNOWN TEXT. Do not repeat it — add only what the image adds.',
  'Describe only what is visible. Do not explain the topic, add background or guess at illegible text.',
  'If the page adds nothing to learn (a decorative photo, a title with a background), return an empty text for it.',
  'If part of the page is unreadable, say which part in "unreadable".',
  'Return JSON {"pages":[{"n":12,"text":"...","unreadable":""}]} with one entry per page, n being the page number given.',
].join('\n');

const handler = async (event) => {
  connectBlobs(event);
  const g = guard(event, { name: 'read-pages', limit: 60, maxBytes: 4 * 1024 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  // Signed-in only. Not charged: it is part of reading an upload, and the
  // generation that follows is what the allowance pays for.
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;

  const key = process.env.OPENAI_API_KEY;
  if (!key) return { statusCode: 503, headers: cors, body: JSON.stringify({ error: 'Page reading is not configured.' }) };

  const pages = Array.isArray(body.pages) ? body.pages.slice(0, MAX_PAGES_PER_CALL) : [];
  const valid = pages.filter(p => Number.isInteger(p.n) && typeof p.data === 'string' && /^[A-Za-z0-9+/=]+$/.test(p.data.slice(0, 200)));
  if (!valid.length) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'No pages to read.' }) };

  // Pages already read before come straight from the saved readings.
  const cache = readStore();
  const cached = [];
  let todo = valid;
  if (cache) {
    todo = [];
    for (const p of valid) {
      let hit = null;
      try { hit = await cache.get(readKey(p), { type: 'json' }); } catch (e) { hit = null; }
      if (hit && hit.at && Date.now() - hit.at < READ_TTL_MS) cached.push({ n: p.n, text: hit.text || '', unreadable: hit.unreadable || '' });
      else todo.push(p);
    }
    if (!todo.length) {
      console.log(JSON.stringify({ event: 'read_pages_cache', pages: valid.length, hits: cached.length }));
      return { statusCode: 200, headers: cors, body: JSON.stringify({ pages: cached, cost: 0, cached: cached.length }) };
    }
  }

  const content = [];
  for (const p of todo) {
    content.push({ type: 'text', text: 'Page ' + p.n + (p.known ? '\nKNOWN TEXT: ' + String(p.known).slice(0, 1500) : '') });
    content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + p.data, detail: 'high' } });
  }

  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 23000);
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: 'gpt-4o', max_tokens: 2200, temperature: 0,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content }],
      }),
    });
    clearTimeout(tid);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const e = err.error || {};
      // Logged so an outage (no credit, bad key, rate limit) is visible in the
      // function log instead of a bare 502.
      console.error(JSON.stringify({ event: 'read_pages_ai_error', status: res.status, code: e.code || e.type || null, message: String(e.message || '').slice(0, 160) }));
      const unavailable = res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500 || e.code === 'insufficient_quota';
      return { statusCode: 502, headers: cors, body: JSON.stringify({ error: 'Could not read these pages.', code: unavailable ? 'ai_unavailable' : 'read_failed' }) };
    }
    const data = await res.json();
    // What this read cost, for the page's per-generation cost report.
    const cost = Math.round(usageCost('gpt-4o', data.usage) * 100000) / 100000;
    console.log(JSON.stringify({ event: 'read_pages_cost', pages: valid.length, cost }));
    let parsed = {};
    try { parsed = JSON.parse(data.choices[0].message.content || '{}'); } catch (e) { parsed = {}; }
    const wanted = new Set(todo.map(p => p.n));
    const out = (Array.isArray(parsed.pages) ? parsed.pages : [])
      .filter(p => p && wanted.has(p.n))
      .map(p => ({ n: p.n, text: String(p.text || '').trim(), unreadable: String(p.unreadable || '').trim() }));
    if (cache) {
      for (const o of out) {
        const src = todo.find(p => p.n === o.n);
        if (!src) continue;
        try { await cache.setJSON(readKey(src), { text: o.text, unreadable: o.unreadable, at: Date.now() }); } catch (e) { /* best effort */ }
      }
    }
    if (cached.length) console.log(JSON.stringify({ event: 'read_pages_cache', pages: valid.length, hits: cached.length }));
    return { statusCode: 200, headers: cors, body: JSON.stringify({ pages: cached.concat(out), cost, cached: cached.length }) };
  } catch (e) {
    clearTimeout(tid);
    return { statusCode: 504, headers: cors, body: JSON.stringify({ error: 'Reading these pages took too long.' }) };
  }
};

module.exports = { handler };
