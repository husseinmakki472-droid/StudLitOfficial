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
const { requirePlan, refund, podcastUsage, recordPodcast } = require('./lib/auth');
const { recordCost } = require('./lib/costlog');
const { connectBlobs, blobStore } = require('./lib/blobs');
const { usageCost } = require('./lib/grounded');

const HOSTS = { Alex: 'onyx', Jordan: 'nova' };
const TARGET_WORDS = 1400;            // about 7 minutes of speech
// A long lecture gets an episode sized to it, within a cost limit: about one
// word of script per 35 characters of lecture, from 1,400 words up to 1,700,
// plus a few short lines for any slide topic a part skipped (so a big
// lecture lands around 12 to 14 minutes, ~$0.20 to $0.25). Voices are almost
// all of the cost, so this limit is what keeps a podcast cheap.
const LONG_MIN_WORDS = 1400;
const LONG_MAX_WORDS = 1700;
const CHARS_PER_WORD_OF_SCRIPT = 35;
const SECTION_CHARS = 12000;          // one part of the episode per ~12,000 characters of lecture
const MAX_SECTIONS = 8;
const LONG_MATERIAL = 12000;          // characters: past this, each part gets its own stretch of the lecture
const TTS_PRICE_PER_CHAR = 15 / 1e6;  // tts-1
const CHUNK_BYTES = 3.5 * 1024 * 1024;

// One call asked for 1,400 words came back with 385 (about 2.5 minutes), so
// the episode is planned first and each part is written separately, in
// parallel, at a length a single reply reliably reaches.
const PLAN_SYSTEM = [
  'You plan a study podcast episode with two hosts, Alex and Jordan, from a student\'s lecture material.',
  'Split the material into 5 to 6 parts in a sensible teaching order (basics first, then how ideas connect, examples, likely exam points). The last part is a recap.',
  'Each part lists the specific points from the material it must cover, using the material\'s own terms, names and numbers.',
  'Use ONLY the material given. If it is short, make fewer parts.',
  'Return JSON: {"title":"short episode title","parts":[{"heading":"...","points":["...","..."]}]}',
].join('\n');

const SCRIPT_SYSTEM = [
  'You write the script for a study podcast with two hosts, Alex and Jordan, who are classmates going through the student\'s lecture together.',
  'Rules:',
  '- Write ONLY the part you are given, about the number of words asked for. Do not wrap up the episode unless told this is the last part; do not welcome listeners unless told this is the first part.',
  '- Natural conversation: short turns (1 to 4 sentences), questions, quick reactions, examples, the occasional "wait, so..." moment. No stage directions, no sound effects, no music cues.',
  '- Cover the material in a sensible order: what it is about, the key ideas, how they connect, likely exam points, then a quick recap.',
  '- Use ONLY the study material given. Keep names, numbers and definitions exactly as the material states them. If something is not in the material, do not add it.',
  '- Never name or mention any app or brand.',
  'Return JSON: {"title":"short title","lines":[{"speaker":"Alex","text":"..."},{"speaker":"Jordan","text":"..."}]}',
].join('\n');

// A long lecture is cut into equal stretches, in order, at page or
// paragraph breaks, so the episode walks through all of it instead of
// spending every part on the opening pages.
function splitSections(text, n) {
  const out = [];
  let start = 0;
  for (let i = 1; i < n; i++) {
    const target = Math.round((text.length * i) / n);
    const window = text.slice(target, target + 3000);
    const m = /\n\[(?:Page|Slide) \d+\]/.exec(window) || /\n\s*\n/.exec(window) || /\n/.exec(window);
    const cut = m ? target + m.index : target;
    if (cut > start) { out.push(text.slice(start, cut).trim()); start = cut; }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

// The title of each slide or page in a stretch of lecture: the first line
// after each [Page N] / [Slide N] marker. Handed to the writer so it touches
// every topic in its section, not just the first few (biomes got skipped
// once because communities filled the section's time).
function slideTitles(text, max) {
  const out = [];
  const seen = new Set();
  const re = /\[(?:Page|Slide) \d+\]\s*\n\s*([^\n]{3,90})/g;
  let m;
  while ((m = re.exec(text)) && out.length < (max || 60)) {
    const t = m[1].replace(/\s+/g, ' ').replace(/[•·▪]/g, '').trim();
    const key = t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!key || key.length < 3 || /^\d+$/.test(key) || /^(chapter|lecture) \d+$/.test(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

// Which slide titles a written part never touches. A title counts as covered
// when one of its distinctive words (5+ letters, not a generic word like
// "earth" or "example") shows up in the script. Titles with no distinctive
// word, or that look like dates or admin notes, are never flagged.
const GENERIC = new Set(('about above after again their there these those which where while with without would could should between through during under other another every each first second third ' +
  'chapter slide slides figure image table page continued example examples review summary introduction overview part section lecture today ' +
  'earth earths environment environmental human humans natural nature system systems process processes major types important science scientific personal perspective story behind certificate').split(' '));
function titleKeys(title) {
  return (String(title).toLowerCase().match(/[a-z][a-z\-]{4,}/g) || [])
    .filter((w) => !GENERIC.has(w))
    .map((w) => w.replace(/(ies|es|s|ing|ed)$/, '').slice(0, 7))
    .filter((w) => w.length >= 4);
}
function missedTitles(titles, lines) {
  const said = (lines || []).map((l) => l.text).join(' ').toLowerCase();
  return (titles || []).filter((t) => {
    if (/\b(19|20)\d\d\b/.test(t)) return false;
    const k = titleKeys(t);
    return k.length && !k.some((w) => said.includes(w));
  });
}

// Drops extra lines that only repeat what the part already said: a line
// whose distinctive words (5+ letters) were nearly all said before.
const FILLER = new Set('about actually again almost always another because being between could different doesn every exactly first great happens important interesting itself might really right should something speaking species still their there these thing things think those totally which while whole would yeah'.split(' '));
function contentWords(text) {
  return Array.from(new Set((String(text).toLowerCase().match(/[a-z]{5,}/g) || [])
    .filter((w) => !FILLER.has(w)).map((w) => w.replace(/(ies|es|s)$/, ''))));
}
function dropRepeats(extra, said) {
  const seen = new Set([].concat.apply([], (said || []).map((l) => contentWords(l.text))));
  const out = [];
  for (const l of extra || []) {
    const w = contentWords(l.text);
    const fresh = w.filter((x) => !seen.has(x)).length;
    if (w.length && fresh / w.length < 0.35) continue;
    out.push(l);
    w.forEach((x) => seen.add(x));
  }
  return out;
}

// Slots extra lines into a part: at the end, or in the last part just before
// the recap. Speakers are re-dealt so the hosts keep alternating (one episode
// had Alex answering his own question with "Exactly!").
function insertExtra(out, extra, last) {
  let at = out.length;
  if (last) {
    at = Math.max(0, out.length - 2);
    for (let k = Math.max(0, out.length - 8); k < out.length; k++) {
      if (/\b(recap|to sum up|that's a wrap|wrap up)\b/i.test(out[k].text)) { at = k; break; }
    }
  }
  const before = at > 0 ? out[at - 1].speaker : 'Jordan';
  const dealt = extra.map((l, k) => Object.assign({}, l, { speaker: (k % 2 === 0) === (before === 'Alex') ? 'Jordan' : 'Alex' }));
  return out.slice(0, at).concat(dealt, out.slice(at));
}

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
  const material = String(body.context || '').slice(0, 150000)   // a whole multi-chapter lecture; long ones are split into sections;
  if (!requestId || !/^[A-Za-z0-9_-]{8,100}$/.test(String(requestId))) return;

  let status;
  try { status = statusStore(); } catch (e) { console.error('podcast_status_store', e.message); return; }
  const save = (v) => status.setJSON(requestId, v, { ttl: 7200 }).catch(() => {});
  const progress = (text) => save({ status: 'processing', progress: text });

  // Monthly podcast limit, checked before anything is charged.
  const pre = await requirePlan(event, { 'Content-Type': 'application/json' }, { charge: false });
  if (pre.user) {
    const pu = await podcastUsage(pre.user.id);
    if (pu.remaining <= 0) {
      await save({ status: 'error', code: 'podcast_limit', error: 'You\'ve made all ' + pu.limit + ' of this month\'s podcasts. Your limit resets on the 1st.' });
      return;
    }
  }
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
    await progress('Planning the episode…');
    const long = material.length > LONG_MATERIAL;
    const sections = long ? splitSections(material, Math.min(MAX_SECTIONS, Math.max(3, Math.ceil(material.length / SECTION_CHARS)))) : null;
    // Short material: the planner sees all of it. Long material: it sees the
    // start of every stretch and must give exactly one part per stretch.
    const src = (material ? 'STUDY MATERIAL:\n' + material + '\n\n' : '') + 'TOPIC: ' + (topic || 'the material above');
    const planInput = long
      ? sections.map((x, i) => 'SECTION ' + (i + 1) + ' of ' + sections.length + ':\nSlide titles: ' + slideTitles(x).join(' | ') + '\nStart of the section:\n' + x.slice(0, 2000)).join('\n\n') + '\n\nTOPIC: ' + (topic || 'the lecture') +
        '\n\nThis is a long lecture split into ' + sections.length + ' sections in order. Return EXACTLY ' + sections.length + ' parts: part 1 covers SECTION 1, part 2 covers SECTION 2, and so on. ' +
        'Each part\'s heading and points come from the MAIN topics of its section (the ones with the most slides). A section often starts with the last few slides of the previous section\'s topic: do not name the part after those. No two parts share a heading. No separate recap part.'
      : src;
    const planRes = await openai('chat/completions', {
      model: 'gpt-4o-mini', max_tokens: 2500, temperature: 0.4,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: PLAN_SYSTEM }, { role: 'user', content: planInput }],
    }, apiKey);
    cost += usageCost('gpt-4o-mini', planRes.usage);
    let plan = {};
    try { plan = JSON.parse(planRes.choices[0].message.content || '{}'); } catch (e) {}
    let parts = (Array.isArray(plan.parts) ? plan.parts : []).filter((x) => x && x.heading).slice(0, long ? MAX_SECTIONS : 6);
    if (long) {
      // One part per section, whatever the planner returned.
      parts = sections.map((x, i) => parts[i] || { heading: 'Part ' + (i + 1), points: [] });
    }
    if (!parts.length) parts.push({ heading: topic || 'Overview', points: [] });
    const title = String(plan.title || topic || 'Study podcast').slice(0, 120);
    // Short material makes a shorter episode rather than padding.
    const materialWords = material ? material.split(/\s+/).length : 4000;
    const total = long
      ? Math.max(LONG_MIN_WORDS, Math.min(LONG_MAX_WORDS, Math.round(material.length / CHARS_PER_WORD_OF_SCRIPT)))
      : Math.max(500, Math.min(TARGET_WORDS, Math.round(materialWords * 1.6)));
    const each = Math.round(total / parts.length);

    await progress('Writing the conversation…');
    const written = await mapLimit(parts, 6, async (part, i) => {
      const last = i === parts.length - 1;
      const role = parts.length === 1 ? 'This is the whole episode: open with a one-line welcome naming the topic and close with a one-line sign-off.'
        : i === 0 ? 'This is the FIRST part: open with a one-line welcome that names the topic.'
        : last ? (long ? 'This is the LAST part: cover its section, then finish with a short recap of the whole episode (3 to 4 turns naming the big ideas from every part) and a one-line sign-off.'
          : 'This is the LAST part (recap): end with a one-line sign-off.')
        : 'This is a middle part: carry on naturally from the previous part.';
      const material_i = long ? 'STUDY MATERIAL FOR THIS PART (section ' + (i + 1) + ' of ' + parts.length + '):\n' + sections[i] + '\n\nTOPIC: ' + (topic || 'the lecture') : src;
      const titles = long ? slideTitles(sections[i]) : [];
      // Long lectures: each part is told what its neighbours cover so it
      // doesn't repeat them (one episode went over geology, disturbances and
      // extinction twice each).
      const others = long ? parts.map((x, j) => j === i ? null : (j + 1) + '. ' + x.heading +
        (Math.abs(j - i) === 1 && slideTitles(sections[j], 8).length ? ' (' + slideTitles(sections[j], 8).join(', ') + ')' : '')).filter(Boolean) : [];
      const msg = material_i + '\n\nEPISODE PLAN: ' + parts.map((x, j) => (j + 1) + '. ' + x.heading).join(' | ') +
        '\n\nWRITE PART ' + (i + 1) + ' of ' + parts.length + ': ' + part.heading +
        '\nCover: ' + ((part.points || []).join('; ') || part.heading) +
        (long ? '\nCover the main ideas of this whole section, not just its first pages. Talk ONLY about what is in this part\'s study material. If it opens partway through a topic the previous part covered, give that one line at most and move on. Spend time on each topic in proportion to how many slides it has.' +
          '\nOther parts already cover these, so do not explain them again here: ' + others.join(' | ') : '') +
        (titles.length ? '\nREQUIRED CHECKLIST: slides in this section, in order: ' + titles.join(' | ') +
          '\nEvery slide topic must be named out loud at least once (skip only dates or admin notes). Group related slides; spend more time on the big ideas.' : '') +
        '\nLength: about ' + each + ' words, at least ' + Math.round(each / 22) + ' turns. ' + role;
      const r = await openai('chat/completions', {
        model: 'gpt-4o-mini', max_tokens: 2500, temperature: 0.7,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: SCRIPT_SYSTEM }, { role: 'user', content: msg }],
      }, apiKey);
      cost += usageCost('gpt-4o-mini', r.usage);
      let p = {};
      try { p = JSON.parse(r.choices[0].message.content || '{}'); } catch (e) {}
      let out = cleanLines(p.lines);
      // Check the checklist: if slide topics were skipped, write a few short
      // lines for just those and slot them in (before the recap in the last part).
      const missed = missedTitles(titles, out).slice(0, 8);
      if (long && missed.length && out.length) {
        try {
          const fx = await openai('chat/completions', {
            model: 'gpt-4o-mini', max_tokens: 900, temperature: 0.6,
            response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: SCRIPT_SYSTEM }, { role: 'user', content:
              material_i + '\n\nWHAT THE HOSTS ALREADY SAID IN THIS PART (do not repeat any of it):\n' + out.map((l) => l.text).join(' ').slice(0, 5000) +
              '\n\nThe hosts skipped these slides from this section: ' + missed.join(' | ') +
              '\nLeave out any that the material only names without explaining (a heading, a date, a person, an admin note). If none are left, return {"lines":[]}.' +
              '\nWrite a short stretch that continues the conversation and covers ONLY these, about one short line each (25 words or fewer), using what the material says about them. Bring each up naturally ("Oh, and...", "That connects to..."). Never say anything was skipped, missed or forgotten. Skip any that are just dates, names of people or admin notes. No welcome, no wrap-up, no sign-off.' }],
          }, apiKey);
          cost += usageCost('gpt-4o-mini', fx.usage);
          let q = {};
          try { q = JSON.parse(fx.choices[0].message.content || '{}'); } catch (e) {}
          const extra = dropRepeats(cleanLines(q.lines), out).slice(0, missed.length + 1)
            .map((l) => Object.assign({}, l, { text: l.text.replace(/^(so|okay|ok|alright|also|and|oh|lastly|now|next|first)?,?\s*(we|i)\s+(totally\s+|also\s+)?(skipped|missed|forgot)\b[^.!?]*[.!?]\s*/i, '') }))
            .filter((l) => l.text.length > 3);
          if (extra.length) out = insertExtra(out, extra, last);
        } catch (e) { /* the part still stands without the extra lines */ }
      }
      return out;
    });
    const lines = [].concat.apply([], written);
    if (lines.length < 4) throw new Error('Script came back empty');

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
    await recordCost('podcast', cost, { uid });
    if (gate.user) await recordPodcast(gate.user.id);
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

module.exports = { splitSections, slideTitles, missedTitles, dropRepeats, insertExtra, handler, cleanLines };
