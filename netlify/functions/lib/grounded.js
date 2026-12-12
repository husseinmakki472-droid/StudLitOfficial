// Source-grounded generation for uploaded material: notes, flashcards, quiz.
//
// The old path asked one prompt per chunk for a fixed number of items in a
// fixed shape — "6-10 sections, each with examples and applications", "8-14
// cards" — and nothing told the model to stay inside the upload. Measured on
// a real 59-slide chapter, the notes covered 47% of the chapter's testable
// facts and 37% of their claims were not in the slides at all. A fixed quota
// does both: it pads thin material with invented detail and cuts dense
// material short.
//
// Here the document is mapped first, and everything else follows the map:
//
//   1. pages       split the upload on its page/slide markers, keeping ids
//   2. inventory   every testable item, extracted per chunk, verified
//   3. generate    notes, cards and questions FROM the inventory, cited by page
//   4. verify      every generated claim checked against its cited pages
//   5. audit       which inventory items each mode actually teaches
//   6. gap fill    anything missed is added, then the audit is recomputed
//   7. report      what was processed, covered, removed and left out
//
// Counts follow the material. A dense chapter gets more cards than a thin one,
// and a gap in the report is a real gap — never rounded up to 100%.

const MODEL_FAST = 'gpt-4o-mini';
const MODEL_VISION = 'gpt-4o';
// $ per million tokens: [input, output]. OpenAI bills input it has seen
// recently (a repeated prompt prefix) at half price; that is counted too.
const PRICE = { 'gpt-4o': [2.5, 10], 'gpt-4o-mini': [0.15, 0.6], 'claude-haiku-4-5-20251001': [1, 5] };

// The last few OpenAI refusals in this run, so a run that produces nothing can
// log the real reason (no credit, bad key, outage) instead of a silent zero.
const AI_ERRORS = [];
function noteAiError(status, body) {
  const e = (body && body.error) || {};
  AI_ERRORS.push({ status, code: e.code || e.type || null, message: String(e.message || '').slice(0, 160) });
  if (AI_ERRORS.length > 20) AI_ERRORS.shift();
}
// No credit left or a bad key won't fix itself in 15 seconds, so these fail
// at once instead of burning a minute on retries.
function isFatalAiError(status, body) {
  const code = body && body.error && (body.error.code || body.error.type);
  return status === 401 || status === 403 || code === 'insufficient_quota' || code === 'billing_hard_limit_reached';
}

function usageCost(model, usage) {
  if (!usage) return 0;
  const p = PRICE[model] || PRICE[String(model).replace(/-\d{4}-\d{2}-\d{2}$/, '')] || [0, 0];
  const cached = (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0;
  const input = (usage.prompt_tokens || usage.input_tokens || 0) - cached;
  const output = usage.completion_tokens || usage.output_tokens || 0;
  return (input * p[0] + cached * p[0] / 2 + output * p[1]) / 1e6;
}
/** A running cost tally, split by what each call was for. */
function makeMeter() {
  return {
    calls: 0, cost: 0, hardStop: 0, byTag: {},
    add(tag, model, usage) {
      const c = usageCost(model, usage);
      this.calls++; this.cost += c;
      const t = this.byTag[tag || 'other'] || (this.byTag[tag || 'other'] = { calls: 0, cost: 0 });
      t.calls++; t.cost += c;
      return c;
    },
    summary() {
      const r = x => Math.round(x * 10000) / 10000;
      const by = {};
      Object.keys(this.byTag).forEach(k => { by[k] = { calls: this.byTag[k].calls, cost: r(this.byTag[k].cost) }; });
      return { total: r(this.cost), calls: this.calls, by };
    },
  };
}

// ── Small utilities ─────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function norm(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[₀-₉]/g, d => String('₀₁₂₃₄₅₆₇₈₉'.indexOf(d)))
    .replace(/[^a-z0-9%+.\-\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

const STOP = new Set('the and for are but not you all any can had her was one our out day get has him his how man new now old see two way who boy did its let put say she too use that with have this will your from they know want been good much some time very when come here just like long make many over such take than them well were what where which while into more most only other then there these those through about after again also because before being below between both down during each further once same should under until very would their could does doing done made used uses using called means example examples such shown show shows'.split(' '));
function stem(w) { return w.replace(/(ies)$/, 'y').replace(/(es|s|ed|ing|ly)$/, ''); }
function contentWords(t) { return norm(t).split(' ').filter(w => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)).map(stem); }
/** A page's lines: bullets and sentences, which is how slides and notes are
 *  written. Slide bullets exported to PDF are often Wingdings glyphs in the
 *  Private Use Area (U+F075 and friends), so that whole range splits too. */
function fragmentsOf(text) {
  return String(text || '')
    .split(/\n+|\s*[\u2022\u25aa\u25cf\u25e6\u27a2\u2023\u2043\ue000-\uf8ff]\s*|(?<=[.!?])\s+(?=[A-Z])/)
    .map(f => f.replace(/^\s*[-*\d.)]+\s+/, '').trim())
    .filter(f => f.length >= 12);
}

function makeLimiter(n) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < n && queue.length) {
      const { fn, resolve, reject } = queue.shift();
      active++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; pump(); });
    }
  };
  return fn => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); pump(); });
}

function repairJson(str) {
  str = String(str).replace(/```json|```/g, '').trim();
  const stack = [];
  let inStr = false, esc = false;
  for (const ch of str) {
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inStr) str += '"';
  return str.replace(/,\s*$/, '') + stack.reverse().join('');
}

// ── Model calls ─────────────────────────────────────────────────────────────

function makeCaller(apiKey, meter) {
  return async function call({ model, system, user, maxTokens, timeoutMs, temperature, tag }) {
    if (meter && meter.hardStop && Date.now() > meter.hardStop) throw new Error('Out of time');
    const m = model || MODEL_FAST;
    for (let attempt = 0; attempt < 4; attempt++) {
      const controller = new AbortController();
      // Long structured outputs run well past the old 50s abort; a timeout
      // that fires mid-answer throws the whole answer away.
      const tid = setTimeout(() => controller.abort(), timeoutMs || 150000);
      let res;
      try {
        res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify({
            model: m, max_tokens: maxTokens || 6000, temperature: temperature == null ? 0.2 : temperature,
            response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          }),
        });
      } catch (e) {
        clearTimeout(tid);
        if (attempt < 3) { await sleep(3000 * (attempt + 1)); continue; }
        throw e;
      }
      clearTimeout(tid);
      if (res.status === 429 || res.status >= 500 || res.status === 401 || res.status === 403) {
        const body = await res.clone().json().catch(() => ({}));
        noteAiError(res.status, body);
        if (isFatalAiError(res.status, body)) throw new Error('AI service unavailable: ' + ((body.error && body.error.message) || res.status));
      }
      if (res.status === 429 || res.status >= 500) {
        const wait = Math.max(4000, parseInt(res.headers.get('retry-after') || '0', 10) * 1000) * (attempt + 1);
        if (attempt < 3) { await sleep(wait); continue; }
        throw new Error('OpenAI ' + res.status);
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        noteAiError(res.status, err);
        throw new Error((err.error && err.error.message) || 'OpenAI ' + res.status);
      }
      const data = await res.json();
      if (data.usage && meter) {
        if (typeof meter.add === 'function') meter.add(tag, m, data.usage);
        else { meter.calls++; meter.cost += usageCost(m, data.usage); }
      }
      const choice = data.choices && data.choices[0];
      const content = (choice && choice.message && choice.message.content) || '';
      try { return JSON.parse(content); }
      catch (e) {
        // A reply cut off at max_tokens is still mostly usable. Repairing it
        // keeps the items that did arrive instead of losing the whole chunk.
        try { return JSON.parse(repairJson(content)); }
        catch (e2) { if (attempt < 2) continue; throw new Error('Unreadable model reply'); }
      }
    }
    throw new Error('Model call failed');
  };
}

// ── 1. Pages ────────────────────────────────────────────────────────────────

const MARKER = /^[ \t]*\[(Page|Slide|Image)[ \t]+(\d+)[^\]\n]*\][ \t]*$/gim;

/**
 * Splits every file into pages, keeping the page or slide numbers the browser
 * marked during extraction. Text with no markers (pasted text, Word files) is
 * split into parts at paragraph boundaries so it can still be cited.
 */
function toPages(files) {
  const pages = [];
  const multi = files.length > 1;
  files.forEach((f, fi) => {
    const text = String(f.textContent || '');
    if (!text.trim()) return;
    const prefix = multi ? 'f' + (fi + 1) + '-' : '';
    const fileLabel = multi ? (f.name || 'File ' + (fi + 1)) + ' · ' : '';
    const marks = [];
    let m;
    MARKER.lastIndex = 0;
    while ((m = MARKER.exec(text))) marks.push({ kind: m[1].toLowerCase(), n: m[2], at: m.index, end: m.index + m[0].length });
    if (marks.length) {
      const lead = text.slice(0, marks[0].at).trim();
      if (lead) pages.push({ id: prefix + 'intro', label: fileLabel + 'Intro', text: lead, file: fi });
      marks.forEach((mk, i) => {
        const body = text.slice(mk.end, i + 1 < marks.length ? marks[i + 1].at : text.length).trim();
        const short = mk.kind === 'slide' ? 's' : mk.kind === 'image' ? 'img' : 'p';
        const word = mk.kind === 'slide' ? 'Slide ' : mk.kind === 'image' ? 'Image ' : 'p. ';
        pages.push({ id: prefix + short + mk.n, label: fileLabel + word + mk.n, text: body, file: fi });
      });
    } else {
      const paras = text.split(/\n{2,}/);
      let cur = '', part = 0;
      const flush = () => {
        if (!cur.trim()) return;
        part++;
        pages.push({ id: prefix + 'pt' + part, label: fileLabel + 'Part ' + part, text: cur.trim(), file: fi });
        cur = '';
      };
      for (const p of paras) {
        if (cur && cur.length + p.length > 3000) flush();
        if (p.length > 4000) {
          // One enormous paragraph (common in pasted text): split on sentences.
          for (const s of splitSentences(p)) {
            if (cur && cur.length + s.length > 3000) flush();
            cur += (cur ? ' ' : '') + s;
          }
        } else {
          cur += (cur ? '\n\n' : '') + p;
        }
      }
      flush();
    }
  });
  return pages;
}

function chunkPages(pages, maxChars) {
  const chunks = [];
  let cur = [];
  let size = 0;
  for (const p of pages) {
    const len = p.text.length + 20;
    if (cur.length && size + len > maxChars) { chunks.push(cur); cur = []; size = 0; }
    cur.push(p);
    size += len;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function renderPages(list) {
  return list.map(p => '<<' + p.id + '>>\n' + (p.text || '(no text on this page)')).join('\n\n');
}

// ── 2. Inventory ────────────────────────────────────────────────────────────

const SYS_INVENTORY = [
  'You build a complete inventory of everything a student must learn from a piece of course material.',
  'You are given PAGES, each starting with an id like <<p12>>. Extract from those pages only.',
  'Rules:',
  '- Be exhaustive. One entry per distinct testable item: every definition, fact, number (with its unit), named example or case study (with its dates and figures), list (keep every member), process or sequence (steps in order), comparison, cause and effect, equation (exact), classification, and every row of a table.',
  '- Never merge two different facts into one entry, and never drop a number, date, unit, qualifier or exception.',
  '- Split lists and tables: when members carry their own information (each layer of the Earth, each type of boundary, each row of a table, each named example with its date or figures), give every member its own entry.',
  '- Labels on a map or diagram that are only names, with nothing else said about them (places, regions, parts), are ONE entry that lists them together — never one entry per name.',
  '- statement: one or two complete sentences that make sense on their own and say what the source says, as close to its wording as possible. Slides are written in fragments ("Aphotic (no sunlight)", "High P and T"); turn each fragment into a full sentence using the words around it, never into a question. Use the source\'s own definitions.',
  '- Add NOTHING that is not on the pages: no outside examples, no background knowledge, no mechanisms the source does not give.',
  '- keywords: 1 to 4 terms copied exactly from the statement that a study item teaching it must mention: the key term itself plus every proper name, named example and key number in it (e.g. ["Tambora", "1815", "0.4"] or ["calcite", "CaCO3"]). Not generic words.',
  '- importance: core (central idea or definition), supporting (detail a test could ask), detail (minor example or aside), or admin (how the course is run, not the subject: dates, deadlines, rooms, schedules, grading, policies, contact details, office hours, the names of instructors, TAs or students).',
  '- A list of people\'s names (TAs, group members, a class list) is ONE entry that lists them together.',
  '- page: the id of the page the item is on.',
  '- Group entries under the source\'s own headings or slide titles, in source order.',
  '- Text marked CONTEXT is only there to help you understand the first page. Do not extract from it.',
  'Return JSON: {"sections":[{"heading":"...","items":[{"name":"short label","kind":"definition|fact|number|example|list|process|comparison|cause_effect|equation|table_row|classification","statement":"...","keywords":["..."],"importance":"core|supporting|detail|admin","page":"p12"}]}]}',
].join('\n');

function dedupeConcepts(concepts) {
  const out = [];
  const seen = new Map();
  for (const c of concepts) {
    const key = norm(c.name) + '|' + norm(c.statement).slice(0, 90);
    const loose = norm(c.name) + '|' + c.page;
    const prev = seen.get(key) || seen.get(loose);
    if (prev) {
      if ((c.statement || '').length > (prev.statement || '').length) Object.assign(prev, c, { id: prev.id });
      continue;
    }
    seen.set(key, c);
    seen.set(loose, c);
    out.push(c);
  }
  return out;
}

// ── Verification ────────────────────────────────────────────────────────────

const SYS_VERIFY = [
  'You check study material against the course source it was made from. For each numbered ITEM decide:',
  'S = everything factual in it is stated in the SOURCE, or is a faithful restatement or a direct consequence of what the source says.',
  'N = it adds a specific fact, number, name, example, mechanism, step or application that the SOURCE does not contain — even if it is true in the real world.',
  'C = it contradicts the SOURCE, or changes one of its definitions, numbers or units.',
  'G = it has no factual content (generic framing such as "this matters for understanding ecosystems").',
  'Items may be written in a different language from the source; judge the meaning. For quiz items, judge the stated correct answer and explanation.',
  'An item starting "MISCONCEPTION" states a belief that is wrong. S if the SOURCE shows that belief is wrong or names it as a misconception (and any correction given agrees with the SOURCE); C if the SOURCE says the belief is actually true, or the correction contradicts it; N if the SOURCE does not address it.',
  // The short reason comes first: asked for the letter alone, gpt-4o-mini
  // marked correct arithmetic ("1 ATP per turn, two turns: 2 ATP") as C.
  'Before each verdict write a short "why" (under 15 words): the source fact it rests on, and for numbers the arithmetic.',
  'Return JSON {"v":[{"i":1,"why":"...","v":"S"},...]} with one entry for every item number.',
].join('\n');

async function verifyClaims(call, limit, claims, pageText, langNote, hardStop, tag) {
  // claims: [{text, pages:[ids]}] → verdict letter per claim ('?' if unknown).
  const verdicts = claims.map(() => '?');
  const BATCH = 25;
  const jobs = [];
  for (let i = 0; i < claims.length; i += BATCH) {
    const slice = claims.slice(i, i + BATCH);
    const ids = new Set();
    slice.forEach(c => (c.pages || []).forEach(id => ids.add(id)));
    // Neighbouring pages too: a fact split across a slide break, or cited one
    // page off, should not be marked as invented.
    const src = pageText.contextFor(Array.from(ids), 1, 14000);
    jobs.push(limit(async () => {
      if (hardStop && Date.now() > hardStop) return;   // left unchecked, and counted as such
      const list = slice.map((c, k) => (k + 1) + '. ' + String(c.text).slice(0, 700)).join('\n');
      try {
        const r = await call({ model: MODEL_FAST, system: SYS_VERIFY + (langNote || ''), temperature: 0, maxTokens: 2500, tag: tag || 'check',
          user: 'SOURCE:\n' + src + '\n\nITEMS:\n' + list });
        for (const e of (r && r.v) || []) {
          if (e && e.i >= 1 && e.i <= slice.length && /^[SNCG]$/.test(e.v)) verdicts[i + e.i - 1] = e.v;
        }
      } catch (e) { /* unverified items are kept, and counted as unchecked */ }
    }));
  }
  await Promise.all(jobs);
  return verdicts;
}

// ── Coverage ────────────────────────────────────────────────────────────────

// Only keywords that actually occur in the concept's own wording count. The
// mapper sometimes offers a label ("prevention message") for a statement that
// says "best to prevent release" — a keyword no study item will ever repeat,
// which made the point look permanently uncovered even after it was added.
function keywordsOf(c) {
  const own = norm((c.name || '') + ' ' + (c.statement || ''));
  const k = (Array.isArray(c.keywords) ? c.keywords : []).map(norm).filter(x => x.length >= 2 && own.includes(x));
  if (k.length) return k.slice(0, 4);
  return norm(c.statement || c.name).split(' ').filter(w => w.length > 4 && !STOP.has(w)).sort((a, b) => b.length - a.length).slice(0, 2);
}

/** A concept is taught by an item that mentions all of its keywords — the
 *  term plus its names and numbers, so a card about one earthquake does not
 *  count for the whole table. An item that cites the concept by id may miss
 *  one keyword of three or more (a paraphrased name), never more. */
function coveredBy(concept, items, idOnly) {
  // Output in another language never repeats the source's own words, so a
  // keyword match would report 0% for a perfectly good Spanish set.
  if (idOnly) return items.some(it => (it.ids || []).includes(concept.id));
  const kws = keywordsOf(concept);
  if (!kws.length) return items.some(it => (it.ids || []).includes(concept.id));
  return items.some(it => {
    const t = it.norm;
    const hits = kws.filter(k => t.includes(k)).length;
    if (hits === kws.length) return true;
    return kws.length >= 3 && hits >= kws.length - 1 && (it.ids || []).includes(concept.id);
  });
}

// ── The pipeline ────────────────────────────────────────────────────────────

/**
 * @param o.files        [{name, textContent}] — text already page-marked by the browser
 * @param o.images       OpenAI image_url blocks for uploaded pictures
 * @param o.modes        subset of ['notes','flashcards','quiz']
 * @param o.apiKey       OpenAI key
 * @param o.difficulty   'easy'|'medium'|'hard'
 * @param o.langInstr    appended to generation prompts ('' for English)
 * @param o.deadline     epoch ms after which no new work starts
 * @param o.progress     async (text, partial) => void
 * @param o.meta         {lowTextPages:[...], visualPages:[...]} from the browser
 */
async function runGrounded(o) {
  const meter = o.meter || makeMeter();
  const call = makeCaller(o.apiKey, meter);
  // 24 at once. The account allows 2M tokens and 5,000 requests a minute on
  // gpt-4o-mini; a big upload at 24 uses well under half of that, so two
  // big uploads at the same moment still fit. 429s back off and retry.
  const limit = makeLimiter(24);
  const want = new Set(o.modes);
  const lang = o.langInstr || '';
  const progressOut = o.progress || (async () => {});
  // Step timing: every progress message marks where the pipeline is, so the
  // time between the first message of one step and the next is that step's
  // cost. "Writing notes (3 of 8 parts)…" and "(4 of 8…)" are the same step.
  const t0 = Date.now();
  const stageStarts = [];
  const stageOf = text => String(text || '').replace(/\s*\(.*$/, '').replace(/[0-9]+/g, 'N').replace(/…|\.\.\./g, '').trim();
  // Notes, cards and quiz are written side by side. Each keeps its own step
  // for timing, but the student sees one count for all of them, so the
  // message doesn't flip between "Writing notes" and "Writing quiz questions".
  const writing = {};
  const progress = async (text, partial) => {
    const name = stageOf(text);
    if (name && !stageStarts.some(x => x.name === name)) stageStarts.push({ name, at: Date.now() });
    const m = /^Writing (notes|flashcards|quiz questions) \((\d+) of (\d+) parts\)/.exec(String(text || ''));
    if (m) {
      writing[m[1]] = { done: Number(m[2]), total: Number(m[3]) };
      const kinds = ['notes', 'flashcards', 'quiz'].filter(k => want.has(k)).length || 1;
      const seen = Object.values(writing);
      const per = Math.max(...seen.map(x => x.total));
      const total = Math.max(seen.reduce((n, x) => n + x.total, 0), per * kinds);
      const done = seen.reduce((n, x) => n + x.done, 0);
      return progressOut('Writing your study set (' + done + ' of ' + total + ' parts)…', partial);
    }
    return progressOut(text, partial);
  };
  const stageTiming = () => {
    const end = Date.now(); const out = {};
    // Several steps run side by side (notes, cards, quiz); each is timed from
    // its first message to the next new step's first message.
    stageStarts.forEach((st, i) => { const next = stageStarts[i + 1]; out[st.name] = Math.round(((next ? next.at : end) - st.at) / 100) / 10; });
    out.total = Math.round((end - t0) / 100) / 10;
    return out;
  };
  const deadline = o.deadline || (Date.now() + 11 * 60 * 1000);
  // Netlify ends a background function at 15 minutes and keeps nothing that
  // was not saved. No call starts after this, so there is always time left to
  // write what was made — partial and labelled as partial, never lost.
  const hardStop = o.hardStop || (deadline + 90 * 1000);
  meter.hardStop = hardStop;
  const warnings = [];

  // ── 0. A saved map of this exact file ─────────────────────────────────────
  // Steps 1-2 (reading images, mapping every testable item, checking the map)
  // depend only on the file. Regenerating a mode, or adding one later, used to
  // pay for all of it again; with a saved map it starts at step 3. Keyed on
  // the file's exact contents, so any change to the file maps it afresh.
  const mapKey = o.mapCache ? mapKeyFor(o.files || [], o.images || []) : null;
  let cachedMap = null;
  if (mapKey) {
    try { cachedMap = await o.mapCache.get(mapKey); } catch (e) { cachedMap = null; }
    if (!cachedMap || cachedMap.v !== MAP_VERSION || !Array.isArray(cachedMap.pages) || !Array.isArray(cachedMap.concepts)) cachedMap = null;
  }
  let mapComplete = true;   // only a complete, error-free map is saved

  // ── 1. Pages, plus transcribed images ─────────────────────────────────────
  const pages = cachedMap ? cachedMap.pages.map(p => Object.assign({}, p)) : toPages(o.files || []);
  const images = o.images || [];
  if (images.length && !cachedMap) {
    await progress('Reading your images…');
    const out = await Promise.all(images.map((img, i) => limit(async () => {
      try {
        const r = await call({ model: MODEL_VISION, maxTokens: 3000, timeoutMs: 120000, tag: 'images',
          system: 'Transcribe everything a student would need from this image of course material: all text in reading order, every label on any diagram with what it points to, every table as rows, every equation exactly. Then describe what any diagram or chart shows (relationships, arrows, axes, trends). Do not add information that is not in the image. If part of it is unreadable, say which part. Return JSON {"text":"...","unreadable":"..."}',
          user: [{ type: 'text', text: 'Image ' + (i + 1) }, img] });
        return { id: 'img' + (i + 1), label: 'Image ' + (i + 1), text: String((r && r.text) || ''), unreadable: r && r.unreadable };
      } catch (e) { return { id: 'img' + (i + 1), label: 'Image ' + (i + 1), text: '', failed: true }; }
    })));
    out.forEach(p => {
      if (p.text.trim()) pages.push({ id: p.id, label: p.label, text: p.text, file: -1 });
      if (p.failed) { warnings.push(p.label + ' could not be read.'); mapComplete = false; }
      else if (p.unreadable && String(p.unreadable).trim()) warnings.push(p.label + ': ' + String(p.unreadable).slice(0, 160));
    });
  }
  const byId = new Map(pages.map((p, i) => [p.id, Object.assign(p, { order: i })]));
  const pageText = {
    contextFor(ids, spread, maxChars) {
      const idx = new Set();
      ids.forEach(id => { const p = byId.get(id); if (!p) return; for (let d = -spread; d <= spread; d++) idx.add(p.order + d); });
      if (!idx.size) return renderPages(pages).slice(0, maxChars);
      const picked = Array.from(idx).filter(i => i >= 0 && i < pages.length).sort((a, b) => a - b).map(i => pages[i]);
      let txt = renderPages(picked);
      if (txt.length > maxChars) txt = renderPages(pages.filter(p => ids.includes(p.id))).slice(0, maxChars);
      return txt;
    },
  };
  const labelOf = id => (byId.get(id) || {}).label || id;

  // ── 2. Inventory ──────────────────────────────────────────────────────────
  const processedPages = new Set();
  let concepts = [];
  let droppedCount = 0;
  if (cachedMap) {
    concepts = cachedMap.concepts.map(c => Object.assign({}, c));
    droppedCount = cachedMap.dropped || 0;
    (cachedMap.processed || []).forEach(id => processedPages.add(id));
    (cachedMap.warnings || []).forEach(w => warnings.push(w));
    await progress('Using the saved map of this file…');
  } else {
  const chunks = chunkPages(pages, 5000);
  const sectionsRaw = [];
  let mapped = 0;
  await progress('Mapping your material (0 of ' + chunks.length + ' parts)…');
  const invResults = await Promise.all(chunks.map((chunk, ci) => limit(async () => {
    if (Date.now() > deadline) { mapComplete = false; return null; }
    const prev = ci > 0 ? chunks[ci - 1][chunks[ci - 1].length - 1] : null;
    const context = prev ? 'CONTEXT (end of the previous page, do not extract):\n' + prev.text.slice(-700) + '\n\n' : '';
    try {
      const r = await call({ model: MODEL_FAST, system: SYS_INVENTORY, maxTokens: 9000, timeoutMs: 170000, tag: 'map',
        user: context + 'PAGES:\n' + renderPages(chunk) });
      chunk.forEach(p => processedPages.add(p.id));
      mapped++;
      await progress('Mapping your material (' + mapped + ' of ' + chunks.length + ' parts)…');
      return (r && r.sections) || [];
    } catch (e) {
      warnings.push('Could not map ' + chunk.map(p => p.label).join(', ') + ' (' + e.message + ').');
      mapComplete = false;
      return null;
    }
  })));
  invResults.forEach(secs => { if (secs) sectionsRaw.push(...secs); });

  // Second pass, line by line. The map is only as complete as the model was
  // thorough, and on a 59-slide chapter it skimmed whole slides one run in
  // three and single lines most runs. So every line of every page is checked
  // against what was mapped: a line whose content words are mostly absent
  // from the map of its page (and the pages either side) was skipped, and is
  // re-extracted on its own. Deterministic — no model decides what is missing.
  const statementsByPage = new Map();
  sectionsRaw.forEach(sec => (sec.items || []).forEach(it => {
    if (!it || !it.page) return;
    statementsByPage.set(it.page, (statementsByPage.get(it.page) || '') + ' ' + norm((it.name || '') + ' ' + (it.statement || '') + ' ' + (it.keywords || []).join(' ')));
  }));
  const missedByPage = new Map();
  pages.forEach((p, i) => {
    if (!processedPages.has(p.id)) return;
    const near = [pages[i - 1], p, pages[i + 1]].filter(Boolean).map(x => statementsByPage.get(x.id) || '').join(' ');
    const have = new Set(near.split(' ').map(stem));
    const missed = fragmentsOf(p.text).filter(f => {
      const words = contentWords(f);
      if (words.length < 2) return false;
      const found = words.filter(w => have.has(w)).length;
      return found / words.length < 0.6;
    });
    if (missed.length) missedByPage.set(p.id, missed);
  });
  if (missedByPage.size && Date.now() < deadline) {
    const targets = pages.filter(p => missedByPage.has(p.id));
    await progress('Re-reading ' + targets.length + ' page' + (targets.length === 1 ? '' : 's') + ' for lines the first pass skipped…');
    const again = await Promise.all(chunkPages(targets, 3000).map(chunk => limit(async () => {
      const lines = chunk.map(p => '<<' + p.id + '>>\n' + missedByPage.get(p.id).map(f => '- ' + f).join('\n')).join('\n\n');
      try {
        const r = await call({ model: MODEL_FAST, system: SYS_INVENTORY, maxTokens: 5000, timeoutMs: 120000, tag: 'map',
          user: 'An earlier pass skipped the LINES below. Extract the testable items they contain (use the full page for context; do not re-extract anything else).\n\nLINES:\n' + lines + '\n\nPAGES:\n' + renderPages(chunk) });
        return (r && r.sections) || [];
      } catch (e) { mapComplete = false; return []; }
    })));
    again.forEach(secs => sectionsRaw.push(...secs));
  } else if (missedByPage.size) {
    mapComplete = false;
  }

  const validIdsMap = new Set(pages.map(p => p.id));
  sectionsRaw.forEach(sec => {
    (sec.items || []).forEach(it => {
      if (!it || !it.statement) return;
      const page = validIdsMap.has(it.page) ? it.page : null;
      concepts.push({
        name: String(it.name || it.statement).slice(0, 120),
        kind: it.kind || 'fact',
        statement: String(it.statement),
        keywords: Array.isArray(it.keywords) ? it.keywords.slice(0, 4).map(String) : [],
        importance: ['core', 'supporting', 'detail', 'admin'].includes(it.importance) ? it.importance : 'supporting',
        page, section: String(sec.heading || ''),
      });
    });
  });
  // Items without a usable page id are kept and placed by their section.
  concepts.forEach((c, i) => { c.order = c.page ? byId.get(c.page).order : (i > 0 ? concepts[i - 1].order || 0 : 0); });
  concepts.sort((a, b) => a.order - b.order);
  concepts = dedupeConcepts(concepts);

  // Check the inventory itself, since everything downstream is built from it.
  await progress('Checking the map against your material…');
  const invVerdicts = await verifyClaims(call, limit,
    concepts.map(c => ({ text: c.name + ': ' + c.statement, pages: c.page ? [c.page] : [] })), pageText, '', hardStop, 'map');
  if (invVerdicts.some(v => v === '?')) mapComplete = false;
  droppedCount = concepts.filter((c, i) => invVerdicts[i] === 'N' || invVerdicts[i] === 'C').length;
  const droppedNames = concepts.filter((c, i) => invVerdicts[i] === 'N' || invVerdicts[i] === 'C').map(c => c.page + ' ' + c.name);
  concepts = concepts.filter((c, i) => !(invVerdicts[i] === 'N' || invVerdicts[i] === 'C'));
  // Lines both passes missed go in as written (see rescueMissedLines).
  const rescued = rescueMissedLines(pages, concepts, processedPages);
  if (rescued.length) {
    rescued.forEach(c => { c.order = byId.get(c.page).order; });
    concepts = concepts.concat(rescued).sort((a, b) => (a.order || 0) - (b.order || 0));
  }
  // Why a point is missing is otherwise invisible: say what the map dropped
  // and what it had to rescue, in the function log.
  console.log(JSON.stringify({ event: 'map_audit', concepts: concepts.length, dropped: droppedNames.slice(0, 40), rescued: rescued.map(c => c.page + ' ' + c.name).slice(0, 40) }));
  concepts.forEach((c, i) => { c.id = 'C' + (i + 1); });
  if (mapKey && mapComplete && concepts.length) {
    try {
      await o.mapCache.set(mapKey, {
        v: MAP_VERSION, at: Date.now(),
        pages: pages.map(p => ({ id: p.id, label: p.label, text: p.text, file: p.file })),
        processed: Array.from(processedPages), concepts, dropped: droppedCount, rescued: rescued.length,
        warnings: warnings.slice(),
      });
    } catch (e) { /* saving is an optimisation; the run goes on */ }
  }
  }
  const validIds = new Set(pages.map(p => p.id));
  // Course logistics (dates, rooms, grading, policies, staff) are kept out of
  // the flashcards and the quiz and go into one compact Course info box at the
  // end of the notes. The model tags them; a strict pattern check also catches
  // maps saved before the tag existed. A file that is nearly all logistics
  // (a syllabus) is studied as it is.
  concepts.forEach(c => { if (c.importance !== 'admin' && isAdminConcept(c)) c.importance = 'admin'; });
  // A slide that is mostly logistics is a logistics slide: its few other
  // lines (a room, a name) go with it.
  const byPage = new Map();
  concepts.forEach(c => { if (!c.page) return; if (!byPage.has(c.page)) byPage.set(c.page, []); byPage.get(c.page).push(c); });
  byPage.forEach(list => { const a = list.filter(c => c.importance === 'admin').length; if (a && a * 2 >= list.length) list.forEach(c => { c.importance = 'admin'; }); });
  const contentConcepts = concepts.filter(c => c.importance !== 'admin');
  const studyConcepts = contentConcepts.length >= 6 ? contentConcepts : concepts;
  const adminConcepts = studyConcepts === concepts ? [] : concepts.filter(c => c.importance === 'admin');
  const conceptById = new Map(concepts.map(c => [c.id, c]));
  // A deck and a quiz a student can finish, whatever the file's size: about
  // 0.8 cards and 0.6 questions per page (266 pages → ~210 / ~160).
  // Flashcards also get one card per core point, so studying only the deck
  // covers 90%+ of the file (a 62-page lecture with 177 core points used to
  // stop at 50 cards, about 40%). Capped at 300 so a huge file stays finishable.
  const coreCount = studyConcepts.filter(c => c.importance === 'core').length;
  // Cards and questions cover the main points AND their supporting details, so
  // a student who only uses the deck or the quiz still meets the whole lecture.
  const testable = studyConcepts.filter(c => c.importance === 'core' || c.importance === 'supporting');
  const capFor = mode => mode === 'flashcards'
    ? Math.max(30, Math.min(300, Math.max(Math.round(pages.length * 0.8), Math.round(testable.length * 1.2))))
    : Math.max(20, Math.min(250, Math.max(Math.round(pages.length * 0.6), Math.round(testable.length * 1.1))));

  // Groups of consecutive concepts — what one generation call works from.
  // A group is never cut in the middle of a page while there is headroom
  // (up to 1.6x the limit): a slide split across two calls came back as two
  // sections with near-identical headings — "Atoms and Elements" and "Atoms
  // and Elements Are Chemical Building Blocks", both on p. 7.
  function groupConcepts(list, maxItems, maxChars) {
    const groups = [];
    let cur = [], size = 0;
    for (const c of list) {
      const len = c.statement.length + c.name.length + 40;
      const full = cur.length >= maxItems || size + len > maxChars;
      const samePage = cur.length && c.page && cur[cur.length - 1].page === c.page;
      const roomToFinishPage = cur.length < maxItems * 1.6 && size + len <= maxChars * 1.6;
      if (cur.length && full && !(samePage && roomToFinishPage)) { groups.push(cur); cur = []; size = 0; }
      cur.push(c);
      size += len;
    }
    if (cur.length) groups.push(cur);
    return groups;
  }
  const conceptLines = g => g.map(c => c.id + ' [' + c.page + '] (' + c.kind + ', ' + c.importance + ') ' + c.name + ': ' + c.statement).join('\n');
  const pagesOfGroup = g => Array.from(new Set(g.map(c => c.page).filter(Boolean)));

  const results = {};
  const report = { modes: {}, verification: {}, gapFilled: {} };

  // ── 3. Generation ─────────────────────────────────────────────────────────
  const GROUND_RULES = [
    'GROUNDING RULES — these override everything else:',
    '- Use ONLY the SOURCE pages and the INVENTORY below. The student will be tested on this material, so anything not in it is noise or worse.',
    '- Keep the source\'s definitions, numbers, units, dates, equations and qualifiers exactly. Do not round, generalise or "correct" them.',
    '- Do not add outside examples, case studies, mechanisms, history or applications. If the source gives no example for something, give none.',
    '- Cite the page id(s) each item comes from.',
  ].join('\n');

  const genJobs = [];

  // Notes
  if (want.has('notes')) {
    const groups = groupConcepts(studyConcepts, 30, 6500);
    const sectionsOut = new Array(groups.length);
    let done = 0;
    genJobs.push(Promise.all(groups.map((g, gi) => limit(async () => {
      if (Date.now() > deadline) return;
      const ids = pagesOfGroup(g);
      try {
        const r = await call({ tag: 'notes', model: MODEL_FAST, maxTokens: 12000, timeoutMs: 170000, temperature: 0.3,
          system: 'You write study notes a student actually wants to read: clear, friendly and easy to scan, like the notes of the best student in the class. Every fact comes from the course material.\n' + GROUND_RULES + lang,
          user: 'SOURCE PAGES:\n' + pageText.contextFor(ids, 0, 16000) +
            '\n\nINVENTORY (every one of these must appear in the notes):\n' + conceptLines(g) +
            '\n\nWrite notes for this part of the material.\n' +
            'STRUCTURE\n' +
            '- Follow the source\'s own headings and order: one section per heading or slide topic. A section normally holds several points; never split one idea into its own tiny section. Consecutive slides that each show one example of the same idea (one species, case or person per slide) are ONE section that explains the idea and lists the examples.\n' +
            '- overview: ONE plain-language sentence giving the big idea of the section (it is shown as "In short"). Never begin with "This section".\n' +
            '- bullets: the main body. Each bullet teaches one point in one or two short sentences and starts with the key term in **bold**, then a colon. Example: "**Carrying capacity (K)**: the largest population the environment can sustain." The bold part is the term itself (a name or concept from the source), never a label that the sentence then repeats: not "**Chemical energy storage**: Photosynthesis stores chemical energy" but "**Photosynthesis**: stores chemical energy and adds biomass". Put every fact, number and step from the inventory in a bullet.\n' +
            '- content: one to three sentences, written for a student who missed the lecture, that explain how this section\'s points fit together and what its heading means, using the source\'s own facts (e.g. "Because every energy conversion loses some heat (2nd law), the total amount of energy stays the same but less of it can do work: that loss of quality is entropy."). Never repeat the overview or a bullet. Use "" only for a section with a single point.\n' +
            '- Write complete sentences that make sense on their own. Never copy slide fragments ("Relative humidity.", "Example: climate") and never write a bullet that only repeats its bold term.\n' +
            '- keyTerms: each definition from the source, word for word where possible.\n' +
            '- formulas: every equation or chemical reaction in the source (it has = or →), written exactly, with "where" lines explaining each symbol using the source\'s own words. A number or a fact is not a formula: it goes in a bullet. [] when there are none.\n' +
            '- table: whenever the source sets two or more things side by side on the same features (closed vs open systems, three types of boundary, r vs K strategies). Columns are the features; each row is one thing; every cell states only what the source says ("" when the source is silent). Otherwise null.\n' +
            '- examples: every example, case or named instance the source gives for this section (a place, species, event or object), each as a short sentence saying what it shows. Examples go here, not in the bullets. [] when it has none.\n' +
            '- Pictures: when a page includes "From the page image", teach what the picture shows (a pattern, a comparison, the parts it labels and what they do). Never describe its colours, legend, arrows or layout.\n' +
            '- beyondSource: when the source names a term, process or example without explaining it (a slide that just says "Example: rain shadow"), add ONE short plain clarification so the student is not left guessing; each entry must say plainly that it is not from the material. Otherwise [].\n' +
            'TONE\n' +
            '- Short sentences, plain words, active voice. Explain the way a good tutor talks, not the way a textbook reads.\n' +
            '- No filler and no padding: never write "it is important to note", "plays a crucial role", "in conclusion", "this highlights" or sentences about why a topic matters unless the source says so.\n' +            '- Never praise or rank a thing the source only names ("X is a notable species", "an important organism in ecology", "showcasing the diversity of life"). If a slide only names something, state the name and exactly what the source says about it.\n' +
            '- Never say the same thing twice in a section.\n' +
            '- Never write inventory ids (like C12) in any text field; they belong only in conceptIds.\n' +
            '- Cover everything in the inventory; do not summarise away details.\n' +
            'Return JSON {"sections":[{"heading":"...","pages":["p12"],"conceptIds":["C3"],"overview":"...","bullets":["**Term**: ..."],"content":"","keyTerms":[{"term":"...","definition":"..."}],"formulas":[{"expr":"dN/dt = rN","where":["N = population size"]}],"table":null,"examples":["..."],"applications":[],"causeEffect":"","keyTakeaway":"","beyondSource":[]}]}' });
        // A null in the list threw and lost the whole part (p. 22-30 of a real chapter).
        sectionsOut[gi] = ((r && Array.isArray(r.sections) && r.sections) || []).filter(s => s && typeof s === 'object').map(s => Object.assign(s, { _g: gi }));
      } catch (e) { warnings.push('Notes for ' + ids.map(labelOf).join(', ') + ' failed (' + e.message + ').'); sectionsOut[gi] = []; }
      done++;
      await progress('Writing notes (' + done + ' of ' + groups.length + ' parts)…');
    }))).then(() => { results.notes = { sections: [].concat(...sectionsOut.filter(Boolean)) }; }));
  }

  // Flashcards — one per testable item, split where an item holds several facts.
  if (want.has('flashcards')) {
    const groups = groupConcepts(studyConcepts, 22, 5000);
    const out = new Array(groups.length);
    let done = 0;
    genJobs.push(Promise.all(groups.map((g, gi) => limit(async () => {
      if (Date.now() > deadline) return;
      const ids = pagesOfGroup(g);
      // A deck a student can actually finish: a card for each key idea, with
      // its related details inside the answer rather than on cards of their
      // own. 266 slides used to give 1,051 cards.
      const core = g.filter(c => c.importance === 'core').length;
      const supporting = g.filter(c => c.importance === 'supporting').length;
      const n = Math.max(2, Math.min(16, core + supporting));
      try {
        const r = await call({ tag: 'flashcards', model: MODEL_FAST, maxTokens: 9000, timeoutMs: 170000, temperature: 0.3,
          system: 'You write flashcards that each test exactly one thing from the course material.\n' + GROUND_RULES + lang,
          user: 'SOURCE PAGES:\n' + pageText.contextFor(ids, 0, 12000) + '\n\nINVENTORY:\n' + conceptLines(g) +
            '\n\nWrite about ' + n + ' flashcards: one for each key idea in this material.\n' +
            '- Every core and every supporting item gets its own card. Minor details only when they are something a test would ask.\n' +
            '- front: one clear question with one correct answer. Vary the form: definition, why, how, compare, which-example, what-number.\n' +
            '- back: explain the answer in plain words a student understands, in one to three short sentences. Keep every term, name and number exactly as the source has it, but do not just copy the slide sentence.\n' +
            '- No two cards may test the same thing.\n' +
            'Return JSON {"cards":[{"front":"...","back":"...","conceptIds":["C3"],"page":"p12","difficulty":"easy|medium|hard","bloom":"remember|understand|apply|analyze|evaluate|create","topic":"source heading","subtopic":"..."}]}' });
        out[gi] = ((r && Array.isArray(r.cards) && r.cards) || []).filter(c => c && typeof c === 'object');
      } catch (e) { warnings.push('Flashcards for ' + ids.map(labelOf).join(', ') + ' failed (' + e.message + ').'); out[gi] = []; }
      done++;
      await progress('Writing flashcards (' + done + ' of ' + groups.length + ' parts)…');
    }))).then(() => { results.flashcards = { cards: [].concat(...out.filter(Boolean)) }; }));
  }

  // Quiz — questions follow the amount of material, across Bloom levels.
  if (want.has('quiz')) {
    const groups = groupConcepts(studyConcepts, 20, 4500);
    const out = new Array(groups.length);
    let done = 0;
    const diff = String(o.difficulty || 'medium').toLowerCase();
    genJobs.push(Promise.all(groups.map((g, gi) => limit(async () => {
      if (Date.now() > deadline) return;
      const ids = pagesOfGroup(g);
      // A question for each core idea and some supporting ones: enough to test
      // the material, few enough to finish (it used to be 982 for 266 slides).
      const core = g.filter(c => c.importance === 'core').length;
      const supporting = g.filter(c => c.importance === 'supporting').length;
      const n = Math.max(2, Math.min(14, core + Math.round(supporting * 0.8)));
      try {
        const r = await call({ tag: 'quiz', model: MODEL_FAST, maxTokens: 9000, timeoutMs: 170000, temperature: 0.4,
          system: 'You write fair, unambiguous multiple-choice questions from course material.\n' + GROUND_RULES + lang,
          user: 'SOURCE PAGES:\n' + pageText.contextFor(ids, 0, 12000) + '\n\nINVENTORY:\n' + conceptLines(g) +
            '\n\nWrite ' + n + ' multiple-choice questions on this material. Overall difficulty: ' + diff + '.\n' +
            '- Give every core item a question and most supporting items one too; spread the questions across the items rather than repeating one.\n' +
            '- Mix levels: recall of definitions and facts, conceptual understanding, application to a scenario, comparison, cause and effect, analysis.\n' +
            '- Exactly one option is correct according to the source. The three distractors are plausible — drawn from related terms in the material — but clearly wrong by the source.\n' +
            '- Plain, direct wording. No trick phrasing, no "all of the above".\n' +
            '- Each question is one clear sentence a professor would actually ask. Name the thing being asked about once, and never repeat the same phrase within a question (write "What separates r-selected from K-selected species?", not "What type of life histories are r- and K-selected life histories distinguished by?").\n' +
            '- Every core item gets at least one question that tests its specific details (its traits, steps, numbers or examples), not only its name.\n' +
            '- explanation: why the answer is right according to the source, and why the tempting wrong options are wrong.\n' +
            'Return JSON {"questions":[{"question":"...","options":["A) ...","B) ...","C) ...","D) ..."],"correct":0,"explanation":"...","conceptIds":["C3"],"page":"p12","difficulty":"Easy|Medium|Hard","bloom":"remember|understand|apply|analyze|evaluate|create","topic":"source heading","subtopic":"..."}]}' });
        out[gi] = ((r && Array.isArray(r.questions) && r.questions) || []).filter(q => q && Array.isArray(q.options) && q.options.length >= 2 && Number.isInteger(q.correct) && q.correct >= 0 && q.correct < q.options.length);
      } catch (e) { warnings.push('Quiz questions for ' + ids.map(labelOf).join(', ') + ' failed (' + e.message + ').'); out[gi] = []; }
      done++;
      await progress('Writing quiz questions (' + done + ' of ' + groups.length + ' parts)…');
    }))).then(() => { results.quiz = { questions: [].concat(...out.filter(Boolean)) }; }));
  }

  await Promise.all(genJobs);
  if (results.notes && adminConcepts.length) results.notes.sections.push(courseInfoSection(adminConcepts));

  // ── 4. Verification ───────────────────────────────────────────────────────
  await progress('Checking every item against your material…');
  const langNote = lang ? '\nThe items may be in a different language from the source.' : '';
  const pagesOf = item => {
    const raw = [].concat(item.pages || [], item.page || []);
    const ok = raw.filter(id => validIds.has(id));
    if (ok.length) return ok;
    return Array.from(new Set((item.conceptIds || []).map(id => (conceptById.get(id) || {}).page).filter(Boolean)));
  };

  async function verifyCards() {
    const cards = (results.flashcards && results.flashcards.cards) || [];
    const v = await verifyClaims(call, limit, cards.map(c => ({ text: 'Q: ' + c.front + ' | A: ' + c.back, pages: pagesOf(c) })), pageText, langNote, hardStop, 'flashcards');
    const kept = cards.filter((c, i) => !(v[i] === 'N' || v[i] === 'C'));
    report.verification.flashcards = { checked: v.filter(x => x !== '?').length, removed: cards.length - kept.length, unchecked: v.filter(x => x === '?').length };
    results.flashcards = { cards: kept };
  }
  async function verifyQuiz() {
    const qs = (results.quiz && results.quiz.questions) || [];
    const v = await verifyClaims(call, limit, qs.map(q => ({ text: 'Q: ' + q.question + ' | Correct answer: ' + q.options[q.correct] + ' | Explanation: ' + (q.explanation || ''), pages: pagesOf(q) })), pageText, langNote, hardStop, 'quiz');
    const kept = qs.filter((q, i) => !(v[i] === 'N' || v[i] === 'C'));
    report.verification.quiz = { checked: v.filter(x => x !== '?').length, removed: qs.length - kept.length, unchecked: v.filter(x => x === '?').length };
    results.quiz = { questions: kept };
  }
  async function verifyNotes() {
    const secs = (results.notes && results.notes.sections) || [];
    const claims = [];
    secs.forEach((s, si) => {
      if (s.admin) return;
      const pg = pagesOf(s);
      const add = (field, idx, text) => { if (text && String(text).trim().length > 10) claims.push({ si, field, idx, text: String(text), pages: pg }); };
      add('overview', -1, s.overview);
      String(s.content || '').split(/\n{2,}/).forEach((para, pi) => {
        splitSentences(para).forEach((sent, k) => add('content', pi + ':' + k, sent));
      });
      (s.bullets || []).forEach((b, i) => add('bullets', i, b));
      (s.keyTerms || []).forEach((k, i) => add('keyTerms', i, (k.term || '') + ' — ' + (k.definition || k.def || '')));
      (s.examples || []).forEach((b, i) => add('examples', i, b));
      (s.applications || []).forEach((b, i) => add('applications', i, b));
      add('causeEffect', -1, s.causeEffect);
      add('keyTakeaway', -1, s.keyTakeaway);
      (Array.isArray(s.formulas) ? s.formulas : []).forEach((f, i) => add('formulas', i,
        'Equation: ' + (f && f.expr || '') + ((f && Array.isArray(f.where) && f.where.length) ? '. Where: ' + f.where.join('; ') : '')));
      const t = s.table;
      if (t && Array.isArray(t.columns) && Array.isArray(t.rows)) t.rows.forEach((row, i) => {
        if (!Array.isArray(row)) return;
        add('table', i, (t.caption ? t.caption + ' — ' : '') + row.map((cell, ci) => (ci ? (t.columns[ci] || '') + ': ' : '') + (cell || '')).filter(x => String(x).trim()).join('; '));
      });
    });
    const v = await verifyClaims(call, limit, claims, pageText, langNote, hardStop, 'notes');
    const drop = new Set();
    claims.forEach((c, i) => { if (v[i] === 'N' || v[i] === 'C') drop.add(c.si + '|' + c.field + '|' + c.idx); });
    secs.forEach((s, si) => {
      const gone = (f, i) => drop.has(si + '|' + f + '|' + i);
      if (gone('overview', -1)) s.overview = '';
      if (gone('causeEffect', -1)) s.causeEffect = '';
      if (gone('keyTakeaway', -1)) s.keyTakeaway = '';
      ['bullets', 'keyTerms', 'examples', 'applications', 'formulas'].forEach(f => {
        if (Array.isArray(s[f])) s[f] = s[f].filter((x, i) => !gone(f, i));
      });
      if (s.table && Array.isArray(s.table.rows)) {
        s.table.rows = s.table.rows.filter((r, i) => Array.isArray(r) && !gone('table', i));
        if (s.table.rows.length < 2 || !Array.isArray(s.table.columns) || s.table.columns.length < 2) s.table = null;
      } else s.table = null;
      s.content = String(s.content || '').split(/\n{2,}/).map((para, pi) =>
        splitSentences(para).filter((sent, k) => !gone('content', pi + ':' + k)).join(' ')
      ).filter(p => p.trim()).join('\n\n');
      // Disclosed clarifications stay, but only as clearly separate notes.
      s.beyondSource = (Array.isArray(s.beyondSource) ? s.beyondSource : []).map(String).filter(x => x.trim()).slice(0, 3);
    });
    report.verification.notes = { checked: v.filter(x => x !== '?').length, removed: drop.size, unchecked: v.filter(x => x === '?').length };
  }
  await Promise.all([
    want.has('flashcards') ? verifyCards() : null,
    want.has('quiz') ? verifyQuiz() : null,
    want.has('notes') ? verifyNotes() : null,
  ]);

  // ── 5. Coverage audit ─────────────────────────────────────────────────────
  const itemsFor = mode => {
    if (mode === 'notes') return ((results.notes && results.notes.sections) || []).map(s => ({
      ids: s.conceptIds || [],
      norm: norm([s.heading, s.overview, s.content, (s.bullets || []).join(' '),
        (s.keyTerms || []).map(k => k.term + ' ' + (k.definition || '')).join(' '),
        (s.examples || []).join(' '), (s.applications || []).join(' '), s.causeEffect, s.keyTakeaway,
        (s.formulas || []).map(f => (f && f.expr || '') + ' ' + ((f && f.where) || []).join(' ')).join(' '),
        s.table && Array.isArray(s.table.rows) ? s.table.rows.map(r => (r || []).join(' ')).join(' ') : ''].join(' ')),
    }));
    if (mode === 'flashcards') return ((results.flashcards && results.flashcards.cards) || []).map(c => ({ ids: c.conceptIds || [], norm: norm(c.front + ' ' + c.back) }));
    if (mode === 'quiz') return ((results.quiz && results.quiz.questions) || []).map(q => ({ ids: q.conceptIds || [], norm: norm(q.question + ' ' + q.options[q.correct] + ' ' + (q.explanation || '')) }));
    return [];
  };
  // The quiz is held to the core and supporting items: a question per minor
  // aside would bury the important ones.
  // Notes cover every item; cards and quiz must test every core idea (their
  // details live inside those cards and questions, and in the notes).
  const targetFor = mode => (mode === 'quiz' || mode === 'flashcards') ? testable : concepts;
  const translated = !!lang;
  const inBox = () => new Set([].concat(...(((results.notes || {}).sections) || []).filter(x => x.admin).map(x => x.conceptIds || [])));
  const missingFor = mode => { const items = itemsFor(mode); const box = mode === 'notes' ? inBox() : new Set(); return targetFor(mode).filter(c => !box.has(c.id) && !coveredBy(c, items, translated)); };

  // ── 6. Gap fill ───────────────────────────────────────────────────────────
  if (Date.now() < deadline) {
    await progress('Filling gaps…');
    const fills = [];

    if (want.has('notes') && results.notes) {
      // The verified inventory statement IS source-faithful text, so it can be
      // added directly — no new model call, nothing new to verify.
      const missing = missingFor('notes');
      const secs = results.notes.sections;
      const sectionForPage = page => {
        const order = page && byId.get(page) ? byId.get(page).order : -1;
        let best = null, bestD = Infinity;
        secs.forEach(s => {
          pagesOf(s).forEach(id => {
            const d = Math.abs((byId.get(id) || { order: 1e9 }).order - order);
            if (d < bestD) { bestD = d; best = s; }
          });
        });
        return best;
      };
      let added = 0;
      for (const c of missing) {
        let s = sectionForPage(c.page);
        if (!s) {
          s = { heading: c.section || 'Additional points', pages: c.page ? [c.page] : [], conceptIds: [], overview: '', content: '', bullets: [], keyTerms: [], examples: [], applications: [], causeEffect: '', keyTakeaway: '', beyondSource: [] };
          secs.push(s);
        }
        if (c.kind === 'definition') (s.keyTerms = s.keyTerms || []).push({ term: c.name, definition: c.statement });
        else (s.bullets = s.bullets || []).push(c.statement);
        (s.conceptIds = s.conceptIds || []).push(c.id);
        added++;
      }
      report.gapFilled.notes = added;
    }

    async function fillMode(mode) {
      const missing = missingFor(mode);
      if (!missing.length) { report.gapFilled[mode] = 0; return; }
      const groups = groupConcepts(missing, 20, 4500);
      const extra = [];
      await Promise.all(groups.map(g => limit(async () => {
        if (Date.now() > deadline) return;
        const ids = pagesOfGroup(g);
        try {
          if (mode === 'flashcards') {
            const r = await call({ tag: 'flashcards', model: MODEL_FAST, maxTokens: 6000, temperature: 0.2,
              system: 'You write flashcards that each test exactly one thing.\n' + GROUND_RULES + lang,
              user: 'SOURCE PAGES:\n' + pageText.contextFor(ids, 0, 10000) + '\n\nINVENTORY (each needs a card):\n' + conceptLines(g) +
                '\n\nWrite one card per item. The back explains it in plain words in one to three short sentences, keeping terms and numbers exact. Return JSON {"cards":[{"front":"...","back":"...","conceptIds":["C3"],"page":"p12","difficulty":"easy|medium|hard","bloom":"remember|understand|apply|analyze","topic":"...","subtopic":"..."}]}' });
            extra.push(...((r && r.cards) || []));
          } else {
            const r = await call({ tag: 'quiz', model: MODEL_FAST, maxTokens: 6000, temperature: 0.3,
              system: 'You write fair, unambiguous multiple-choice questions.\n' + GROUND_RULES + lang,
              user: 'SOURCE PAGES:\n' + pageText.contextFor(ids, 0, 10000) + '\n\nINVENTORY (each needs a question):\n' + conceptLines(g) +
                '\n\nWrite one question per item: one correct option by the source, three plausible distractors from the material, and an explanation. Return JSON {"questions":[{"question":"...","options":["A) ...","B) ...","C) ...","D) ..."],"correct":0,"explanation":"...","conceptIds":["C3"],"page":"p12","difficulty":"Easy|Medium|Hard","bloom":"remember|understand|apply|analyze","topic":"...","subtopic":"..."}]}' });
            extra.push(...((r && r.questions) || []).filter(q => Array.isArray(q.options) && q.options.length >= 2 && Number.isInteger(q.correct) && q.correct >= 0 && q.correct < q.options.length));
          }
        } catch (e) { /* the gap stays in the report */ }
      })));
      if (!extra.length) { report.gapFilled[mode] = 0; return; }
      const claims = mode === 'flashcards'
        ? extra.map(c => ({ text: 'Q: ' + c.front + ' | A: ' + c.back, pages: pagesOf(c) }))
        : extra.map(q => ({ text: 'Q: ' + q.question + ' | Correct answer: ' + q.options[q.correct] + ' | Explanation: ' + (q.explanation || ''), pages: pagesOf(q) }));
      const v = await verifyClaims(call, limit, claims, pageText, langNote, hardStop, mode);
      const kept = extra.filter((x, i) => !(v[i] === 'N' || v[i] === 'C'));
      report.verification[mode].removed += extra.length - kept.length;
      report.verification[mode].checked += v.filter(x => x !== '?').length;
      if (mode === 'flashcards') results.flashcards.cards.push(...kept);
      else results.quiz.questions.push(...kept);
      report.gapFilled[mode] = kept.length;
    }
    // Up to two rounds: questions paraphrase more than cards do, so one
    // round often leaves a few points untested. The second round only runs
    // for what is still missing, and only with time to spare.
    const fillTwice = async mode => {
      // Already more than the limit keeps: filling more would only be cut.
      if (!missingFor(mode).length) { report.gapFilled[mode] = 0; return; }
      await fillMode(mode);
      const first = report.gapFilled[mode] || 0;
      if (missingFor(mode).length && Date.now() < deadline - 60 * 1000) {
        await fillMode(mode);
        report.gapFilled[mode] = first + (report.gapFilled[mode] || 0);
      }
    };
    if (want.has('flashcards') && results.flashcards) fills.push(fillTwice('flashcards'));
    if (want.has('quiz') && results.quiz) fills.push(fillTwice('quiz'));
    await Promise.all(fills);
  } else {
    warnings.push('Ran out of time before filling gaps; the coverage figures below are before gap filling.');
  }

  // ── 7. Final pass: order, dedupe, page labels ─────────────────────────────
  // Inventory ids are scaffolding; one that leaks into prose reads as noise.
  // Only bracketed ids — "(C12)", "[C3, C4]". Bare "C3"/"C4" are real
  // science (C3 and C4 plants) and must survive.
  // A bracket holding only ids and page refs goes too: "(C171, p39)", "[p. 4; C9]".
  const ID_TOKEN = /^(?:C\d{1,4}|p\.?\s*\d{1,4}|pages?\s*\d{1,4})$/i;
  const stripIds = t => String(t == null ? '' : t)
    .replace(/\s*[([]([^()[\]]{1,60})[)\]]/g, (m, inner) => {
      const parts = inner.split(/[,;]/).map(x => x.trim()).filter(Boolean);
      return parts.length && parts.every(x => ID_TOKEN.test(x)) && parts.some(x => /^C\d/i.test(x)) ? '' : m;
    })
    .replace(/[ \t]{2,}/g, ' ').trim();
  const scrub = v => typeof v === 'string' ? stripIds(v) : Array.isArray(v) ? v.map(scrub) : (v && typeof v === 'object') ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'conceptIds' ? x : scrub(x)])) : v;
  if (results.notes) results.notes.sections = results.notes.sections.map(sec => {
    const keep = sec.content;
    const out = scrub(sec);
    out.content = String(keep || '').split(/\n{2,}/).map(stripIds).filter(Boolean).join('\n\n');
    return out;
  });
  if (results.flashcards) results.flashcards.cards = results.flashcards.cards.map(scrub);
  if (results.quiz) results.quiz.questions = results.quiz.questions.map(scrub);
  // A card is a question with a real answer. Fragments copied from slide
  // shorthand ("High P and T." / "Like early Earth?") are not study material.
  const realCard = c => {
    const f = String(c.front || '').trim(), b = String(c.back || '').trim();
    if (f.length < 12 || b.length < 3) return false;
    if (!/[?]$|^(what|which|why|how|when|where|who|define|name|list|explain|describe|compare|give|state|identify)\b/i.test(f)) return false;
    if (/^[^.?!]{0,25}\?$/.test(b)) return false;              // an answer that is itself a question
    // "The Mojave is labeled on the map." names a label without teaching anything.
    if (/\b(is|are) (labell?ed|shown|marked|indicated|depicted) (on|in) (the|a) (map|diagram|figure|image|chart|slide|picture)\b/i.test(b) && b.length < 110) return false;
    if (norm(f) === norm(b)) return false;
    return true;
  };
  if (results.flashcards) results.flashcards.cards = results.flashcards.cards.filter(realCard);
  const firstOrder = item => {
    const ids = pagesOf(item);
    const orders = ids.map(id => (byId.get(id) || {}).order).filter(x => x != null);
    return orders.length ? Math.min(...orders) : 1e9;
  };
  const withLabel = item => {
    const ids = pagesOf(item);
    item.pages = ids;
    item.pageLabel = ids.map(labelOf).join(', ');
    delete item.page;
    return item;
  };
  if (results.notes) {
    results.notes.sections = results.notes.sections
      .filter(s => s && (s.content || (s.bullets || []).length || (s.keyTerms || []).length))
      .map((s, i) => Object.assign(s, { _i: i }))
      .sort((a, b) => ((a.admin ? 1 : 0) - (b.admin ? 1 : 0)) || (firstOrder(a) - firstOrder(b)) || (a._i - b._i))
      .map(s => { delete s._i; delete s._g; s.pages = pagesOf(s); return s; });
    results.notes.sections.forEach(s => { if (!s.admin) { s.content = stripFiller(s.content); tidyOverview(s); } });
    results.notes.sections = mergeNoteSections(results.notes.sections.map(tidyNoteFields)).map(withLabel);
    results.notes.sections.forEach(tidyOverview);
    results.notes.sections = foldAdminSections(results.notes.sections);
    results.notes.sections.forEach(s => { if (!s.admin) { s.content = stripVague(s.content); s.overview = stripVague(s.overview); if (VAGUE.test(String(s.overview || ''))) s.overview = ''; } });
    results.notes.sections = mergeThinRuns(results.notes.sections, conceptById, s => { const o = pagesOf(s).map(id => (byId.get(id) || {}).order).filter(x => x != null); return o.length ? { a: Math.min(...o), b: Math.max(...o) } : null; }).map(withLabel);
    dedupeAcrossSections(results.notes.sections);
    if (Date.now() < hardStop - 45 * 1000) {
      try { await groupNoteTopics(call, results.notes.sections, lang); }
      catch (e) { warnings.push('Notes were not grouped into topics (' + e.message + ').'); }
    }
    results.notes.sections.forEach(s => { if (s.admin) s.topic = 'Course info'; });
    // Textbook-style notes: each topic becomes one section that opens with a
    // short explanation of how its points connect, written only from the
    // checked points and then checked again against the pages.
    if (Date.now() < hardStop - 100 * 1000) {
      try { results.notes.sections = await teachTopics(results.notes.sections); }
      catch (e) { warnings.push('Notes were not combined into topics (' + e.message + ').'); }
    }
  }
  if (results.flashcards) {
    const seen = new Set();
    results.flashcards.cards = results.flashcards.cards
      .filter(c => c && c.front && c.back)
      .filter(c => {
        // Same question, or the same answer to a reworded question about the
        // same point: one card. Different points may share an answer (each
        // member of a list), so the answer alone is not enough to merge them.
        const ids = (c.conceptIds || []).slice().sort().join(',');
        const k = 'f:' + norm(c.front), a = 'b:' + norm(c.back) + '|' + ids;
        if (seen.has(k) || (norm(c.back).length > 25 && seen.has(a))) return false;
        seen.add(k); seen.add(a); return true;
      })
      .map((c, i) => Object.assign(c, { _i: i }))
      .sort((a, b) => (firstOrder(a) - firstOrder(b)) || (a._i - b._i))
      .map(c => { delete c._i; return withLabel(c); });
    results.flashcards.cards = capItems(results.flashcards.cards, capFor('flashcards'), conceptById);
  }
  if (results.quiz) {
    const seen = new Set();
    results.quiz.questions = results.quiz.questions
      .filter(q => { const k = norm(q.question); if (!k || seen.has(k)) return false; seen.add(k); return true; })
      .map((q, i) => Object.assign(q, { _i: i }))
      .sort((a, b) => (firstOrder(a) - firstOrder(b)) || (a._i - b._i))
      .map(q => { delete q._i; return withLabel(q); });
    results.quiz.questions = capItems(results.quiz.questions, capFor('quiz'), conceptById);
  }


  async function teachTopics(sections) {
    const groups = [];
    sections.forEach(sec => {
      const last = groups[groups.length - 1];
      if (!sec.admin && sec.topic && last && !last.admin && last.topic === sec.topic) last.items.push(sec);
      else groups.push({ topic: sec.topic, admin: !!sec.admin, items: [sec] });
    });
    // Nothing to combine (short file, or the topic grouping did not run).
    if (!groups.some(gr => !gr.admin && gr.topic && gr.items.length >= 2)) return sections;
    const pointsOf = gr => {
      const lines = [];
      gr.items.forEach(x => {
        lines.push('## ' + (x.heading || ''));
        String(x.content || '').split(/\n{2,}/).forEach(p => p.trim() && lines.push(p.trim()));
        (x.bullets || []).forEach(b => lines.push('- ' + String(b).replace(/\*\*/g, '')));
        (x.keyTerms || []).forEach(k => k && k.term && lines.push('- ' + k.term + ': ' + (k.definition || '')));
        (x.examples || []).forEach(e => lines.push('- Example: ' + e));
      });
      return lines.join('\n').slice(0, 9000);
    };
    const written = await Promise.all(groups.map(gr => (gr.admin || !gr.topic || gr.items.length < 2) ? null : limit(async () => {
      if (Date.now() > hardStop - 70 * 1000) return null;
      try {
        const r = await call({ tag: 'notes', model: MODEL_FAST, maxTokens: 1800, timeoutMs: 90000, temperature: 0.3,
          system: 'You turn checked study points into a short textbook explanation for a student who missed the lecture. Use ONLY the POINTS given: add no fact, number, example, name or claim that is not in them.' + (lang || ''),
          user: 'TOPIC: ' + gr.topic + '\n\nPOINTS:\n' + pointsOf(gr) +
            '\n\nWrite 2 to 4 short paragraphs (3 to 5 sentences each) that teach this topic: open with the big idea, then explain how the points connect (cause and effect, comparisons, sequences, how one idea leads to the next), in plain words and short sentences. ' +
            'Every sentence must be supported by the POINTS. Keep terms, names and numbers exactly as they are. No praise, no filler, never "this section", never a sentence about why the topic matters unless a point says so. ' +
            'Return JSON {"paragraphs":["..."]}' });
        return Array.isArray(r && r.paragraphs) ? r.paragraphs.map(x => stripVague(stripFiller(String(x || '')))).filter(x => x.trim()) : null;
      } catch (e) { return null; }
    })));
    // Check every new sentence against the pages its topic cites.
    const claims = [];
    groups.forEach((gr, gi) => {
      const paras = written[gi]; if (!paras) return;
      const pages = Array.from(new Set([].concat(...gr.items.map(x => pagesOf(x)))));
      paras.forEach((p, pi) => splitSentences(p).forEach((t, ti) => claims.push({ gi, pi, ti, text: t, pages })));
    });
    let verdicts = [];
    if (claims.length && Date.now() < hardStop - 40 * 1000) verdicts = await verifyClaims(call, limit, claims, pageText, langNote, hardStop, 'notes');
    const drop = new Set();
    claims.forEach((c, i) => { if (verdicts[i] === 'N' || verdicts[i] === 'C') drop.add(c.gi + '|' + c.pi + '|' + c.ti); });
    const out = [];
    groups.forEach((gr, gi) => {
      const paras = written[gi];
      if (!paras) { gr.items.forEach(x => out.push(x)); return; }
      const content = paras.map((p, pi) => splitSentences(p).filter((t, ti) => !drop.has(gi + '|' + pi + '|' + ti)).join(' ')).filter(p => p.trim()).join('\n\n');
      if (!content) { gr.items.forEach(x => out.push(x)); return; }
      const its = gr.items;
      const tables = its.map(x => x.table).filter(t => t && Array.isArray(t.columns) && Array.isArray(t.rows));
      const bullets = [];
      its.forEach(x => {
        if (x.overview && String(x.overview).trim()) bullets.push(String(x.overview).trim());
        String(x.content || '').split(/\n{2,}/).forEach(p => { if (p.trim()) bullets.push(p.trim()); });
        (x.bullets || []).forEach(b => bullets.push(b));
      });
      // Tables after the first become rows of bullets, so nothing is lost.
      tables.slice(1).forEach(t => t.rows.forEach(row => bullets.push((row || []).map((c, ci) => (ci ? (t.columns[ci] || '') + ': ' : '') + (c || '')).filter(x => String(x).trim()).join('; '))));
      const said = [];
      const merged = {
        heading: gr.topic, topic: '', overview: '', content,
        pages: Array.from(new Set([].concat(...its.map(x => pagesOf(x))))),
        conceptIds: Array.from(new Set([].concat(...its.map(x => x.conceptIds || [])))),
        bullets: bullets.filter(b => { const n = norm(String(b).replace(/^\s*\*\*[^*]+\*\*\s*:?\s*/, '')); if (!n || said.some(x => x === n || nearDuplicate(x, n))) return false; said.push(n); return true; }),
        keyTerms: [].concat(...its.map(x => x.keyTerms || [])).filter((k, i, a) => k && a.findIndex(o => o && norm(o.term || '') === norm(k.term || '')) === i),
        examples: [].concat(...its.map(x => x.examples || [])).filter((e, i, a) => a.findIndex(o => norm(o) === norm(e)) === i),
        formulas: [].concat(...its.map(x => x.formulas || [])).filter((f, i, a) => a.findIndex(o => norm((o && o.expr) || '') === norm((f && f.expr) || '')) === i),
        table: tables[0] || null,
        applications: [].concat(...its.map(x => x.applications || [])),
        causeEffect: its.map(x => x.causeEffect).filter(Boolean).join(' '),
        keyTakeaway: its.map(x => x.keyTakeaway).find(Boolean) || '',
        beyondSource: [].concat(...its.map(x => x.beyondSource || [])).slice(0, 3),
        figure: its.map(x => x.figure).find(Boolean) || null,
      };
      out.push(withLabel(merged));
    });
    return out;
  }

  // ── 8. Report ─────────────────────────────────────────────────────────────
  for (const mode of ['notes', 'flashcards', 'quiz']) {
    if (!want.has(mode)) continue;
    const target = targetFor(mode);
    const missing = missingFor(mode);
    const count = mode === 'notes' ? ((results.notes || {}).sections || []).length
      : mode === 'flashcards' ? ((results.flashcards || {}).cards || []).length
      : ((results.quiz || {}).questions || []).length;
    report.modes[mode] = {
      items: count, target: target.length, covered: target.length - missing.length,
      pct: target.length ? Math.floor(100 * (target.length - missing.length) / target.length) : 0,
      missing: missing.slice(0, 40).map(c => ({ name: c.name, page: labelOf(c.page) })),
    };
  }
  // Page facts come from the browser, per file: which pages had almost no
  // text, and which of those were read as images instead.
  const fileList = o.files || [];
  const multi = fileList.length > 1;
  const lowText = [], visual = [], visualMissed = [];
  let pageTotal = 0;
  fileList.forEach((f, fi) => {
    const word = /\.pptx?$/i.test(f.name || '') ? 'Slide ' : 'p. ';
    const lab = n => (multi ? (f.name || 'File ' + (fi + 1)) + ' · ' : '') + word + n;
    const low = Array.isArray(f.lowTextPages) ? f.lowTextPages : [];
    const vis = Array.isArray(f.visualPages) ? f.visualPages : [];
    low.forEach(n => { lowText.push(lab(n)); if (!vis.includes(n)) visualMissed.push(lab(n)); });
    vis.forEach(n => visual.push(lab(n)));
    pageTotal += f.pageCount || 0;
  });
  if (o.meta && Array.isArray(o.meta.lowTextPages) && !lowText.length) {
    o.meta.lowTextPages.forEach(n => { lowText.push('p. ' + n); if (!(o.meta.visualPages || []).includes(n)) visualMissed.push('p. ' + n); });
  }
  const unprocessed = pages.filter(p => !processedPages.has(p.id)).map(p => p.label);
  if (visualMissed.length) {
    warnings.push(visualMissed.length + ' page' + (visualMissed.length === 1 ? '' : 's') +
      ' had little or no readable text (' + visualMissed.slice(0, 12).join(', ') + (visualMissed.length > 12 ? '…' : '') +
      '). Any diagram or scanned text on ' + (visualMissed.length === 1 ? 'it' : 'them') + ' was not read.');
  }
  const coverage = {
    version: 1,
    pages: { total: pages.length, processed: pages.length - unprocessed.length, unprocessed, lowText, visual, visualMissed, documentPages: pageTotal || null },
    sections: new Set(concepts.map(c => c.section)).size,
    concepts: concepts.length,
    core: concepts.filter(c => c.importance === 'core').length,
    droppedFromMap: droppedCount,
    rescuedLines: cachedMap ? (cachedMap.rescued || 0) : concepts.filter(c => c.rescued).length,
    mapReused: !!cachedMap,
    modes: report.modes,
    verification: report.verification,
    gapFilled: report.gapFilled,
    warnings,
    cost: Math.round(meter.cost * 10000) / 10000,
    calls: meter.calls,
    costs: typeof meter.summary === 'function' ? meter.summary() : undefined,
  };
  const unchecked = Object.values(report.verification).reduce((n, v) => n + (v.unchecked || 0), 0);
  if (unchecked) warnings.push(unchecked + ' item' + (unchecked === 1 ? ' was' : 's were') + ' not checked against the file before time ran out.');
  const minPct = Object.values(report.modes).reduce((m, x) => Math.min(m, x.pct), 100);
  coverage.passed = !unprocessed.length && !visualMissed.length && !unchecked && minPct >= 95;
  try { coverage.timing = stageTiming(); } catch (e) { /* timing is best-effort */ }
  return { results, coverage };
}

// ── Last line audit of the map ──────────────────────────────────────────────
//
// Two model passes over the pages still let whole example slides through: on
// a real 107-slide deck, the Bobolink decline (400 000 → 285 000 pairs), the
// gopher frog, redside dace and Massasauga captive-breeding slides were in no
// mode at all, and the coverage badge could not see it because coverage is
// measured against the map. So every line of slide text and speaker notes is
// checked against the finished map, deterministically: a line with real
// content whose words are mostly absent from the map of its page and its
// neighbours is added to the map as it is written. That text IS the source,
// so nothing can be invented, and no model call is spent.
//
// Image readings are left out on purpose — map legends and photo captions
// ("DETROIT ZOO | DALLAS ZOO") are not facts to learn — as are figure
// captions, credits and links.

const SOURCE_ONLY = /From the (?:slide|page) image:[\s\S]*?(?=\nSpeaker notes:|$)/gi;
function rescueMissedLines(pages, concepts, processedIds, opts) {
  const maxPerPage = (opts && opts.maxPerPage) || 3;
  const maxTotal = (opts && opts.maxTotal) || 80;
  const byPage = new Map();
  concepts.forEach(c => {
    if (!c.page) return;
    byPage.set(c.page, (byPage.get(c.page) || '') + ' ' + norm((c.name || '') + ' ' + (c.statement || '') + ' ' + (c.keywords || []).join(' ')));
  });
  const rescued = [];
  pages.forEach((p, i) => {
    if (rescued.length >= maxTotal) return;
    if (processedIds && !processedIds.has(p.id)) return;
    const near = [pages[i - 1], p, pages[i + 1]].filter(Boolean).map(x => byPage.get(x.id) || '').join(' ');
    const have = new Set(near.split(' ').map(stem));
    let onPage = 0;
    fragmentsOf(String(p.text || '').replace(SOURCE_ONLY, '\n')).forEach(f => {
      if (onPage >= maxPerPage || rescued.length >= maxTotal) return;
      const line = f.replace(/^(?:speaker notes)\s*:\s*/i, '').trim();
      if (/^(?:fig(?:ure)?\.?\s*\d|figure\b|source\b|photo\b|image\b|credit|table\s*\d|©)/i.test(line)) return;
      if (/https?:\/\/|www\./i.test(line)) return;
      if (/\?\s*$/.test(line)) return;     // a question on a slide is a prompt, not a fact
      const words = Array.from(new Set(contentWords(line)));
      if (words.length < 4) return;
      const found = words.filter(w => have.has(w)).length;
      if (found / words.length >= 0.5) return;
      const statement = /[.!?]$/.test(line) ? line : line + '.';
      rescued.push({ name: line.slice(0, 70), kind: 'fact', statement, keywords: [], importance: 'supporting', page: p.id, section: '', rescued: true });
      words.forEach(w => have.add(w));     // a second line saying the same thing is not added again
      onPage++;
    });
  });
  return rescued;
}

// ── Saved maps ──────────────────────────────────────────────────────────────

// Bump when the inventory prompt or the map's shape changes, so maps made by
// the old version are not reused.
const MAP_VERSION = 2;   // 2: maps include lines rescued by the line audit
function mapKeyFor(files, images) {
  const crypto = require('crypto');
  const h = crypto.createHash('sha256');
  h.update('v' + MAP_VERSION + '|' + (files.length > 1 ? 'multi' : 'single'));
  files.forEach(f => {
    // A multi-file upload labels pages with the file name, so it is part of
    // the map; a single file is keyed on its text alone.
    if (files.length > 1) h.update('|name:' + String(f.name || ''));
    h.update('|text:' + String(f.textContent || ''));
  });
  (images || []).forEach(img => h.update('|img:' + String((img && img.image_url && img.image_url.url) || '')));
  return 'map-' + h.digest('hex');
}

// Split into sentences without breaking on initials and common abbreviations
// ("E. coli", "Dr. Smith", "e.g. weather", "Fig. 3"). Splitting on every full
// stop cut "For example, E. coli…" into "For example, E." + "coli…", and the
// slide check then dropped the stub, leaving "…J-shaped. coli, which…".
// Titles never end a sentence; initials and e.g./i.e. only when the next word
// is lowercase ("E. coli" joins, "…near K. Growth slows" stays two sentences).
const TITLE_END = /(?:^|[\s(])(?:Dr|Mr|Mrs|Ms|Prof|St|Fig|Figs|Eq|No|Vol|approx|vs|cf)\.$/;
const INITIAL_END = /(?:^|[\s(])(?:[A-Za-z]|e\.g|i\.e|etc|al|ca|sp|spp)\.$/;
function splitSentences(text) {
  const parts = String(text || '').split(/(?<=[.!?])\s+/);
  const out = [];
  for (const p of parts) {
    const prev = out[out.length - 1];
    if (prev && (TITLE_END.test(prev) || (INITIAL_END.test(prev) && /^[a-z(]/.test(p)))) out[out.length - 1] += ' ' + p;
    else out.push(p);
  }
  return out;
}

// ── Merging duplicate note sections ─────────────────────────────────────────
//
// Two sections drawn from the same slide(s), next to each other after sorting,
// are one section: on a 59-slide chapter seven slides came out twice ("Plate
// Tectonics" and "Plate Tectonics Shapes Earth's Surface", both p. 34). They
// are merged when one's pages are a subset of the other's, keeping every
// distinct sentence, bullet and term once.

function sentenceKey(s) { return contentWords(s).sort().join(' '); }
function nearDuplicate(a, b) {
  const A = new Set(contentWords(a)), B = new Set(contentWords(b));
  if (!A.size || !B.size) return norm(a) === norm(b);
  let shared = 0;
  A.forEach(w => { if (B.has(w)) shared++; });
  return shared / Math.min(A.size, B.size) >= 0.8;
}
function uniqueBy(list, text) {
  const out = [];
  for (const x of list || []) {
    const t = text(x);
    if (!String(t || '').trim()) continue;
    if (out.some(y => nearDuplicate(text(y), t))) continue;
    out.push(x);
  }
  return out;
}



// ── Course logistics ────────────────────────────────────────────────────────
// Strict on purpose: a biology term must never be mistaken for logistics, so
// only course-running headings and unmistakable details (emails, links, test
// dates, grade weights, rooms) count.
const ADMIN_SECTION = /\b(course (info|information|logistics|outline|overview|details|schedule|policies|costs?)|syllabus|lab(oratory)? (outline|schedule|sections?|details|policies)|lecture schedule|weekly (overview|schedule)|class schedule|grading|marking scheme|evaluation (scheme|breakdown)|classroom (etiquette|expectations|decorum|behaviou?r)|etiquette|attendance|office hours|contact (info|information|details)|textbook|land acknowledge?ments?|courses offered|class list|student list|course logistics|(?:course|classroom|class|student|lab|lecture) (?:expectations|conduct|rules|decorum|behaviou?r|etiquette|policies)|missed (tests?|labs?|exams?)|(graduate|teaching) assistants?|\bGAs\b|\bTAs\b|course (staff|team|instructors?)|your (instructor|professor)|meet (the|your) (instructor|professor|team))\b/i;
const ADMIN_TEXT = /(@[a-z0-9-]+\.[a-z]{2,}|https?:\/\/|\bzoom (link|lectures?|meeting)\b|\bbrightspace\b|\bmoodle\b|\boffice hours?\b|\bterm tests?\b|\bmidterms?\b|\bfinal exams?\b|\bdue (by|on|before)\b|\blate (penalty|submissions?|assignments?)\b|\bmake-?up (tests?|exams?)\b|\bpro-?rated\b|\bprerequisites?\b|\bcourse code\b|\b(room|rm\.?)\s?[a-z]?\d{2,4}\b|\bacademic (integrity|misconduct|dishonesty)\b|\bland acknowledg|\bdoctor'?s notes?\b|\bgrade of (0|zero)\b|% of (the |your )?(final )?grade\b|\bworth \d+(\.\d+)?%)/i;
// "The list includes Madison Bygrove." — a person's name read off a class list.
const PERSON_LIST = /^[Tt]he list includes (?:[Dd]r\.? |prof\.? )?[A-Z][a-z'’-]+(?: [A-Z][a-z'’-]+){1,2}\.?$/;
const COURSE_SELF = /^(?:this|the) course (?:is|includes|uses|has|will|requires|covers no|offers)\b/i;
function isAdminConcept(c) {
  const st = String((c && c.statement) || '').trim();
  return ADMIN_SECTION.test(String((c && c.section) || '')) || ADMIN_TEXT.test(String((c && c.name) || '') + ' ' + st) || PERSON_LIST.test(st) || COURSE_SELF.test(st);
}
// One compact box built straight from the checked inventory: nothing is
// rewritten, so nothing can drift from the source. Name lists are joined.
function courseInfoSection(items) {
  const bullets = [], said = [];
  const names = [];
  items.forEach(c => {
    const t = String(c.statement || '').trim();
    const m = t.match(/^the list includes ([^.;]{2,60})\.?$/i);
    if (m) { names.push(m[1].trim()); return; }
    const n = norm(t);
    if (!n || said.some(x => x === n || nearDuplicate(x, n))) return;
    said.push(n); bullets.push(t);
  });
  if (names.length) bullets.push('Names listed: ' + names.join(', ') + '.');
  const pages = Array.from(new Set(items.map(c => c.page).filter(Boolean)));
  return { heading: 'Course info', admin: true, pages, conceptIds: items.map(c => c.id), overview: '', content: '',
    bullets, keyTerms: [], formulas: [], table: null, examples: [], applications: [], causeEffect: '', keyTakeaway: '', beyondSource: [] };
}
// Sentences that talk about the notes instead of teaching anything.
const FILLER = /^(?:in short,?\s*)?(?:this|the) (?:section|slide|part|page|lecture section|segment|overview)s?\b|^(?:it is (?:important|essential|crucial) to (?:note|understand|remember))|^(?:this (?:highlights|emphasi[sz]es|underscores|shows the importance))|^(?:understanding (?:this|these) (?:concepts?|points?) is (?:essential|important|crucial))/i;
function stripFiller(text) {
  return String(text || '').split(/\n{2,}/).map(p => splitSentences(p).filter(x => x.trim() && !FILLER.test(x.trim())).join(' ')).filter(p => p.trim()).join('\n\n');
}


// Praise that teaches nothing: "X is a notable species in this course",
// "plays a vital role", "showcasing the diversity of life". The verifier
// passes these because they are not false, so they are removed by rule.
const VAGUE = /\b(?:is|are|was|were) (?:a |an |another )?(?:notable|important|significant|key|crucial|vital|essential|fascinating|interesting|major|prominent|remarkable)\b[^.]*\b(?:species|organisms?|plants?|animals?|examples?|concepts?|topics?|parts?|components?|figures?|members?|subjects?|in (?:this|the) (?:course|lecture|class))\b|\bplays? (?:a |an )?(?:vital|key|crucial|significant|important|essential|major|central) role\b|\bshowcas(?:e|es|ing) the (?:diversity|importance|complexity|richness|interconnectedness)\b|\bplays? a role in [^.]*\b(?:relationships?|ecosystems?|interactions?)\b[^.]*\.?$|\bis part of the [^.]*\bstudied in (?:this|the) (?:course|lecture|class)\b|\bhighlighting (?:the|its) (?:importance|role|significance)\b|\bis (?:studied|discussed|mentioned|featured|covered|included) in (?:this|the) (?:course|lecture|class)\b/i;
// ", showcasing the interconnectedness of species." adds nothing to a real
// sentence: the clause goes, the fact stays.
const FLUFF_CLAUSE = /,\s*(?:showcasing|highlighting|illustrating|underscoring|emphasi[sz]ing|demonstrating|reflecting|showing) (?:the |its |their |how |a )?(?:interconnectedness|importance|significance|complexity|diversity|richness|role|value|beauty|intricac\w*|balance|interdependence|delicate)\b[^.!?]*([.!?])/gi;
function stripVague(text) {
  return String(text || '').replace(FLUFF_CLAUSE, '$1').split(/\n{2,}/).map(p => splitSentences(p).filter(x => x.trim() && !VAGUE.test(x)).join(' ')).filter(p => p.trim()).join('\n\n');
}
// A section the notes writer gave a logistics heading ("Class List",
// "Course Logistics", "Classroom Expectations") goes into the Course info box.
function foldAdminSections(sections) {
  const keep = [], moved = [];
  (sections || []).forEach(s => { if (!s.admin && ADMIN_SECTION.test(String(s.heading || ''))) moved.push(s); else keep.push(s); });
  if (!moved.length) return keep;
  let box = keep.find(s => s.admin);
  if (!box) { box = courseInfoSection([]); keep.push(box); }
  const lines = [];
  moved.forEach(s => {
    splitSentences(String(s.content || '').replace(/\n+/g, ' ')).forEach(x => { if (x.trim() && !FILLER.test(x.trim()) && !VAGUE.test(x)) lines.push(x.trim()); });
    (s.bullets || []).forEach(b => lines.push(String(b).replace(/^\s*\*\*([^*]+)\*\*\s*:?\s*/, '$1: ').trim()));
    (s.keyTerms || []).forEach(k => k && k.term && lines.push(k.term + ': ' + (k.definition || '')));
    box.pages = Array.from(new Set([].concat(box.pages || [], s.pages || [])));
    box.conceptIds = Array.from(new Set([].concat(box.conceptIds || [], s.conceptIds || [])));
  });
  const names = [], said = (box.bullets || []).map(norm);
  lines.forEach(t => {
    const m = t.match(/^(?:[^:]{0,30}:\s*)?the list includes ([^.;]{2,60})\.?$/i);
    if (m) { names.push(m[1].trim()); return; }
    const n = norm(t); if (!n || said.some(x => x === n || nearDuplicate(x, n))) return;
    said.push(n); box.bullets.push(t);
  });
  if (names.length) {
    const i = box.bullets.findIndex(b => /^Names listed: /.test(b));
    if (i >= 0) box.bullets[i] = box.bullets[i].replace(/\.$/, '') + ', ' + names.join(', ') + '.';
    else box.bullets.push('Names listed: ' + names.join(', ') + '.');
  }
  return keep.filter(s => !s.admin).concat(keep.filter(s => s.admin));
}
// One slide per species (or case, or person) made one thin section each.
// Neighbouring thin sections from the same heading in the source become one
// section under that heading; nothing is reworded.
function mergeThinRuns(sections, conceptById, orderOf) {
  const srcHead = s => { const c = {}; (s.conceptIds || []).forEach(id => { const h = (conceptById.get(id) || {}).section; if (h) c[h] = (c[h] || 0) + 1; });
    let best = '', n = 0; Object.keys(c).forEach(h => { if (c[h] > n) { best = h; n = c[h]; } }); return best; };
  const BINOMIAL = /\b(?:scientific(?:ally)? name[ds]?|classified as)\b|\(\s*[A-Z][a-z]+ [a-z]{3,}\s*\)|\b[A-Z][a-z]+ [a-z]{4,}\b(?= *[.,)])/;
  const isExample = s => { const ks = (s.conceptIds || []).map(id => (conceptById.get(id) || {}).kind).filter(Boolean);
    return (ks.length && ks.every(k => k === 'example')) || (s.bullets || []).concat([s.content || '']).some(b => BINOMIAL.test(String(b))); };
  const thin = s => !s.admin && !(s.table) && !((s.formulas || []).length) && (s.bullets || []).length <= (isExample(s) ? 4 : 2) && splitSentences(String(s.content || '')).length <= (isExample(s) ? 3 : 1);
  const out = [];
  for (let i = 0; i < sections.length;) {
    const s = sections[i];
    if (!thin(s)) { out.push(s); i++; continue; }
    // Same source heading: always one run. Different headings: only a run of
    // examples (a species, a case, a person per slide) on nearby slides, so
    // distinct ideas that happen to be short are never lumped together.
    const span = x => { const o = orderOf ? orderOf(x) : null; return o && typeof o === 'object' ? o : { a: o, b: o }; };
    const near = (a, b) => !orderOf || (span(b).a - span(a).b) <= 4;
    const together = (a, b) => (srcHead(a) && srcHead(a) === srcHead(b)) || near(a, b);
    let j = i + 1;
    while (j < sections.length && thin(sections[j]) && together(sections[j - 1], sections[j])) j++;
    let run = sections.slice(i, j);
    // Only a run of examples merges across headings (at least half of it a
    // species, case or person); short sections on distinct ideas stay apart.
    const sameHead = run.every(x => srcHead(x) && srcHead(x) === srcHead(run[0]));
    if (!sameHead) {
      // Across headings a run starts and ends on an example.
      if (!isExample(s)) { out.push(s); i++; continue; }
      let last = run.length - 1; while (last > 0 && !isExample(run[last])) last--;
      run = run.slice(0, last + 1); j = i + run.length;
    }
    if (run.length < 3 || (!sameHead && run.filter(isExample).length * 2 < run.length)) { out.push(s); i++; continue; }
    const votes = {}; run.forEach(x => { const t = srcHead(x); if (t) votes[t] = (votes[t] || 0) + 1; });
    const top = Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0];
    // A heading only names the run when most of it sits under that heading;
    // otherwise the first one (often the slide that introduces the examples).
    const h = (top && votes[top] * 2 > run.length ? top : (srcHead(run[0]) || run[0].heading)) || run[0].heading;
    const m = Object.assign({}, run[0], { heading: h, overview: '', content: run.map(x => x.content).filter(x => String(x || '').trim()).join(' ') });
    m.pages = Array.from(new Set([].concat(...run.map(x => x.pages || []))));
    m.conceptIds = Array.from(new Set([].concat(...run.map(x => x.conceptIds || []))));
    m.bullets = [].concat(...run.map(x => x.bullets || []));
    m.keyTerms = [].concat(...run.map(x => x.keyTerms || []));
    m.examples = [].concat(...run.map(x => x.examples || []));
    m.keyTakeaway = run.map(x => x.keyTakeaway).find(Boolean) || '';
    m.figure = run.map(x => x.figure).find(Boolean) || null;
    out.push(m); i = j;
  }
  return out;
}

/* "In short, this section discusses natural hazards." says nothing: drop it.
   A real summary keeps its words, minus a leading "In short," (the label
   already says it). */
function tidyOverview(s) {
  if (!s || !s.overview) return;
  let o = String(s.overview).replace(/^\s*in short[,:]?\s*/i, '').trim();
  if (FILLER.test(o) || /^(this|the) (section|slide|part|page)s? (discuss|cover|describ|explain|introduc|present|outline|focus|look|talk)/i.test(o)) o = '';
  s.overview = o ? o.charAt(0).toUpperCase() + o.slice(1) : '';
}

/* Long notes read like a slide dump when every slide is its own section.
   One cheap call sees only the headings and splits them into topics, the way
   a textbook chapter is laid out. It can't change a fact: it only names runs
   of consecutive sections, using the material's own wording. */
async function groupNoteTopics(call, sections, lang) {
  if (!Array.isArray(sections) || sections.length < 8) return;
  const lines = sections.map((s, i) => i + '. ' + String(s.heading || '').slice(0, 90) + (s.pageLabel ? ' [' + s.pageLabel + ']' : '')).join('\n');
  const want = Math.max(3, Math.min(24, Math.round(sections.length / 7)));
  const r = await call({ tag: 'notes', model: MODEL_FAST, maxTokens: 2500, timeoutMs: 60000, temperature: 0,
    system: 'You organise study notes into topics. You only group and name; you never add content.' + (lang || ''),
    user: 'These are the section headings of a set of study notes, in order:\n' + lines +
      '\n\nSplit them into about ' + want + ' topics, the way a textbook chapter is divided. Each topic is a run of consecutive sections. ' +
      'Name each topic with a short title taken from the material\'s own wording (a chapter title or a heading that covers the run). ' +
      'Return JSON {"topics":[{"title":"...","start":0}]} with start = the number of the first section in that topic, in increasing order, the first start being 0.' });
  const topics = ((r && r.topics) || [])
    .map(t => ({ title: String((t && t.title) || '').trim().slice(0, 80), start: Number(t && t.start) }))
    .filter(t => t.title && Number.isInteger(t.start) && t.start >= 0 && t.start < sections.length)
    .sort((a, b) => a.start - b.start)
    .filter((t, i, arr) => i === 0 || t.start !== arr[i - 1].start);
  if (topics.length < 2) return;
  topics[0].start = 0;
  topics.forEach((t, i) => {
    const end = i + 1 < topics.length ? topics[i + 1].start : sections.length;
    for (let k = t.start; k < end; k++) sections[k].topic = t.title;
  });
}

/* Keeps at most `cap` items: core ideas first, then supporting, then the
   rest. Within each tier it takes evenly spaced items, so the whole file
   stays covered rather than only its start. The original order is kept. */
function capItems(items, cap, conceptById) {
  if (!Array.isArray(items) || items.length <= cap) return items;
  const rank = it => {
    const imps = (it.conceptIds || []).map(id => (conceptById.get(id) || {}).importance);
    return imps.includes('core') ? 0 : imps.includes('supporting') ? 1 : 2;
  };
  const tiers = [[], [], []];
  items.forEach((it, i) => tiers[rank(it)].push(i));
  const keep = new Set();
  // First one item for every distinct core point, so a big deck never drops
  // the only card on a point while keeping a second card on another.
  const seenCore = new Set();
  const firsts = [];
  tiers[0].forEach(i => { const ids = (items[i].conceptIds || []).filter(id => (conceptById.get(id) || {}).importance === 'core');
    if (ids.some(id => !seenCore.has(id))) { firsts.push(i); ids.forEach(id => seenCore.add(id)); } });
  // More core points than room (a 266-slide chapter): spread the picks over
  // the whole file. Taking them in order filled the quiz and the deck from
  // the first half of the chapter and left the second half with nothing.
  if (firsts.length <= cap) firsts.forEach(i => keep.add(i));
  else for (let k = 0; k < cap; k++) keep.add(firsts[Math.floor((k + 0.5) * firsts.length / cap)]);
  tiers[0] = tiers[0].filter(i => !keep.has(i));
  for (const tier of tiers) {
    const room = cap - keep.size;
    if (room <= 0) break;
    if (tier.length <= room) { tier.forEach(i => keep.add(i)); continue; }
    for (let k = 0; k < room; k++) keep.add(tier[Math.floor((k + 0.5) * tier.length / room)]);
  }
  return items.filter((_, i) => keep.has(i));
}

/* The model sometimes files things in the wrong place. Examples written as
   "**Example of X**: …" bullets go to the Examples box; a "formula" with no
   = or → is a fact and goes back to the bullets; a bullet that is really an
   equation goes to the formula box. Only moves text: nothing new, nothing lost. */
const EQUATION = /(→|⟶|⇌|->|=)/;
const CHEMISTRY = /\b(?:[A-Z][a-z]?\d*){2,}\b|\b[A-Z][a-z]?\d\b/;
function tidyNoteFields(s) {
  if (!s) return s;
  s.bullets = Array.isArray(s.bullets) ? s.bullets : [];
  s.examples = Array.isArray(s.examples) ? s.examples : [];
  s.formulas = Array.isArray(s.formulas) ? s.formulas : [];
  const keep = [];
  s.bullets.forEach(b => {
    const t = String(b || '');
    const ex = t.match(/^\s*\*\*\s*([^*]*\bexamples?\b[^*]*)\*\*\s*:?\s*(.+)$/i);
    if (ex) { s.examples.push(ex[2].replace(/^(?:an?|another|one)\s+example\s+(?:of [^,]+\s+)?is\s+/i, '').replace(/^./, c => c.toUpperCase())); return; }
    const body = t.replace(/^\s*\*\*[^*]+\*\*\s*:?\s*/, '');
    const eq = body.match(/([^:]*?(?:→|⟶|⇌|->)[^.;]*)/);
    if (eq && CHEMISTRY.test(eq[1]) && !s.formulas.some(f => norm(f && f.expr || '') === norm(eq[1]))) { s.formulas.push({ expr: eq[1].trim(), where: [] }); return; }
    keep.push(t);
  });
  // A bullet that only repeats its label ("**Relative humidity**: Relative
  // humidity.") or says what another bullet already said is noise.
  const said = [];
  s.bullets = keep.filter(t => {
    const m = String(t).match(/^\s*\*\*([^*]+)\*\*\s*:?\s*(.*)$/);
    const label = m ? m[1] : '', body = (m ? m[2] : String(t)).trim();
    const nb = norm(body), nl = norm(label);
    if (!nb || nb === nl || (nl && nb.replace(nl, '').trim().length < 4)) return false;
    if (said.some(x => x === nb || nearDuplicate(x, nb))) return false;
    said.push(nb); return true;
  });
  if (Array.isArray(s.keyTerms)) s.keyTerms = s.keyTerms.filter(k => {
    const d = norm((k && k.definition) || '');
    return d && !said.some(x => x === d || x.includes(d) || nearDuplicate(x, d));
  });
  s.formulas = s.formulas.filter(f => {
    const e = String((f && f.expr) || '').trim();
    if (!e) return false;
    if (EQUATION.test(e)) return true;
    s.bullets.push(e + (f.where && f.where.length ? ' (' + f.where.join('; ') + ')' : ''));
    return false;
  });
  s.examples = s.examples.filter((x, i, a) => x && a.findIndex(y => norm(y) === norm(x)) === i);
  return s;
}

/* The same point written in two sections (lab goals under two slides, the
   grade split twice) is kept once, where it first appears. */
function dedupeAcrossSections(sections) {
  const said = [];
  (sections || []).forEach(s => {
    const body = t => norm(String(t || '').replace(/^\s*\*\*[^*]+\*\*\s*:?\s*/, ''));
    s.bullets = (s.bullets || []).filter(b => {
      const n = body(b); if (!n) return false;
      if (said.some(x => x === n || nearDuplicate(x, n))) return false;
      said.push(n); return true;
    });
    if (s.content) s.content = String(s.content).split(/\n{2,}/).map(p => splitSentences(p).filter(x => {
      const n = norm(x); if (!n) return false;
      if (n.length > 30 && said.some(y => y === n || nearDuplicate(y, n))) return false;
      said.push(n); return true;
    }).join(' ')).filter(p => p.trim()).join('\n\n');
  });
}

function mergeNoteSections(sections) {
  const out = [];
  const pageSet = s => new Set(Array.isArray(s.pages) ? s.pages : []);
  const subset = (a, b) => a.size > 0 && Array.from(a).every(x => b.has(x));
  for (const s of sections) {
    const prev = out[out.length - 1];
    const a = prev && pageSet(prev), b = pageSet(s);
    // Same pages, or the same heading on the next slides ("Atoms and
    // Elements" over three slides is one section, not three).
    const sameHeading = prev && norm(prev.heading || '') && norm(prev.heading || '') === norm(s.heading || '');
    if (!prev || prev.admin || s.admin || !(subset(a, b) || subset(b, a) || sameHeading)) { out.push(s); continue; }
    // Keep the first section's heading unless the other's covers more pages.
    const wider = b.size > a.size ? s : prev;
    const merged = Object.assign({}, prev);
    merged.heading = wider.heading || prev.heading || s.heading;
    merged.pages = Array.from(new Set([].concat(prev.pages || [], s.pages || [])));
    merged.conceptIds = Array.from(new Set([].concat(prev.conceptIds || [], s.conceptIds || [])));
    merged.overview = prev.overview || s.overview || '';
    // Content: every sentence of the second section that is not already said.
    const said = [];
    splitSentences(String(prev.content || '')).forEach(x => said.push(x));
    (prev.bullets || []).forEach(x => said.push(x));
    if (merged.overview) said.push(merged.overview);
    const extraParas = String(s.content || '').split(/\n{2,}/).map(p =>
      splitSentences(p).filter(x => x.trim() && !said.some(y => nearDuplicate(y, x))).join(' ')
    ).filter(p => p.trim());
    if (s.overview && !FILLER.test(String(s.overview).trim()) && !said.some(y => nearDuplicate(y, s.overview))) extraParas.unshift(s.overview);
    merged.content = [prev.content].concat(extraParas).filter(x => String(x || '').trim()).join('\n\n');
    const allSaid = said.concat(splitSentences(extraParas.join(' ')));
    merged.bullets = uniqueBy([].concat(prev.bullets || [], (s.bullets || []).filter(x => !allSaid.some(y => nearDuplicate(y, x)))), x => x);
    merged.keyTerms = uniqueBy([].concat(prev.keyTerms || [], s.keyTerms || []), k => (k && k.term) || '')
      .filter((k, i, arr) => arr.findIndex(o => norm(o.term) === norm(k.term)) === i);
    merged.examples = uniqueBy([].concat(prev.examples || [], s.examples || []), x => x);
    merged.applications = uniqueBy([].concat(prev.applications || [], s.applications || []), x => x);
    merged.causeEffect = [prev.causeEffect, s.causeEffect].filter(x => String(x || '').trim())
      .filter((x, i, arr) => i === 0 || !nearDuplicate(arr[0], x)).join(' ');
    merged.keyTakeaway = prev.keyTakeaway || s.keyTakeaway || '';
    merged.formulas = uniqueBy([].concat(prev.formulas || [], s.formulas || []), f => norm((f && f.expr) || ''));
    merged.table = prev.table || s.table || null;
    merged.beyondSource = uniqueBy([].concat(prev.beyondSource || [], s.beyondSource || []), x => x).slice(0, 3);
    out[out.length - 1] = merged;
  }
  return out;
}

// ── Balanced answer positions ───────────────────────────────────────────────
//
// Models put the right answer in B far more often than chance: on a real
// 251-question quiz it was A 44 / B 133 / C 67 / D 7, so always guessing B
// scored 53%. Every question's options are re-ordered so the correct answer
// lands on each letter equally often, and letter references in the
// explanation ("Option A describes…", "(C)") are rewritten to match.

const LETTERS = 'ABCDEFGH';
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function refersToOtherOptions(opt) {
  const t = stripLetter(opt);
  return /\b(all|none|both|neither) of (the )?(above|these|the following|the options)\b/i.test(t) ||
    /\b(options?|choices?|answers?)\s+[A-H]\b/.test(t) ||
    /(^|\b([Bb]oth|[Oo]nly|[Ee]ither|[Nn]either)\s+)[A-H]\s*(,\s*[A-H]\s*)*(and|or|nor|&)\s*[A-H]\b/.test(t);
}
function stripLetter(opt) { return String(opt == null ? '' : opt).replace(/^\s*[A-Ha-h]\s*[).:\]]\s+/, '').trim(); }
function remapLetters(text, map) {
  if (!text) return text;
  const sub = L => (map[L] != null ? map[L] : L);
  // One pass, so a letter that was just rewritten is never rewritten again.
  //   "(A)"  ·  "A) …" after a space or quote  ·  "option A", "options A and C",
  //   "answer B", "choice D" (the letters must be capitals; "answer a" is prose)
  const re = /\(([A-H])\)|(^|[\s"'“])([A-H])\)|\b([Oo]ptions?|[Aa]nswers?|[Cc]hoices?)(\s+)([A-H](?:\s*(?:,|and|or|&|\/)\s*[A-H])*)\b/g;
  return String(text).replace(re, (m, p1, pre, p3, word, sp, list) => {
    if (p1) return '(' + sub(p1) + ')';
    if (p3) return pre + sub(p3) + ')';
    return word + sp + list.replace(/[A-H]/g, sub);
  });
}

/**
 * Re-orders options so correct answers spread evenly over the letters.
 * Works on [{options:[...], correct:index, explanation?, sampleAnswer?}].
 * Deterministic for the same questions, so a regenerated view does not shuffle
 * under the student. Questions with an unusual option count are left alone.
 */
function balanceAnswers(questions) {
  const list = Array.isArray(questions) ? questions : [];
  // Incremental: the page shows questions as soon as a first batch arrives
  // and never re-renders ones already on screen, so each question is placed
  // exactly once (marked `balanced`) and later batches fill whichever letters
  // are behind. Re-running on a grown list leaves earlier questions alone.
  const counts = [0, 0, 0, 0];
  // An option that points at other options ("Both B and C", "All of the
  // above") is only true in its original order — moving it made a wrong pair
  // the marked answer. Those questions stay where the model put them.
  list.forEach(q => {
    if (q && !q.balanced && Array.isArray(q.options) && q.options.some(refersToOtherOptions)) q.balanced = true;
    if (q && q.balanced && Number.isInteger(q.correct) && q.correct < 4) counts[q.correct]++;
  });
  const eligible = list.filter(q => q && !q.balanced && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= LETTERS.length &&
    Number.isInteger(q.correct) && q.correct >= 0 && q.correct < q.options.length);
  if (!eligible.length) return list;
  eligible.forEach(q => {
    const k = q.options.length;
    // The least-used letter(s) available for this option count; ties broken
    // by the question text, so the same question always lands the same way.
    const avail = Array.from({ length: Math.min(k, 4) }, (_, i) => i);
    const low = Math.min(...avail.map(i => counts[i]));
    const tied = avail.filter(i => counts[i] === low);
    const target = tied[hashStr(String(q.question || '')) % tied.length];
    counts[target]++;
    q.balanced = true;
    const texts = q.options.map(stripLetter);
    const right = texts[q.correct];
    const others = texts.map((t, j) => ({ t, j })).filter(o => o.j !== q.correct);
    const order = others.slice();
    order.splice(target, 0, { t: right, j: q.correct });
    const map = {};
    order.forEach((o, newIdx) => { map[LETTERS[o.j]] = LETTERS[newIdx]; });
    q.options = order.map((o, newIdx) => LETTERS[newIdx] + ') ' + o.t);
    q.correct = target;
    if (q.explanation) q.explanation = remapLetters(q.explanation, map);
    if (q.sampleAnswer) q.sampleAnswer = remapLetters(q.sampleAnswer, map);
    if (q.correct_answer) q.correct_answer = LETTERS[target];
  });
  return list;
}

// ── Checking modes that do not cite pages ───────────────────────────────────
//
// Tutor lessons, practice tests, summaries and fill-in-the-blanks are written
// without page ids, so verifyClaims cannot be pointed at the right pages by
// citation. Each claim is matched to the pages that share the most of its
// content words instead, and checked against those (plus neighbours).

function pagesForClaims(pages, texts, perClaim) {
  const pageWords = pages.map(p => new Set(contentWords(p.text)));
  return texts.map(t => {
    const w = Array.from(new Set(contentWords(t)));
    if (!w.length) return [];
    return pageWords
      .map((set, i) => ({ i, s: w.filter(x => set.has(x)).length }))
      .filter(x => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, perClaim || 2)
      .map(x => pages[x.i].id);
  });
}

/**
 * Verdict per claim — S (in source), N (not in source), C (contradicts),
 * G (no factual content) or '?' (not checked). files are the page-marked
 * uploads; with no text there is nothing to check against, so all '?'.
 */
async function checkAgainstSource({ apiKey, files, claims, hardStop, langInstr, meter: sharedMeter, tagFor }) {
  const texts = (claims || []).map(c => String(typeof c === 'string' ? c : (c && c.text) || ''));
  const pages = toPages(files || []);
  if (!apiKey || !pages.length || !texts.length) return texts.map(() => '?');
  const meter = sharedMeter || makeMeter();
  if (hardStop) meter.hardStop = hardStop;
  const call = makeCaller(apiKey, meter);
  const limit = makeLimiter(16);
  const byId = new Map(pages.map((p, i) => [p.id, Object.assign(p, { order: i })]));
  const pageText = {
    contextFor(ids, spread, maxChars) {
      const idx = new Set();
      ids.forEach(id => { const p = byId.get(id); if (!p) return; for (let d = -spread; d <= spread; d++) idx.add(p.order + d); });
      if (!idx.size) return '';
      const picked = Array.from(idx).filter(i => i >= 0 && i < pages.length).sort((a, b) => a - b).map(i => pages[i]);
      let txt = renderPages(picked);
      if (txt.length > maxChars) txt = renderPages(pages.filter(p => ids.includes(p.id))).slice(0, maxChars);
      return txt;
    },
  };
  const ids = pagesForClaims(pages, texts, 2);
  // Small batches keep each batch's pages few, so its source fits the budget.
  const verdicts = texts.map(() => '?');
  const BATCH = 10;
  const langNote = langInstr ? '\nThe items may be in a different language from the source.' : '';
  await Promise.all(Array.from({ length: Math.ceil(texts.length / BATCH) }, (_, b) => (async () => {
    const lo = b * BATCH, hi = Math.min(texts.length, lo + BATCH);
    const slice = [];
    for (let i = lo; i < hi; i++) slice.push({ text: texts[i], pages: ids[i] });
    // Tagged by the mode of the batch's first claim (batches rarely mix modes).
    const v = await verifyClaims(call, limit, slice, pageText, langNote, hardStop, (tagFor && tagFor(lo)) || 'check');
    v.forEach((x, k) => { verdicts[lo + k] = x; });
  })()));
  return verdicts;
}

// ── Multiple-choice answer check ────────────────────────────────────────────
//
// A quiz answer key written by the same call that wrote the question is
// sometimes wrong, and sometimes two options are both defensible ("4 ATP"
// total vs "2 ATP" net). Every question is answered again, blind: the checker
// sees the question and options only, never the marked answer or the
// explanation. With an upload it answers from the student's pages.
//   agrees, and no other option is defensible  → kept
//   anything else                               → asked again on gpt-4o;
//                                                 kept only if gpt-4o agrees
// A question neither model confirms is removed. One whose check could not run
// at all (outage, out of time) is kept and counted as unchecked.

const SYS_MCQ = [
  'You are taking a multiple-choice test. Answer every question yourself.',
  'If SOURCE material is given it is the only authority: the correct option is the one the SOURCE supports, even where you would otherwise answer differently.',
  'Test EVERY option against the question (and the SOURCE, if given) before choosing — not just the one that looks right.',
  'For each question give "why" (under 25 words: the fact your answer rests on, the arithmetic for numbers, and why any other true-looking option fails), then "answer" (the single best letter, or "none" if no option is correct), then "also": letters of any OTHER option that is also true as the question is worded — for example a total versus a net amount when the question does not say which, or a second option the SOURCE also describes that way. Use [] when only one option can be right.',
  'Return JSON {"a":[{"i":1,"why":"...","answer":"B","also":[]}]} with one entry per question.',
].join('\n');

function mcqForm(q) {
  if (!q || !q.question) return null;
  if (Array.isArray(q.options)) {
    const c = q.correct;
    if (q.options.length < 2 || q.options.length > LETTERS.length || !Number.isInteger(c) || c < 0 || c >= q.options.length) return null;
    return { texts: q.options.map(stripLetter), correct: c };
  }
  if (q.options && typeof q.options === 'object') {
    const keys = LETTERS.split('').filter(l => q.options[l] != null && String(q.options[l]).trim());
    const c = keys.indexOf(String(q.correct_answer || '').trim().toUpperCase().charAt(0));
    if (keys.length < 2 || c < 0) return null;
    return { texts: keys.map(k => stripLetter(q.options[k])), correct: c };
  }
  return null;
}

/** Verdict per question: 'ok', 'wrong', 'ambiguous', or '?' (not checked). */
async function verifyMcq({ apiKey, questions, files, langInstr, meter, hardStop, tag }) {
  const list = Array.isArray(questions) ? questions : [];
  const verdicts = list.map(() => '?');
  if (!apiKey || !list.length) return verdicts;
  const forms = list.map(mcqForm);
  const pages = toPages(files || []);
  const order = new Map(pages.map((p, i) => [p.id, i]));
  const call = makeCaller(apiKey, meter || makeMeter());
  const limit = makeLimiter(8);
  const sourceFor = (idx) => {
    if (!pages.length) return '';
    const ids = new Set();
    pagesForClaims(pages, idx.map(i => list[i].question + ' ' + forms[i].texts.join(' ')), 2).forEach(a => a.forEach(id => ids.add(id)));
    const pick = new Set();
    ids.forEach(id => { const o = order.get(id); for (let d = -1; d <= 1; d++) if (o + d >= 0 && o + d < pages.length) pick.add(o + d); });
    return renderPages(Array.from(pick).sort((a, b) => a - b).map(i => pages[i])).slice(0, 16000);
  };
  const ask = async (model, idx) => {
    if (hardStop && Date.now() > hardStop) return new Map();
    const src = sourceFor(idx);
    const qs = idx.map((qi, k) => (k + 1) + '. ' + String(list[qi].question).slice(0, 700) + '\n' +
      forms[qi].texts.map((t, j) => '   ' + LETTERS[j] + ') ' + String(t).slice(0, 300)).join('\n')).join('\n');
    const r = await call({ model, temperature: 0, maxTokens: 400 + idx.length * 90, timeoutMs: 60000, tag: tag || 'mcq-check',
      system: SYS_MCQ + (langInstr ? '\nThe questions may be in another language from the source; judge the meaning.' : ''),
      user: (src ? 'SOURCE:\n' + src + '\n\n' : '') + 'QUESTIONS:\n' + qs });
    const out = new Map();
    for (const e of (r && r.a) || []) if (e && e.i >= 1 && e.i <= idx.length) out.set(idx[e.i - 1], e);
    return out;
  };
  const judge = (qi, e) => {
    if (!e) return '?';
    const n = forms[qi].texts.length;
    const raw = String(e.answer || '').trim();
    const pick = /^none/i.test(raw) ? -1 : LETTERS.indexOf(raw.toUpperCase().charAt(0));
    const also = (Array.isArray(e.also) ? e.also : [])
      .map(x => LETTERS.indexOf(String(x).trim().toUpperCase().charAt(0)))
      .filter(j => j >= 0 && j < n && j !== pick);
    if (pick !== forms[qi].correct) return 'wrong';
    return also.length ? 'ambiguous' : 'ok';
  };
  const run = async (model, idx, size) => {
    const got = new Map();
    const batches = [];
    for (let i = 0; i < idx.length; i += size) batches.push(idx.slice(i, i + size));
    await Promise.all(batches.map(b => limit(async () => {
      try { (await ask(model, b)).forEach((e, k) => got.set(k, e)); } catch (e) { /* left unchecked */ }
    })));
    return got;
  };
  const all = list.map((q, i) => i).filter(i => forms[i]);
  const first = await run(MODEL_FAST, all, 8);
  const again = [];
  all.forEach(i => { verdicts[i] = judge(i, first.get(i)); if (verdicts[i] !== 'ok') again.push(i); });
  if (again.length) {
    const second = await run(MODEL_VISION, again, 5);
    again.forEach(i => { const v = judge(i, second.get(i)); if (v !== '?' || verdicts[i] === '?') verdicts[i] = v; });
  }
  return verdicts;
}

/** The questions a second, blind answer confirms — plus a count of what went. */
async function keepVerifiedMcq(questions, opts) {
  const list = Array.isArray(questions) ? questions : [];
  const report = { checked: 0, wrong: 0, ambiguous: 0, unchecked: 0 };
  if (!list.length) return { kept: list, report };
  const v = await verifyMcq(Object.assign({}, opts, { questions: list }));
  const kept = list.filter((q, i) => {
    if (v[i] === '?') { if (mcqForm(q)) report.unchecked++; return true; }
    report.checked++;
    if (v[i] === 'wrong') { report.wrong++; return false; }
    if (v[i] === 'ambiguous') { report.ambiguous++; return false; }
    return true;
  });
  return { kept, report };
}

/** Same, for the multiple-choice questions inside a practice test. */
async function keepVerifiedPracticeMcq(pt, opts) {
  const report = { checked: 0, wrong: 0, ambiguous: 0, unchecked: 0 };
  if (!pt || !Array.isArray(pt.sections)) return report;
  const mc = [];
  pt.sections.forEach(sec => (sec && Array.isArray(sec.questions) ? sec.questions : []).forEach(q => { if (mcqForm(q)) mc.push(q); }));
  if (!mc.length) return report;
  const r = await keepVerifiedMcq(mc, opts);
  const keep = new Set(r.kept);
  pt.sections.forEach(sec => { if (sec && Array.isArray(sec.questions)) sec.questions = sec.questions.filter(q => !mcqForm(q) || keep.has(q)); });
  pt.sections = pt.sections.filter(sec => sec && Array.isArray(sec.questions) && sec.questions.length);
  return r.report;
}

// ── Fill-in-the-blank check ─────────────────────────────────────────────────
//
// Blanks were never checked for sense. Measured on four real sets: a meiosis
// sentence with its two answers swapped ("half the chromosome number" →
// "diploid"), an economics answer that was backwards, blanks any of several
// words could fill, and sentences that print their own answer next to the gap.
// Each completed sentence is judged; gpt-4o-mini first, and anything it does
// not pass is judged again on gpt-4o. Only a sentence both reject is removed.

const SYS_FITB = [
  'You check fill-in-the-blank sentences a student will see. Each item shows the sentence with numbered gaps, the answer for each gap, and the completed sentence.',
  'If SOURCE material is given it is the only authority on what is true.',
  'Verdicts:',
  '"wrong": the completed sentence is false or contradicts itself, an answer is in the wrong gap, or an answer does not fit the grammar of its gap.',
  '"ambiguous": a gap could just as well be filled by a DIFFERENT idea (not a synonym) that makes an equally true sentence, so the shown answer looks arbitrary.',
  '"giveaway": the sentence already states the answer (the same word or term appears elsewhere in it) or makes it trivial.',
  '"ok": true, each gap has one clear answer, and nothing gives it away.',
  'Each item also shows how an INDEPENDENT SOLVER filled the gaps without seeing the answers. Where the solver means something different from ANSWERS, work out which is right first: if ANSWERS is the wrong one → "wrong"; if both give true sentences → "ambiguous". A synonym or a different wording of the same idea is not a difference, and neither is filling interchangeable gaps in the other order ("demanded"/"supplied" in "quantity ___ equals quantity ___").',
  'Only say "wrong" when you can name the false statement or the misfit word in "why".',
  'Judge the COMPLETED sentence on its own first: read it as a statement and decide whether it is true (cause and effect in the right direction, each term in the right place). A false completed sentence is "wrong" even if some other filling would make it true. So is one that is not correct English once filled ("turns twice times", "a increase").',
  'For each item write "why" (under 25 words), then "true" (is the completed sentence true?), then "v". Return JSON {"r":[{"i":1,"why":"...","true":true,"v":"ok"}]} with one entry per item.',
].join('\n');

const SYS_FILL = [
  'Fill each numbered gap with the word or short phrase that makes the sentence true and grammatical (by the SOURCE, if given).',
  'Return JSON {"r":[{"i":1,"fill":["gap 1","gap 2"]}]} with one entry per sentence and one fill per gap.',
].join('\n');

// The answer printed elsewhere in its own sentence ("... uses ___ directly; it
// stops without oxygen ..." → "oxygen"). Short answers (numbers, "ATP") are
// left alone: they repeat legitimately.
function givesItAway(item) {
  const text = String(item.text || '');
  return (item.blanks || []).some(b => {
    const a = String(b || '').trim().toLowerCase();
    if (a.length < 4) return false;
    const esc = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^a-z0-9])' + esc + '([^a-z0-9]|$)', 'i').test(text.replace(/_{2,}/g, ' '));
  });
}

function fitbForm(item) {
  if (!item || typeof item.text !== 'string') return null;
  const gaps = item.text.match(/_{2,}/g) || [];
  const answers = Array.isArray(item.blanks) ? item.blanks.map(b => String(b == null ? '' : b).trim()) : [];
  if (!gaps.length || gaps.length !== answers.length || answers.some(a => !a)) return null;
  let k = 0, n = 0;
  const numbered = item.text.replace(/_{2,}/g, () => '[' + (++n) + ']');
  const filled = item.text.replace(/_{2,}/g, () => answers[k++]);
  return { numbered, filled, answers };
}

/** Verdict per sentence: 'ok', 'wrong', 'ambiguous', 'giveaway', 'broken' (blank count
 *  does not match its answers) or '?' (not checked). */
async function verifyFitb({ apiKey, sentences, files, langInstr, meter, hardStop, tag, firstModel }) {
  const list = Array.isArray(sentences) ? sentences : [];
  const forms = list.map(fitbForm);
  const verdicts = list.map((it, i) => (forms[i] ? '?' : 'broken'));
  if (!apiKey || !list.length) return verdicts;
  const pages = toPages(files || []);
  const order = new Map(pages.map((p, i) => [p.id, i]));
  const call = makeCaller(apiKey, meter || makeMeter());
  const limit = makeLimiter(8);
  const sourceFor = (idx) => {
    if (!pages.length) return '';
    const ids = new Set();
    pagesForClaims(pages, idx.map(i => forms[i].filled), 2).forEach(a => a.forEach(id => ids.add(id)));
    const pick = new Set();
    ids.forEach(id => { const o = order.get(id); for (let d = -1; d <= 1; d++) if (o + d >= 0 && o + d < pages.length) pick.add(o + d); });
    return renderPages(Array.from(pick).sort((a, b) => a - b).map(i => pages[i])).slice(0, 16000);
  };
  const solver = new Map();
  const blind = async (idx) => {
    const batches = [];
    for (let i = 0; i < idx.length; i += 10) batches.push(idx.slice(i, i + 10));
    await Promise.all(batches.map(b => limit(async () => {
      if (hardStop && Date.now() > hardStop) return;
      const src = sourceFor(b);
      try {
        const r = await call({ model: MODEL_FAST, temperature: 0, maxTokens: 200 + b.length * 50, timeoutMs: 60000, tag: tag || 'fitb-check',
          system: SYS_FILL, user: (src ? 'SOURCE:\n' + src + '\n\n' : '') + 'SENTENCES:\n' + b.map((qi, k) => (k + 1) + '. ' + forms[qi].numbered.slice(0, 600)).join('\n') });
        for (const e of (r && r.r) || []) if (e && e.i >= 1 && e.i <= b.length && Array.isArray(e.fill)) solver.set(b[e.i - 1], e.fill.map(x => String(x).slice(0, 120)));
      } catch (e) { /* judged without it */ }
    })));
  };
  const run = async (model, idx, size) => {
    const got = new Map();
    const batches = [];
    for (let i = 0; i < idx.length; i += size) batches.push(idx.slice(i, i + size));
    await Promise.all(batches.map(b => limit(async () => {
      if (hardStop && Date.now() > hardStop) return;
      const src = sourceFor(b);
      const items = b.map((qi, k) => (k + 1) + '. SENTENCE: ' + forms[qi].numbered.slice(0, 600) + '\n   ANSWERS: ' +
        forms[qi].answers.map((a, j) => '[' + (j + 1) + '] ' + a.slice(0, 120)).join('  ') + '\n   COMPLETED: ' + forms[qi].filled.slice(0, 700) +
        (solver.has(qi) ? '\n   INDEPENDENT SOLVER FILLED: ' + solver.get(qi).map((a, j) => '[' + (j + 1) + '] ' + a).join('  ') : '')).join('\n');
      try {
        const r = await call({ model, temperature: 0, maxTokens: 300 + b.length * 70, timeoutMs: 60000, tag: tag || 'fitb-check',
          system: SYS_FITB + (langInstr ? '\nThe sentences may be in another language from the source; judge the meaning.' : ''),
          user: (src ? 'SOURCE:\n' + src + '\n\n' : '') + 'ITEMS:\n' + items });
        for (const e of (r && r.r) || []) {
          let v = String(e && e.v || '').toLowerCase();
          if (e && e.true === false) v = 'wrong';
          if (e && e.i >= 1 && e.i <= b.length && ['ok', 'wrong', 'ambiguous', 'giveaway'].includes(v)) got.set(b[e.i - 1], v);
        }
      } catch (e) { /* left unchecked */ }
    })));
    return got;
  };
  list.forEach((it, i) => { if (forms[i] && givesItAway(it)) verdicts[i] = 'giveaway'; });
  const all = list.map((x, i) => i).filter(i => forms[i] && verdicts[i] !== 'giveaway');
  await blind(all);
  const lead = firstModel || MODEL_FAST;
  const first = await run(lead, all, 10);
  const again = [];
  all.forEach(i => { const v = first.get(i); if (v) verdicts[i] = v; if (v !== 'ok') again.push(i); });
  if (again.length) {
    const second = await run(MODEL_VISION, again, 6);
    again.forEach(i => { const v = second.get(i); if (v) verdicts[i] = v; });
  }
  return verdicts;
}

/** Keeps the fill-in-the-blank sentences that pass; counts what went and why. */
async function keepVerifiedFitb(fitb, opts) {
  const report = { checked: 0, wrong: 0, ambiguous: 0, giveaway: 0, broken: 0, unchecked: 0 };
  if (!fitb || !Array.isArray(fitb.sentences) || !fitb.sentences.length) return report;
  const v = await verifyFitb(Object.assign({}, opts, { sentences: fitb.sentences }));
  fitb.sentences = fitb.sentences.filter((s, i) => {
    if (v[i] === '?') { report.unchecked++; return true; }
    if (v[i] === 'broken') { report.broken++; return false; }
    report.checked++;
    if (v[i] === 'ok') return true;
    report[v[i]]++;
    // Answers are revealed, not typed, so a second valid answer does no harm.
    return v[i] === 'ambiguous';
  });
  // The page splits on exactly three underscores; "____" left a stray "_".
  fitb.sentences.forEach(s => { if (s && typeof s.text === 'string') s.text = s.text.replace(/_{2,}/g, '___'); });
  return report;
}

module.exports = { capItems, tidyNoteFields, splitSentences, tidyOverview, groupNoteTopics,
  AI_ERRORS, noteAiError, isFatalAiError,
  runGrounded, toPages, chunkPages, coveredBy, norm, fragmentsOf, contentWords,
  balanceAnswers, mergeNoteSections, checkAgainstSource, pagesForClaims, remapLetters,
  verifyMcq, keepVerifiedMcq, keepVerifiedPracticeMcq, mcqForm, verifyFitb, keepVerifiedFitb, fitbForm,
  makeMeter, usageCost, mapKeyFor, MAP_VERSION, rescueMissedLines, isAdminConcept, stripFiller, stripVague, foldAdminSections, mergeThinRuns,
};
