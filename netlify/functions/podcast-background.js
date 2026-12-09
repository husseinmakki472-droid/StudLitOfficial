// Makes a two-host audio podcast from a study set's material.
//
// 1. Script: two hosts, Alex and Jordan, talk through the material for about
//    ten minutes (~1,400 words), answering from the upload only.
// 2. Voices: each line is spoken with OpenAI text-to-speech, a different
//    voice per host.
// 3. Storage: the audio is saved in a private Blobs store under the student's
//    id, in pieces under 3.5MB so each can be sent back by podcast-audio.js
//    (function responses top out at 6MB). Each line's byte length is kept so
//    the page can highlight the line being spoken and jump to any line.
//
// Runs as a background function (15-minute limit) and reports through the
// same status store study-status.js reads, so the page polls one endpoint.

const crypto = require('crypto');
const { requirePlan, refund } = require('./lib/auth');
const { connectBlobs, blobStore } = require('./lib/blobs');
const { usageCost } = require('./lib/grounded');

const HOSTS = { Alex: 'onyx', Jordan: 'nova' };
const TARGET_WORDS = 1400;            // about 10 minutes of speech
const TTS_PRICE_PER_CHAR = 15 / 1e6;  // tts-1
const CHUNK_BYTES = 3.5 * 1024 * 1024;

const SCRIPT_SYSTEM = [
  'You write the script for a study podcast with two hosts, Alex and Jordan, who are classmates going through the student\'s lecture together.',
  'Rules:',
  '- About ' + TARGET_WORDS + ' words in total, roughly 10 minutes spoken.',
  '- Natural conversation: short turns (1 to 4 sentences), questions, quick reactions, examples, the occasional "wait, so..." moment. No stage directions, no sound effects, no music cues.',
  '- Cover the material in a sensible order: what it is about, the key ideas, how they connect, likely exam points, then a quick recap.',
  '- Use ONLY the study material given. Keep names, numbers and definitions exactly as the material states them. If something is not in the material, do not add it.',
  '- Open with a one-line welcome that names the topic, close with a one-line sign-off. Never name or mention any app or brand.',
  'Return JSON: {"title":"short title","lines":[{"speaker":"Alex","text":"..."},{"speaker":"Jordan","text":"..."}]}',
].join('\n');

function podStore() { return blobStore('podcasts'); }
function statusStore() { return blobStore('study-results'); }

async function openai(path, payload, apiKey, asBinary) {
  for (let attempt = 0; attempt < 4; attempt++) {
    let res;
    try {
      res = await fetch('https://api.openai.com/v1/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      if (attempt < 3) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
      throw e;
    }
    if (res.ok) return asBinary ? Buffer.from(await res.arrayBuffer()) : res.json();
    const err = await res.json().catch(() => ({}));
    const code = err.error && (err.error.code || err.error.type);
    console.error(JSON.stringify({ event: 'podcast_ai_error', path, status: res.status, code, message: String((err.error && err.error.message) || '').slice(0, 160) }));
    if (code === 'insufficient_quota' || res.status === 401 || res.status === 403) throw new Error('AI service unavailable');
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await new Promise((r) => setTimeout(r, 3000 * (attempt + 1))); continue; }
    throw new Error('OpenAI ' + res.status);
  }
  throw new Error('OpenAI unavailable');
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n], n); }
  }));
  return out;
}

function cleanLines(lines) {
  return (Array.isArray(lines) ? lines : [])
    .map((l) => ({ speaker: l && l.speaker === 'Jordan' ? 'Jordan' : 'Alex', text: String(l && l.text || '').replace(/\s+/g, ' ').trim() }))
    .filter((l) => l.text)
    .map((l) => ({ speaker: l.speaker, text: l.text.slice(0, 3500) }));
}

const handler = async (event) => {
  connectBlobs(event);
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return; }
  const { requestId, topic } = body;
  const material = String(body.context || '').slice(0, 60000);
  if (!requestId) return;

  let status;
  try { status = statusStore(); } catch (e) { console.error('podcast_status_store', e.message); return; }
  const save = (v) => status.setJSON(requestId, v, { ttl: 7200 }).catch(() => {});
  const progress = (text) => save({ status: 'processing', progress: text });

  const gate = await requirePlan(event, { 'Content-Type': 'application/json' }, { modes: ['podcast'], idemKey: requestId });
  if (gate.response) {
    let info = {}; try { info = JSON.parse(gate.response.body || '{}'); } catch (e) {}
    await save({ status: 'error', error: info.error || 'Not allowed.', code: info.code || 'forbidden' });
    return;
  }
  const uid = gate.user ? gate.user.id : 'anon';
  const apiKey = process.env.OPENAI_API_KEY;
  let cost = 0;

  try {
    if (!apiKey) throw new Error('OPENAI_API_KEY not set');
    await progress('Writing the conversation…');
    const userMsg = (material ? 'STUDY MATERIAL:\n' + material + '\n\n' : '') + 'TOPIC: ' + (topic || 'the material above');
    const scr = await openai('chat/completions', {
      model: 'gpt-4o-mini', max_tokens: 4500, temperature: 0.7,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: SCRIPT_SYSTEM }, { role: 'user', content: userMsg }],
    }, apiKey);
    cost += usageCost('gpt-4o-mini', scr.usage);
    let parsed = {};
    try { parsed = JSON.parse(scr.choices[0].message.content || '{}'); } catch (e) {}
    const lines = cleanLines(parsed.lines);
    if (lines.length < 4) throw new Error('Script came back empty');
    const title = String(parsed.title || topic || 'Study podcast').slice(0, 120);

    await progress('Recording the voices…');
    let done = 0;
    const audio = await mapLimit(lines, 6, async (l) => {
      const buf = await openai('audio/speech', { model: 'tts-1', voice: HOSTS[l.speaker], input: l.text, response_format: 'mp3' }, apiKey, true);
      done++;
      if (done % 8 === 0) progress('Recording the voices… ' + Math.round(100 * done / lines.length) + '%');
      return buf;
    });
    cost += lines.reduce((n, l) => n + l.text.length, 0) * TTS_PRICE_PER_CHAR;

    // Group consecutive lines into pieces under the response limit.
    const pid = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
    const store = podStore();
    const chunks = [];
    let cur = [];
    let curBytes = 0;
    audio.forEach((b) => {
      if (curBytes + b.length > CHUNK_BYTES && cur.length) { chunks.push(Buffer.concat(cur)); cur = []; curBytes = 0; }
      cur.push(b); curBytes += b.length;
    });
    if (cur.length) chunks.push(Buffer.concat(cur));
    for (let n = 0; n < chunks.length; n++) {
      const c = chunks[n];
      await store.set(uid + '/' + pid + '/' + n, c.buffer.slice(c.byteOffset, c.byteOffset + c.length));
    }

    const podcast = {
      pid, title, chunks: chunks.length,
      bytes: audio.reduce((n, b) => n + b.length, 0),
      lines: lines.map((l, i) => ({ s: l.speaker, t: l.text, b: audio[i].length })),
      words: lines.reduce((n, l) => n + l.text.split(/\s+/).length, 0),
      material: !!material,
    };
    console.log(JSON.stringify({ event: 'podcast_done', requestId, lines: lines.length, words: podcast.words, bytes: podcast.bytes, cost: Math.round(cost * 10000) / 10000 }));
    await save({ status: 'done', data: { podcast, costs: { total: Math.round(cost * 10000) / 10000 } } });
  } catch (e) {
    console.error(JSON.stringify({ event: 'podcast_failed', requestId, error: e.message }));
    let refunded = false;
    if (gate.user && gate.units) {
      try { refunded = await refund(gate.user.id, gate.ent && gate.ent.isPro, gate.units, requestId); } catch (e2) {}
    }
    await save({ status: 'error', error: e.message, code: 'generation_failed', refunded });
  }
};

module.exports = { handler, cleanLines };
