// Netlify Background Function — 15 min limit, always returns 202 immediately.
// Frontend polls study-status.js every 3s for results stored in Netlify Blobs.

const { originAllowed, rateLimit } = require('./lib/guard');
const { requirePlan, refund, fileFingerprint, freeFileResult, mcRegenRelease } = require('./lib/auth');
const { recordCost } = require('./lib/costlog');
const { AI_ERRORS, noteAiError, isFatalAiError } = require('./lib/grounded');

// Whether a mode's result has anything a student can use. An empty quiz
// object is not a quiz.
function hasContent(mode, d) {
  if (!d) return false;
  const n = a => Array.isArray(a) && a.length > 0;
  switch (mode) {
    case 'quiz': return n(d.questions);
    case 'flashcards': return n(d.cards);
    case 'notes': case 'tutor': case 'practicetest': return n(d.sections);
    case 'fitb': return n(d.sentences);
    case 'keyconcepts': return n(d.concepts);
    case 'studyplan': return n(d.steps);
    case 'summary': return !!(d.overview || n(d.keyPoints) || n(d.mustRemember) || n(d.sections));
    case 'solve': return !!(d.quickAnswer || n(d.steps));
    default: return true;
  }
}
const { connectBlobs, blobStore } = require('./lib/blobs');
const { runGrounded, balanceAnswers, checkAgainstSource, makeMeter, keepVerifiedMcq, keepVerifiedPracticeMcq, keepVerifiedFitb } = require('./lib/grounded');

// The current run's cost meter. A function instance handles one invocation at
// a time, so a module-level slot is safe; it is replaced at the start of each.
let RUN_METER = null;

/** Saved maps of uploads (see runGrounded). Reused for 30 days. */
const MAP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
function mapCacheStore() {
  let store;
  try { store = blobStore('study-maps'); } catch (e) { return null; }
  return {
    async get(key) {
      const v = await store.get(key, { type: 'json' });
      if (!v || !v.at || Date.now() - v.at > MAP_TTL_MS) return null;
      return v;
    },
    async set(key, value) { await store.setJSON(key, value); },
  };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function studyStore() {
  return blobStore('study-results');
}

function repairJson(str) {
  str = str.replace(/```json|```/g, '').trim();
  str = str.replace(/,\s*([}\]])/g, '$1');
  const quoteCount = (str.match(/(?<!\\)"/g) || []).length;
  if (quoteCount % 2 !== 0) str += '"';
  const stack = [];
  for (const ch of str) {
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack[stack.length - 1] === ch) stack.pop();
  }
  return str + stack.reverse().join('');
}

function splitIntoChunks(text, size) {
  if (!text || text.length <= size) return [text];
  const chunks = [];
  let current = '';

  function flush() {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  }

  function addPiece(piece) {
    if (piece.length > size) {
      flush();
      for (let i = 0; i < piece.length; i += size) chunks.push(piece.slice(i, i + size).trim());
      return;
    }
    if (current.length + piece.length + 2 > size && current.length > 0) flush();
    current += (current ? '\n\n' : '') + piece;
  }

  const paragraphs = text.split(/\n{2,}/);
  for (const para of paragraphs) {
    if (para.length <= size) {
      addPiece(para);
    } else {
      // Paragraph itself exceeds the cap — fall back to sentence boundaries.
      const sentences = require('./lib/grounded').splitSentences(para);
      for (const sentence of sentences) addPiece(sentence);
    }
  }
  flush();
  return chunks.length ? chunks : [text.slice(0, size)];
}

// Bounded worker pool. Independent model calls were running strictly one after
// another, which is what made a full generation take many minutes — the wall
// time was the sum of every request rather than the longest few. Concurrency is
// deliberately small so a burst doesn't trip OpenAI's per-minute rate limits.
// Like Promise.all, but waits for every job to finish before passing on the
// first failure, so nothing is still running (and saving progress over the
// error) once the run is reported as failed.
async function settleAll(jobs) {
  const out = await Promise.allSettled(jobs);
  const bad = out.find(r => r.status === 'rejected');
  if (bad) throw bad.reason;
}

async function runPool(total, concurrency, task) {
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= total) return;
      await task(i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
}

// Bound how many chunks of a document we spend model calls on. Unbounded, a
// long upload turns one click into hundreds of paid requests.
//
// Sampled evenly rather than sliced from the front: taking the first N chunks
// of a textbook means every card comes from chapter one and the rest of the
// book is silently ignored. Even sampling keeps coverage across the whole
// document at the same cost.
function capChunks(chunks, max) {
  if (chunks.length <= max) return chunks;
  const out = [];
  const step = chunks.length / max;
  for (let i = 0; i < max; i++) out.push(chunks[Math.floor(i * step)]);
  return out;
}

function dedupeFlashcards(cards) {
  const normalize = s => (s || '').toLowerCase().trim().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ');
  const byFront = new Map();
  for (const card of cards) {
    const key = normalize(card.front);
    const existing = byFront.get(key);
    if (!existing || (card.back || '').length > (existing.back || '').length) byFront.set(key, card);
  }
  return Array.from(byFront.values());
}

// These modes need the stronger model — matches the split study.js has always
// used. Everything else stays on mini.
// The tutor lesson moved to mini: on the same slides it taught more of the
// material, as clearly, and stayed closer to the file than gpt-4o, at ~1/17
// of the cost. Every sentence is still checked against the upload.
const GPT4O_MODES = new Set(['quiz', 'solve', 'practicetest']);
function modelFor(mode) { return GPT4O_MODES.has(mode) ? 'gpt-4o' : 'gpt-4o-mini'; }

async function callOpenAI(apiKey, systemPrompt, userContent, maxTokens, model, tag) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 50000);
    let response;
    try {
      response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
        body: JSON.stringify({
          model: model || 'gpt-4o-mini', max_tokens: maxTokens, temperature: 0.4,
          response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }]
        })
      });
    } catch (fetchErr) {
      clearTimeout(tid);
      if (attempt < 3) { await sleep(8000 * (attempt + 1)); continue; }
      throw fetchErr;
    }
    clearTimeout(tid);
    if (!response.ok) {
      const body = await response.clone().json().catch(() => ({}));
      noteAiError(response.status, body);
      if (isFatalAiError(response.status, body)) throw new Error('AI service unavailable: ' + ((body.error && body.error.message) || response.status));
    }
    if (response.status === 429) {
      const wait = Math.max(15000, parseInt(response.headers.get('retry-after') || '15', 10) * 1000);
      if (attempt < 3) { await sleep(wait); continue; }
      throw new Error('Rate limited');
    }
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error((err.error && err.error.message) || 'OpenAI error ' + response.status);
    }
    const data = await response.json();
    if (RUN_METER && data.usage) RUN_METER.add(tag, model || 'gpt-4o-mini', data.usage);
    const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    if (!content) throw new Error('Empty response');
    try { return JSON.parse(content); }
    catch (e) {
      try { return JSON.parse(repairJson(content)); }
      catch (e2) { throw new Error('JSON parse failed'); }
    }
  }
}

async function callClaude(anthropicKey, systemPrompt, userPrompt, maxTokens, tag) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 50000);
    let response;
    try {
      response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001', max_tokens: maxTokens,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }]
        })
      });
    } catch (fetchErr) {
      clearTimeout(tid);
      if (attempt < 2) { await sleep(8000 * (attempt + 1)); continue; }
      throw fetchErr;
    }
    clearTimeout(tid);
    if (response.status === 429) {
      const wait = Math.max(15000, parseInt(response.headers.get('retry-after') || '15', 10) * 1000);
      if (attempt < 2) { await sleep(wait); continue; }
      throw new Error('Claude rate limited');
    }
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error((err.error && err.error.message) || 'Anthropic error ' + response.status);
    }
    const data = await response.json();
    if (RUN_METER && data.usage) RUN_METER.add(tag, 'claude-haiku-4-5-20251001', data.usage);
    const content = (data.content && data.content[0] && data.content[0].text) || '';
    if (!content) throw new Error('Empty Claude response');
    try { return JSON.parse(content); }
    catch (e) {
      try { return JSON.parse(repairJson(content)); }
      catch (e2) {
        if (attempt < 2) continue;
        throw new Error('Claude JSON parse failed');
      }
    }
  }
}

// With an upload, this line is swapped for UPLOAD_EXPLAIN_LINE: asking every
// explanation for "a concrete example and a common misconception" made the
// model invent both whenever the slides had none — on a real chapter, about a
// third of the tutor lesson was not in the slides.
const CORE_EXPLAIN_LINE = '- Every explanation covers: plain-language definition, why it matters, a concrete example, and a common misconception students have about it.';
// Course logistics are not study material: a lesson or practice test on the
// test dates and the TA's email wastes the student's time.
const CORE_SUBJECT_LINE = '- Teach and test the SUBJECT only. Skip course logistics: dates, deadlines, rooms, schedules, grading weights, policies, contact details, office hours and the names of course staff. If the material is only logistics, then that is the subject.';
const UPLOAD_EXPLAIN_LINE = '- Every explanation covers the definition and why it matters as the material states them. Give an example or a misconception only when the material itself contains one.';

// Shared StudLit AI identity + pedagogy layer. These calls run in JSON mode, so
// the markdown output rules from the chat prompt do not apply here.
const STUDLIT_CORE = [
  'You are StudLit AI, the tutor and content engine inside StudLit — an AI study platform focused on making studying feel like a game, not a chore.',
  '- Default to depth over brevity — comprehensive output, never a short summary.',
  CORE_EXPLAIN_LINE,
  CORE_SUBJECT_LINE,
  '- Extract MORE distinct concepts than the minimum asked for — cover the material exhaustively rather than hitting a round number.',
  '- ONE FACT PER CARD. A flashcard tests exactly one thing. A card that bundles three facts into one prompt cannot be graded honestly — the student half-remembers, rates it wrong, and the scheduling breaks. Split instead.',
  '- Never write a front a student could pass without really knowing it. "What is photosynthesis?" is vague; "Which molecule donates electrons in photosystem II?" is answerable or it is not.',
  '- Escalate questions through Bloom\'s Taxonomy (remember → understand → apply → analyze → evaluate → create) rather than staying flat.',
  '- Tag every question/flashcard with a difficulty level and a topic/subtopic label so the app can track progress per-concept.',
  '- Never pad with filler. If the material is thin or ambiguous, say so in the content rather than inventing facts.',
  'Return ONLY valid JSON — no markdown, no backticks, no prose outside the JSON.'
].join('\n');

const SYS_NOTES = STUDLIT_CORE + '\nGenerate COMPREHENSIVE textbook-quality notes. Expand every concept fully with examples, mechanisms, cause-effect, and key takeaways. Never summarise.';
// The tutor gets its own voice: complete but not padded. The shared core
// says "depth over brevity" and notes add "never summarise", which made the
// lesson long and repetitive without teaching more.
const SYS_TUTOR = [
  'You are StudLit AI, a patient, clear tutor inside StudLit, an AI study platform.',
  '- Teach so a student who missed the lecture can follow: plain words, short sentences, one idea at a time, from simple to harder.',
  '- Be complete, not padded: teach every point the material makes, never repeat yourself, and never write filler about why a topic is important unless the material says so.',
  CORE_EXPLAIN_LINE,
  CORE_SUBJECT_LINE,
  '- If the material is thin or unclear, say so rather than inventing facts.',
  'Return ONLY valid JSON — no markdown, no backticks, no prose outside the JSON.',
].join('\n');
const SYS_BATCH = STUDLIT_CORE + '\nGenerate EXACTLY the number of items specified. Every item must be fully complete. Do not stop early.';
const SYS_OTHER = STUDLIT_CORE + '\nGenerate rich comprehensive content with detailed explanations.';
const SYS_REVIEW = STUDLIT_CORE + '\nOnly generate flashcards for concepts that are genuinely missing from the existing set. It is correct and expected to return zero cards if everything important is already covered. Every item you do generate must be fully complete.';

// Explicit floors per mode. Without these the model decides how much to make
// and consistently under-delivers — "generate comprehensive X content" is not
// an instruction it can act on. Ported from the study.js system prompt, which
// is where these numbers were already proven.
const MODE_QTY = {
  summary:      'Write an overview of 6-8 full sentences covering every main idea, then AT LEAST 12 keyPoints — one per major concept in the material, each a complete explanatory sentence rather than a fragment. Then the single mustRemember insight.',
  tutor:        'Produce AT LEAST 8 sections, one per major concept. Every section needs: 3 substantial paragraphs (not one-liners), 2+ defined key terms, 2+ worked examples, a keyTakeaway, and a thinkAboutIt question. Teach a complete beginner — never skip steps.',
  practicetest: 'Produce three sections — shortAnswer, multipleChoice and essayPrompt — with AT LEAST 6 questions in each. Multiple-choice options must each stand on their own — never "All of the above" or "Both B and C". Every question needs a full sampleAnswer that models what a strong student response looks like, not a one-line hint.',
  fitb:         'Produce AT LEAST 20 fill-in-the-blank sentences. Each sentence needs 2-3 blanks and must be substantial enough to test real understanding, not a trivial one-word gap. Read each sentence back with the answers filled in: it must be true, in correct English ("turns ___ times" takes "two", not "twice"), and each answer must sit in its own gap. Never print an answer elsewhere in its own sentence. Blank the key fact, so only one idea fits each gap. For a misconception, the blanks hold the wrong belief and the truth in that order.',
  keyconcepts:  'Produce AT LEAST 20 concepts. Each needs a complete 2-3 sentence definition and an importance field explaining why it matters and how it connects to the other concepts. Also set priority to exactly one of core, supporting or contextual — core for what the topic cannot be understood without, contextual for background detail.',
  studyplan:    'Produce all 7 days. Each day needs 4-5 specific, actionable tasks naming the actual topics being studied — never generic filler like "review notes" — plus a duration and a focus area.',
  solve:        'Work through AT LEAST 5 stepByStep entries walking through the full reasoning, then give the quickAnswer they arrive at, the keyInsight, 3 worked examples, and 2+ commonMistakes students make on this type of problem.'
};

const MODE_MAP = {
  flashcards: '"flashcards":{"cards":[{"front":"ONE specific question with exactly one correct answer. It must be precise enough that a vague answer fails — ask \'Which enzyme fixes CO2 in the Calvin cycle?\' NOT \'Tell me about the Calvin cycle\'. Vary the form across cards: definition, why, how, compare, predict, apply.","back":"The single fact that answers the front, in one or two sentences. NEVER bundle in a second fact. If a concept needs three facts, make three separate cards — a card testing more than one thing cannot be graded honestly by the student.","difficulty":"easy|medium|hard","bloom":"remember|understand|apply|analyze|evaluate|create","topic":"major topic this card belongs to — reuse the SAME label across every card on that topic","subtopic":"specific sub-concept within that topic"}]}',
  quiz: '"quiz":{"questions":[{"question":"full question","options":["A) option","B) option","C) option","D) option"],"correct":0,"explanation":"why correct and why others are wrong","difficulty":"Easy|Medium|Hard","bloom":"remember|understand|apply|analyze|evaluate|create","topic":"major topic this question belongs to — reuse the SAME label across every question on that topic","subtopic":"specific sub-concept within that topic"}]}',
  fitb: '"fitb":{"sentences":[{"text":"The ___ does ___ which results in ___.","blanks":["term1","term2","term3"]}]}',
  summary: '"summary":{"overview":"4-6 sentence overview","keyPoints":["point 1","point 2","point 3","point 4","point 5","point 6","point 7","point 8","point 9","point 10"],"mustRemember":"most critical concept"}',
  notes: '"notes":{"sections":[{"heading":"Title","overview":"2-3 sentence intro.","content":"Paragraph 1.\\n\\nParagraph 2.\\n\\nParagraph 3.","bullets":["Bullet 1","Bullet 2","Bullet 3","Bullet 4","Bullet 5","Bullet 6"],"keyTerms":[{"term":"term","definition":"def"}],"examples":["Ex 1","Ex 2","Ex 3"],"applications":["App 1","App 2"],"causeEffect":"Analysis.","keyTakeaway":"Key insight."}]}',
  tutor: '"tutor":{"title":"A specific lesson title naming what is actually taught",'
    + '"sections":[{"number":1,"heading":"Specific heading naming this concept, never a generic Introduction",'
    + '"definitions":[{"term":"key term exactly as it appears in the material","definition":"complete definition a beginner could act on"}],'
    + '"paragraphs":["Explain the concept from nothing: what it is and why it exists.","How it works, step by step, naming the mechanism.","How it connects to the rest of the topic."],'
    + '"examples":["A worked example with real numbers or a concrete scenario, followed through to its result.","A second example in a different context so the idea generalises."],'
    + '"misconception":"The specific mistake students actually make here, and why it is wrong.",'
    + '"keyTakeaway":"The one sentence worth remembering from this section.",'
    + '"thinkAboutIt":"A question connecting this section to the bigger picture."}],'
    + '"realWorldApplication":"A concrete named scenario showing where this topic is used in practice, never a vague claim about many fields.",'
    + '"summary":"A thorough recap of every major point, why each matters, and how they connect.",'
    + '"quiz":[{"question":"Question testing application, not recall","answer":"Complete answer a student can learn from"},{"question":"Second question applying the material to a scenario","answer":"Complete answer"},{"question":"Third question requiring analysis or comparison","answer":"Complete answer"}]}',
  practicetest: '"practicetest":{"sections":[{"type":"shortAnswer","questions":[{"question":"q","sampleAnswer":"answer"}]},{"type":"multipleChoice","questions":[{"question":"q","options":["A) opt","B) opt","C) opt","D) opt"],"correct":0,"explanation":"why","sampleAnswer":"the correct option restated in full, followed by why it is right and why the others are wrong"}]},{"type":"essayPrompt","questions":[{"question":"prompt","sampleAnswer":"outline"}]}]}',
  keyconcepts: '"keyconcepts":{"concepts":[{"term":"term","definition":"2-3 sentence definition","importance":"why it matters and how it connects to the other concepts","priority":"core|supporting|contextual"}]}',
  studyplan: '"studyplan":{"totalDays":7,"steps":[{"day":1,"title":"Title","tasks":["task 1","task 2","task 3","task 4","task 5"],"duration":"45 min","focus":"focus area"}]}',
  // Steps before the answer: written answer-first, the model committed to a
  // number and then worked out a different one (192 vs 12 CO2).
  solve: '"solve":{"stepByStep":[{"step":1,"title":"step","content":"explanation"}],"quickAnswer":"the final answer the steps above arrive at","keyInsight":"insight","examples":["ex 1","ex 2","ex 3"],"commonMistakes":["mistake 1","mistake 2"]}'
};

// A budget of context has to come from somewhere; taking it from the front of
// the file means everything after the first 20k characters is invisible to
// every mode that gets one call. Measured on a 114k-character chapter that was
// 18% coverage. Sampling evenly across the document costs exactly the same
// tokens and sees the whole thing.
// "AT LEAST 20 concepts" is the right instruction for a typed topic and the
// wrong one for a two-page handout, where it can only be met by inventing.
function qtyFromSource(q) {
  return String(q)
    .replace(/AT LEAST (\d+)/g, 'as many as the material has (up to about $1 if it is long)')
    .replace(/\b(\d+)\+ /g, 'any ')
    .replace(/Produce all 7 days/, 'Produce a plan over as many days as the material needs (up to 7)');
}

function excerptAcross(text, budget) {
  if (text.length <= budget) return text;
  const pieces = 24;
  const size = Math.floor(budget / pieces);
  const step = Math.floor(text.length / pieces);
  const out = [];
  for (let i = 0; i < pieces; i++) {
    const start = i * step;
    out.push(text.slice(start, start + size));
  }
  // Labelled so the model knows it is reading excerpts rather than a gap-free
  // document, and does not invent transitions between them.
  return out.map((p, i) => '[excerpt ' + (i + 1) + ' of ' + pieces + ']\n' + p).join('\n\n…\n\n');
}

// Independent batches asking different angles of the same chapter will
// sometimes land on the same question. Compared on the question text with
// punctuation, case and spacing removed, so "What is ATP?" and "What is ATP"
// count as one. Keeps the first, which preserves the easy→hard batch order.
function quizKey(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim();
}

// Two dozen batches asking different angles of the same chapter will land on
// the same question sooner or later. Compared on the question text with case,
// punctuation and spacing removed, keeping the first so the easy-to-hard batch
// ordering survives.
// Reworded repeats ("What mnemonic is used for the stages?" / "What is the
// mnemonic for the stages provided by Dr. X?") are also caught: same correct
// answer, and most of the shorter question's words are in the other.
const Q_STOP = new Set('what which when where does that this with from into they their there these those used about have will would could should between following true correct best'.split(' '));
function qWords(text) {
  return new Set(quizKey(text).split(' ').filter(w => w.length > 3 && !Q_STOP.has(w)));
}
function answerKey(q) {
  if (!q || !Array.isArray(q.options) || !Number.isInteger(q.correct)) return '';
  return quizKey(String(q.options[q.correct] || '').replace(/^\s*[A-Ha-h]\s*[).:\]]\s+/, ''));
}
function sameQuestion(a, b) {
  if (!a.answer || a.answer !== b.answer) return false;
  const small = a.words.size <= b.words.size ? a.words : b.words, big = small === a.words ? b.words : a.words;
  if (small.size < 2) return false;
  let hit = 0; small.forEach(w => { if (big.has(w)) hit++; });
  return hit / small.size >= 0.6;
}
function dedupeQuestions(list, exclude) {
  const seen = new Set((exclude || []).map(quizKey).filter(Boolean));
  const kept = [];
  const out = [];
  for (const q of list || []) {
    const key = quizKey(q && q.question);
    if (!key || seen.has(key)) continue;
    const me = { answer: answerKey(q), words: qWords(q.question) };
    if (kept.some(k => sameQuestion(me, k))) continue;
    seen.add(key);
    kept.push(me);
    out.push(q);
  }
  return out;
}

function buildFileCtx(filesArr, urlsArr) {
  let ctx = '';
  if (filesArr.length) {
    ctx += '\n\nUploaded materials:\n';
    for (const f of filesArr) {
      if (typeof f.textContent === 'string' && f.textContent) ctx += '\n[File: ' + f.name + ']\n' + excerptAcross(f.textContent, 120000) + '\n';
      else if (!f.imageData) ctx += '\n[File: ' + f.name + ' — no text]\n';
    }
  }
  if (urlsArr && urlsArr.length) { ctx += '\n\nURLs:\n'; for (const u of urlsArr) ctx += '- ' + u + '\n'; }
  return ctx;
}

// Splits prose into sentences without breaking "e.g." or decimals.
function sentencesOf(text) {
  return String(text || '').split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/).map(s => s.trim()).filter(Boolean);
}
function fillBlanks(item) {
  const blanks = Array.isArray(item && item.blanks) ? item.blanks.slice() : [];
  return String((item && item.text) || '').replace(/_{2,}/g, () => (blanks.length ? String(blanks.shift()) : '___'));
}

/**
 * Checks tutor / practicetest / summary / fitb results against the uploaded
 * file in place. Returns {mode: {checked, removed, movedBeyond, unchecked}}.
 */
async function checkLooseModes(results, modes, opts) {
  const claims = [];          // { text, mode, key, policy: 'drop'|'beyond' }
  const add = (mode, key, text, policy) => {
    const t = String(text || '').trim();
    if (t.length >= 15) claims.push({ text: t, mode, key, policy: policy || 'drop' });
  };

  const tutor = modes.includes('tutor') ? results.tutor : null;
  if (tutor) {
    (tutor.sections || []).forEach((sec, si) => {
      (sec.paragraphs || []).forEach((p, pi) => sentencesOf(p).forEach((s, k) => add('tutor', 't|' + si + '|p|' + pi + '|' + k, s, 'beyond')));
      (sec.definitions || []).forEach((d, di) => add('tutor', 't|' + si + '|d|' + di, (d.term || '') + ' — ' + (d.definition || '')));
      (sec.examples || []).forEach((e, ei) => add('tutor', 't|' + si + '|e|' + ei, e));
      // Labelled, or the checker reads the wrong belief itself as a false claim
      // and deletes the one misconception the lecture spells out.
      if (sec.misconception) add('tutor', 't|' + si + '|m', 'MISCONCEPTION (a belief students wrongly hold): ' + sec.misconception);
      add('tutor', 't|' + si + '|k', sec.keyTakeaway);
      (sec.beyondSource || []).forEach((b, bi) => add('tutor', 't|' + si + '|b|' + bi, b, 'beyond'));
    });
    add('tutor', 't|rw', tutor.realWorldApplication);
    sentencesOf(tutor.summary).forEach((s, k) => add('tutor', 't|sum|' + k, s));
    (tutor.quiz || []).forEach((q, qi) => add('tutor', 't|q|' + qi, 'Q: ' + (q.question || '') + ' | A: ' + (q.answer || '')));
  }

  const pt = modes.includes('practicetest') ? results.practicetest : null;
  if (pt) {
    (pt.sections || []).forEach((sec, si) => (sec.questions || []).forEach((q, qi) => {
      if (Array.isArray(q.options) && Number.isInteger(q.correct)) {
        add('practicetest', 'p|' + si + '|' + qi + '|mc', 'Q: ' + (q.question || '') + ' | Correct answer: ' + (q.options[q.correct] || '') + ' | Explanation: ' + (q.explanation || ''));
      } else {
        // The question itself is judged through its answer: one about something
        // the file lacks loses every answer sentence and goes with them. Checked
        // on its own, gpt-4o-mini marked plainly answerable questions as missing.
        if (!String(q.sampleAnswer || '').trim()) add('practicetest', 'p|' + si + '|' + qi + '|q', q.question);
        sentencesOf(q.sampleAnswer).forEach((s, k) => add('practicetest', 'p|' + si + '|' + qi + '|a|' + k, s));
      }
    }));
  }

  const sum = modes.includes('summary') ? results.summary : null;
  if (sum) {
    sentencesOf(sum.overview).forEach((s, k) => add('summary', 's|o|' + k, s));
    (sum.keyPoints || []).forEach((kp, i) => add('summary', 's|k|' + i, kp));
    add('summary', 's|m', sum.mustRemember);
  }

  const fitb = modes.includes('fitb') ? results.fitb : null;
  if (fitb) (fitb.sentences || []).forEach((it, i) => add('fitb', 'f|' + i, fillBlanks(it)));

  const report = {};
  modes.forEach(m => { report[m] = { checked: 0, removed: 0, movedBeyond: 0, unchecked: 0 }; });
  if (!claims.length) return report;

  const v = await (opts.check || checkAgainstSource)({ apiKey: opts.apiKey, files: opts.files, claims, hardStop: opts.hardStop, langInstr: opts.langInstr,
    meter: opts.meter, tagFor: i => (claims[i] && claims[i].mode) || 'check' });
  const drop = new Set(), beyond = new Map();
  claims.forEach((c, i) => {
    const r = report[c.mode];
    if (v[i] === '?') { r.unchecked++; return; }
    r.checked++;
    if (v[i] === 'C' || (v[i] === 'N' && c.policy === 'drop')) { drop.add(c.key); r.removed++; }
    else if (v[i] === 'N' && c.policy === 'beyond') { beyond.set(c.key, c.text); }
  });
  const gone = k => drop.has(k);

  if (tutor) {
    tutor.sections = (tutor.sections || []).map((sec, si) => {
      const moved = [];
      sec.paragraphs = (sec.paragraphs || []).map((p, pi) => sentencesOf(p).filter((s, k) => {
        const key = 't|' + si + '|p|' + pi + '|' + k;
        if (gone(key)) return false;
        if (beyond.has(key)) { moved.push(s); return false; }
        return true;
      }).join(' ')).filter(p => p.trim());
      sec.definitions = (sec.definitions || []).filter((d, di) => !gone('t|' + si + '|d|' + di));
      sec.examples = (sec.examples || []).filter((e, ei) => !gone('t|' + si + '|e|' + ei));
      if (gone('t|' + si + '|m')) sec.misconception = '';
      if (gone('t|' + si + '|k')) sec.keyTakeaway = '';
      // Outside clarifications the model labelled itself stay (unless they
      // contradict the file); sentences it slipped into the lesson join them.
      const own = (sec.beyondSource || []).filter((b, bi) => !gone('t|' + si + '|b|' + bi));
      const all = own.concat(moved);
      sec.beyondSource = all.slice(0, 4);
      report.tutor.movedBeyond += Math.min(moved.length, Math.max(0, 4 - own.length));
      report.tutor.removed += Math.max(0, all.length - 4);
      return sec;
    }).filter(sec => (sec.paragraphs || []).length || (sec.definitions || []).length || (sec.examples || []).length || String(sec.content || '').trim());
    tutor.sections.forEach((sec, i) => { sec.number = i + 1; });
    if (gone('t|rw')) tutor.realWorldApplication = '';
    tutor.summary = sentencesOf(tutor.summary).filter((s, k) => !gone('t|sum|' + k)).join(' ');
    tutor.quiz = (tutor.quiz || []).filter((q, qi) => !gone('t|q|' + qi));
  }

  if (pt) {
    pt.sections = (pt.sections || []).map((sec, si) => {
      sec.questions = (sec.questions || []).map((q, qi) => {
        const base = 'p|' + si + '|' + qi + '|';
        if (Array.isArray(q.options) && Number.isInteger(q.correct)) return gone(base + 'mc') ? null : q;
        if (gone(base + 'q')) return null;
        const kept = sentencesOf(q.sampleAnswer).filter((s, k) => !gone(base + 'a|' + k));
        // An answer left with nothing from the file cannot model a good answer.
        if (q.sampleAnswer && !kept.length) return null;
        q.sampleAnswer = kept.join(' ');
        return q;
      }).filter(Boolean);
      return sec;
    }).filter(sec => sec.questions.length);
  }

  if (sum) {
    sum.overview = sentencesOf(sum.overview).filter((s, k) => !gone('s|o|' + k)).join(' ');
    sum.keyPoints = (sum.keyPoints || []).filter((kp, i) => !gone('s|k|' + i));
    if (gone('s|m')) sum.mustRemember = '';
  }

  if (fitb) fitb.sentences = (fitb.sentences || []).filter((it, i) => !gone('f|' + i));

  return report;
}

const handler = async (event) => {
  // This handler does not go through guard(), so it connects Blobs itself.
  connectBlobs(event);
  // Netlify stops a background function at 15 minutes. Late steps (the source
  // check on tutor and practice test) are skipped rather than started too late.
  const startedAt = Date.now();
  const meter = makeMeter();
  RUN_METER = meter;

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return; }

  const { requestId, topic, modes, files, urls, difficulty, language, sourceMeta } = body;
  // A job id is only ever a plain random token; anything else is not ours.
  if (!requestId || !/^[A-Za-z0-9_-]{8,100}$/.test(String(requestId))) return;

  // Netlify answers a background invocation with 202 before this runs, so a
  // rejection can't be returned to the caller — it has to be written where the
  // status poller will find it. Bailing out here is what stops the model calls.
  // Proves in the Netlify function log that the job was actually invoked.
  console.log(JSON.stringify({ event: 'study_bg_start', requestId, modes: modes || [] }));

  // getStore throws outright when Blobs isn't configured for the site. This used
  // to be an unguarded call, so the handler died here without writing anything —
  // the page then polled a permanently 'pending' status for 14 minutes with no
  // error to show. Nothing can be reported through the store when the store
  // itself is the failure, so log it loudly; the client watchdog handles the UI.
  let store;
  try {
    store = studyStore();
  } catch (e) {
    console.error(JSON.stringify({
      event: 'blob_store_unavailable', requestId, error: e.message,
      hint: 'The request carried no Blobs credentials (event.blobs). Check that connectBlobs(event) runs first.'
    }));
    return;
  }

  async function reject(message) {
    try { await store.setJSON(requestId, { status: 'error', error: message }, { ttl: 7200 }); }
    catch (e) { console.error(JSON.stringify({ event: 'blob_write_failed', requestId, error: e.message })); }
  }

  // Claim the job immediately. If this write fails the store is unusable, and
  // it's better to bail now than to spend money on a job nobody can collect.
  try {
    await store.setJSON(requestId, { status: 'processing', progress: 'Starting…' }, { ttl: 7200 });
  } catch (e) {
    console.error(JSON.stringify({ event: 'blob_write_failed', requestId, error: e.message }));
    return;
  }

  if (!originAllowed(event).ok) {
    await reject('Requests are not allowed from this origin.');
    return;
  }
  // Matches the synchronous endpoint's budget: 5 generations per IP per hour.
  const rl = rateLimit(event, 'study', 5, 60 * 60 * 1000);
  if (rl.limited) {
    const mins = Math.max(1, Math.ceil(rl.retryAfter / 60));
    await reject('You have hit the usage limit. Try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.');
    return;
  }
  const filesIn = Array.isArray(files) ? files : [];
  if (filesIn.length > 10) {
    await reject('Too many files at once. Upload up to 10.');
    return;
  }

  // The money gate, before a single token is spent. requirePlan speaks in HTTP
  // responses because every other endpoint can return one; here the verdict has
  // to be unpacked and written to the store instead, carrying its `code` so the
  // page can tell "sign in" apart from "you are out of free generations" and
  // show the right thing.
  const gate = await requirePlan(event, { 'Content-Type': 'application/json' }, {
    modes: Array.isArray(modes) ? modes : [],
    idemKey: requestId,
    fileHash: fileFingerprint(body),
  });
  if (gate.response) {
    let info = {};
    try { info = JSON.parse(gate.response.body || '{}'); } catch (e) {}
    try {
      await store.setJSON(requestId, {
        status: 'error',
        error: info.error || 'Not allowed.',
        code: info.code || 'forbidden',
      }, { ttl: 7200 });
    } catch (e) {
      console.error(JSON.stringify({ event: 'blob_write_failed', requestId, error: e.message }));
    }
    console.log(JSON.stringify({ event: 'study_bg_denied', requestId, code: info.code || 'forbidden' }));
    return;
  }

  const langInstr = (language && language !== 'English')
    ? '\nLANGUAGE: You MUST write ALL output — every word of every field — in ' + language + '. Do not use English.'
    : '';
  // With an upload, every mode is held to it. Without this the model filled
  // gaps from general knowledge — on a real chapter, 37% of the notes' claims
  // were not in the slides at all. Typed topics with no upload are unchanged.
  const hasUpload = (files || []).some(f => f && ((f.textContent && String(f.textContent).trim()) || f.imageData));
  const GROUNDING = hasUpload
    ? '\nSOURCE RULES (override everything above): the student uploaded course material and will be tested on it. Use ONLY that material. ' +
      'Keep its definitions, numbers, units, dates and equations exactly. Do not add outside examples, case studies, mechanisms or applications; ' +
      'if the material gives no example for something, give none. Never pad to reach a number: if the material runs out, stop.'
    : '';
  // Minimums exist because the model under-delivers without them, and on a
  // full chapter they are right. On a short upload they can only be met by
  // inventing, so below ~12k characters (a few pages) they become guides.
  const shortUpload = hasUpload && (files || []).reduce((n, f) => n + String((f && f.textContent) || '').length, 0) < 12000;
  const sysWithLang = s => (hasUpload ? s.replace(CORE_EXPLAIN_LINE, UPLOAD_EXPLAIN_LINE) : s) + GROUNDING + langInstr;
  // Mode-specific limits for an upload. The output schemas ask for worked
  // examples, misconceptions, real-world applications and essay outlines; on
  // an upload each of those is held to the material, and anything genuinely
  // useful from outside it goes in beyondSource, which the page labels.
  const UPLOAD_MODE_RULES = hasUpload ? {
    tutor: '\n\nBECAUSE THIS LESSON IS BUILT FROM THE STUDENT\'S UPLOAD:' +
      '\n- paragraphs: explain only what the material says, in your own clear words. No outside mechanisms, analogies, history or facts.' +
      '\n- examples: only examples the material gives, followed through. Use an empty list when it gives none.' +
      '\n- misconception: only a confusion between things the material itself distinguishes. Use an empty string otherwise.' +
      '\n- realWorldApplication: only one the material names. Use an empty string otherwise.' +
      '\n- beyondSource: optional list (at most 2 per section) of short clarifications from outside the material that a beginner genuinely needs. Never put them anywhere else.',
    practicetest: '\n\nBECAUSE THIS TEST IS BUILT FROM THE STUDENT\'S UPLOAD: every question must be answerable from the material alone, and every sampleAnswer (including essay outlines) may only use points the material makes. Do not ask students to discuss lessons, impacts, applications or connections the material does not cover.',
  } : {};
  const uploadRule = mode => UPLOAD_MODE_RULES[mode] || '';
  const tutorMap = hasUpload
    ? MODE_MAP.tutor.replace('"thinkAboutIt":"A question connecting this section to the bigger picture."}',
        '"thinkAboutIt":"A question connecting this section to the bigger picture.","beyondSource":["optional short clarification from outside the material"]}')
    : MODE_MAP.tutor;

  const openaiKey = process.env.OPENAI_API_KEY;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;

  const modesArr = modes || [];
  const filesArr = files || [];
  const urlsArr = urls || [];
  const difficultyLevel = (difficulty || 'medium').toLowerCase();
  const topicStr = topic || 'the uploaded content';
  const fileCtx = buildFileCtx(filesArr, urlsArr);
  const imageBlocks = filesArr.filter(f => f.imageData && f.mimeType).map(f => ({ type: 'image_url', image_url: { url: 'data:' + f.mimeType + ';base64,' + f.imageData } }));

  const fullText = filesArr.filter(f => f.textContent).map(f => f.textContent || '').join('\n\n');
  // 20 chunks is roughly 160k characters and up to ~280 cards — generous for a
  // real study set, and a hard ceiling on what one click can cost.
  const MAX_DOC_CHUNKS = 20;
  const allDocChunks = splitIntoChunks(fullText, 8000);
  const docChunks = capChunks(allDocChunks, MAX_DOC_CHUNKS);

  const combinedResults = {};
  let resolvedTopic = topic || 'Study Set';
  let flashcardMeta = null;

  // Modes that are checked against the upload at the end are held back from
  // partial results. The page renders a mode the moment it appears in a
  // partial and ignores the final version of anything already on screen, so
  // publishing early meant the unchecked lesson was the one students read.
  const HELD_FOR_CHECK = new Set(
    hasUpload && openaiKey && filesArr.some(f => f && f.textContent && String(f.textContent).trim())
      ? ['tutor', 'practicetest', 'summary', 'fitb'] : []);
  // Its multiple-choice answers, and every fill-in-the-blank, are checked at
  // the end, typed topic or not.
  if (openaiKey) { HELD_FOR_CHECK.add('practicetest'); HELD_FOR_CHECK.add('fitb'); }
  function publishable() {
    const out = {};
    Object.keys(combinedResults).forEach(k => { if (!HELD_FOR_CHECK.has(k)) out[k] = combinedResults[k]; });
    return out;
  }
  async function saveProgress(progress, meta) {
    try { await store.setJSON(requestId, { status: 'processing', progress, partial: { topic: resolvedTopic, results: publishable() }, ...(meta || {}) }, { ttl: 7200 }); }
    catch (e) { /* ignore */ }
  }

  function makeOAIContent(prompt) {
    return JSON.stringify([...imageBlocks, ...(fileCtx.trim() ? [{ type: 'text', text: fileCtx }] : []), { type: 'text', text: prompt }]);
  }

  // Provider choice, in priority order:
  //   1. OpenAI, with the per-mode gpt-4o/mini split — the default whenever an
  //      OpenAI key exists.
  //   2. Claude, only for modes explicitly named in CLAUDE_MODES.
  //   3. Claude for everything, only when there is NO OpenAI key at all.
  // Previously the mere presence of ANTHROPIC_API_KEY silently routed every
  // mode to Claude and bypassed modelFor() entirely, so setting the key "just
  // in case" quietly downgraded quiz, tutor, practicetest and solve.
  const claudeModes = new Set(
    (process.env.CLAUDE_MODES || '').split(',').map(s => s.trim()).filter(Boolean)
  );
  function useClaudeFor(mode) {
    if (!anthropicKey) return false;
    if (!openaiKey) return true;
    return claudeModes.has(mode);
  }

  async function callAI(sys, prompt, maxTok, mode) {
    if (useClaudeFor(mode)) return callClaude(anthropicKey, sys, (fileCtx ? fileCtx + '\n\n' : '') + prompt, maxTok, mode);
    if (openaiKey) return callOpenAI(openaiKey, sys, JSON.parse(makeOAIContent(prompt)), maxTok, modelFor(mode), mode);
    if (anthropicKey) return callClaude(anthropicKey, sys, (fileCtx ? fileCtx + '\n\n' : '') + prompt, maxTok, mode);
    throw new Error('No AI key');
  }

  try {
    await store.setJSON(requestId, { status: 'processing', progress: 'Starting…' }, { ttl: 7200 });

    if (!openaiKey && !anthropicKey) {
      await store.setJSON(requestId, { status: 'error', error: 'No API key set (need OPENAI_API_KEY or ANTHROPIC_API_KEY)' }, { ttl: 7200 });
      return;
    }

    const DIFF_GUIDE = {
      easy: 'EASY — test core definitions and key facts; clear wording; distractors that are clearly wrong to a student who studied.',
      medium: 'MEDIUM — mix recall with applying ideas to examples; distractors are common misunderstandings.',
      hard: 'HARD — mostly application, analysis and multi-step reasoning; distractors are plausible and close to the right answer.',
      adaptive: 'MIXED — about a third easy, a third medium and a third hard, ordered from easiest to hardest.',
    };
    const diffInstr = '\n\nDIFFICULTY: ' + (DIFF_GUIDE[difficultyLevel] || difficultyLevel.toUpperCase()) + ' Tag each item with its own difficulty.';

    // ── NOTES, FLASHCARDS, QUIZ from an upload — the grounded pipeline ────
    // Maps the whole document, generates from that map, checks every item
    // against the pages it cites, fills gaps and reports coverage. The
    // chunk-and-quota code below stays as the fallback: for a typed topic
    // with no upload, or if this path fails outright.
    const GROUNDED_MODES = ['notes', 'flashcards', 'quiz'];
    const groundedWanted = modesArr.filter(m => GROUNDED_MODES.indexOf(m) !== -1);
    const groundedDone = new Set();
    let coverageReport = null;
    const mcqReport = {};   // what the blind answer check removed, per mode
    // Text of a few lines or more, or any uploaded image (photos of notes and
    // screenshots are transcribed page by page inside the pipeline).
    // The grounded modes (notes, flashcards, quiz) and the other modes (tutor,
    // fill-in-the-blanks, written tests, summary) need nothing from each
    // other, so they run side by side instead of one after the other: a big
    // chapter with every mode used to take 12 minutes. Both back off on 429s.
    const groundedTask = (async () => {
    if (openaiKey && groundedWanted.length && (fullText.trim().length >= 300 || imageBlocks.length)) {
      try {
        const groundedStartedAt = Date.now();
        const g = await runGrounded({
          files: filesArr.filter(f => f.textContent),
          images: imageBlocks,
          modes: groundedWanted,
          apiKey: openaiKey,
          difficulty: difficultyLevel,
          langInstr,
          meta: sourceMeta || null,
          meter,
          mapCache: mapCacheStore(),
          // Leave room for any other selected modes, which run afterwards
          // inside the same 15-minute function.
          deadline: Date.now() + 11.5 * 60 * 1000,
          progress: async (text) => saveProgress(text),
        });
        // Every quiz answer is answered again, blind, before the quiz is
        // stored: the page keeps the first version it shows, so a wrong key
        // can't be fixed after it has been published.
        // Notes and flashcards don't wait for the quiz check.
        for (const m of groundedWanted) {
          if (m !== 'quiz' && g.results[m]) { combinedResults[m] = g.results[m]; groundedDone.add(m); }
        }
        if (g.results.quiz && Array.isArray(g.results.quiz.questions) && g.results.quiz.questions.length) {
          await saveProgress('Double-checking every quiz answer…');
          const mcq = await keepVerifiedMcq(g.results.quiz.questions, {
            apiKey: openaiKey, files: filesArr.filter(f => f.textContent), langInstr, meter,
            hardStop: startedAt + 13 * 60 * 1000, tag: 'quiz-check' });
          g.results.quiz.questions = mcq.kept;
          mcqReport.quiz = mcq.report;
          console.log(JSON.stringify({ event: 'quiz_answers_checked', requestId, report: mcq.report }));
        }
        for (const m of groundedWanted) {
          if (g.results[m]) { combinedResults[m] = g.results[m]; groundedDone.add(m); }
        }
        // Balanced before the first publish: the page keeps whatever version
        // of a question it shows first.
        if (combinedResults.quiz) balanceAnswers(combinedResults.quiz.questions);
        coverageReport = g.coverage;
        if (coverageReport && coverageReport.timing) coverageReport.timing['Before the pipeline (reading the upload)'] = Math.round((groundedStartedAt - startedAt) / 100) / 10;
        console.log(JSON.stringify({ event: 'grounded_done', requestId, coverage: {
          concepts: g.coverage.concepts, modes: g.coverage.modes && Object.fromEntries(Object.entries(g.coverage.modes).map(([k, v]) => [k, v.pct])),
          cost: g.coverage.cost, calls: g.coverage.calls, warnings: g.coverage.warnings.length, timing: g.coverage.timing } }));
        await saveProgress('Checked and complete — ' + groundedWanted.join(', '));
      } catch (e) {
        console.error(JSON.stringify({ event: 'grounded_failed', requestId, error: e.message }));
      }
    }

    })();
    const otherTask = (async () => {
    // ── OTHER MODES — independent of each other, so run them concurrently ──
    // Tutor, the chunked lists and the single-call modes used to run one
    // after another; they share nothing, so they now start together. Same
    // prompts, same models, same per-step limits.
    // ── TUTOR — chunked, so a long upload becomes a full lesson ───────────
    const tutorJob = (async () => {
    if (modesArr.indexOf('tutor') !== -1) {
      // About ten slides a part: with ~25 the model taught the first half and
      // stopped (seen with both gpt-4o and mini on a real lecture).
      const tChunks = fullText.trim().length > 4500
        ? capChunks(splitIntoChunks(fullText, 3500), 40) : null;
      const lessonQty = '\n\nFor THIS material produce one section per main idea it contains, in the order the material gives them. Teach EVERY page of this part: each [Page N] or [Slide N] must be covered by a section, and each section lists the pages it covers in a "pages" field, e.g. "pages":["Page 27","Page 28"]. Every section needs: its defined key terms, explanatory paragraphs, worked examples taken from the material (none if it has none), the misconception students hit, a key takeaway and a reflective question. Teach someone who has never seen this before — never skip a step, and never add content the material does not contain.';

      if (tChunks) {
        const allSections = [];
        let tDone = 0;
        const byChunk = new Array(tChunks.length);
        const pageMarks = t => (String(t).match(/\[(?:Page|Slide) \d+\]/g) || []).map(m => m.slice(1, -1));
        // The text of the named pages only, for a second pass over what the
        // first one skipped.
        const pagesText = (t, names) => {
          const parts = String(t).split(/(?=\[(?:Page|Slide) \d+\])/);
          return parts.filter(p => names.some(n => p.startsWith('[' + n + ']'))).join('\n');
        };
        const writePart = async (ci, text, label) => {
          const prompt = 'Topic: ' + topicStr + '\n\n[' + label + ' of the material]\n' + text +
            lessonQty + uploadRule('tutor') + '\n\nCover ONLY what is in this part. Return JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + tutorMap + '\n  }\n}';
          const r = useClaudeFor('tutor')
            ? await callClaude(anthropicKey, sysWithLang(SYS_TUTOR), prompt, 8000, 'tutor')
            : await callOpenAI(openaiKey, sysWithLang(SYS_TUTOR), [...imageBlocks, { type: 'text', text: prompt }], 8000, modelFor('tutor'), 'tutor');
          if (r && r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
          return (r && r.results && r.results.tutor && r.results.tutor.sections) || [];
        };
        await runPool(tChunks.length, 6, async function (ci) {
          try {
            const sec = await writePart(ci, tChunks[ci], 'Part ' + (ci + 1) + ' of ' + tChunks.length);
            // Pages the part holds that no section claims: one more pass for
            // just those, so the lesson does not quietly skip slides.
            const marks = pageMarks(tChunks[ci]);
            const claimed = new Set(sec.flatMap(x => Array.isArray(x.pages) ? x.pages.map(String) : []));
            const missed = marks.filter(m => !claimed.has(m) && !Array.from(claimed).some(c => c.replace(/\s+/g, ' ').toLowerCase() === m.toLowerCase()));
            const missedText = missed.length ? pagesText(tChunks[ci], missed) : '';
            if (missed.length && missedText.replace(/\[(?:Page|Slide) \d+\]/g, '').trim().length > 120) {
              try { sec.push(...await writePart(ci, missedText, 'More of part ' + (ci + 1))); } catch (e) { /* keep what we have */ }
            }
            byChunk[ci] = sec;
          } catch (e) { /* a lost part must not sink the lesson */ }
          tDone++;
          await saveProgress('Tutor lesson: ' + tDone + ' of ' + tChunks.length + ' parts…');
        });
        // In the material's order, whatever order the parts finished in;
        // within a part, by the first page each section covers.
        const firstPage = x => { const m = String((Array.isArray(x.pages) && x.pages[0]) || '').match(/\d+/); return m ? +m[0] : Infinity; };
        byChunk.forEach(sec => { if (Array.isArray(sec)) allSections.push(...sec.map((x, i) => ({ x, i })).sort((a, b) => (firstPage(a.x) - firstPage(b.x)) || (a.i - b.i)).map(o => o.x)); });

        if (allSections.length) {
          allSections.forEach((sec, i) => { sec.number = i + 1; });
          // One closing pass over the whole lesson, which needs to see every
          // section rather than any single chunk.
          let closing = {};
          try {
            const headings = allSections.map(x => x.heading).filter(Boolean).join('; ');
            const r2 = await callAI(sysWithLang(SYS_OTHER),
              'Topic: ' + topicStr + '\n\nA lesson was written covering these sections: ' + headings +
              '\n\nWrite ONLY the closing material for it.' +
              (hasUpload ? ' Use only the uploaded material: realWorldApplication must be one the material itself names, or an empty string; the summary and quiz may only use points the material makes.' : '') +
              ' Return JSON:\n{\n  "topic": "name",\n  "results": {\n    "tutor":{"title":"specific lesson title","realWorldApplication":"' + (hasUpload ? 'a use the material itself names, or empty string' : 'a concrete named scenario where this is used in practice') + '","summary":"thorough recap of every major point and how they connect","quiz":[{"question":"applies a concept","answer":"complete answer"},{"question":"analyses or compares","answer":"complete answer"},{"question":"predicts from a scenario","answer":"complete answer"}]}\n  }\n}',
              5000, 'tutor');
            closing = (r2 && r2.results && r2.results.tutor) || {};
          } catch (e) { /* sections alone are still a lesson */ }
          combinedResults.tutor = Object.assign({}, closing, { sections: allSections });
        }
        await saveProgress('Tutor lesson done — ' + allSections.length + ' sections');
      } else {
        await saveProgress('Writing tutor lesson…');
        const prompt = 'Topic: ' + topicStr + (MODE_QTY.tutor ? '\n\n' + (shortUpload ? 'OUTPUT GUIDE: ' + qtyFromSource(MODE_QTY.tutor) : 'REQUIRED OUTPUT: ' + MODE_QTY.tutor) : '') +
          uploadRule('tutor') + '\n\nReturn JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + tutorMap + '\n  }\n}';
        try {
          const r = await callAI(sysWithLang(SYS_TUTOR), prompt, 10000, 'tutor');
          if (r && r.results && r.results.tutor) combinedResults.tutor = r.results.tutor;
          if (r && r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
        } catch (e) { /* skip */ }
        await saveProgress('Tutor lesson done');
      }
    }
    })();

    // ── ENUMERATING MODES — chunked, because a list of every key term in a
    //    document cannot be built from a sample of it ──────────────────────
    const ENUMERATED = ['keyconcepts', 'fitb'];
    // Short docs are handled by the single-call modes below.
    const enumerated = fullText.trim().length > 8000 ? ENUMERATED.filter(m => modesArr.indexOf(m) !== -1) : [];
    const enumJobs = enumerated.map(mode => (async () => {
      const eChunks = capChunks(splitIntoChunks(fullText, 8000), 16);

      const key = mode === 'keyconcepts' ? 'concepts' : 'sentences';
      const perChunk = mode === 'keyconcepts'
        ? 'List EVERY key term that appears in THIS part — however many it has — with its definition as the material gives it, why it matters according to the material, and a priority of core, supporting or contextual.'
        : 'Write one fill-in-the-blank sentence for each key fact in THIS part — as many as it has, no padding — drawn ONLY from THIS part. Each needs 2-3 blanks.';
      const collected = [];
      let eDone = 0;
      await runPool(eChunks.length, 3, async function (ci) {
        const prompt = 'Topic: ' + topicStr + '\n\n[Part ' + (ci + 1) + ' of ' + eChunks.length + ']\n' + eChunks[ci] +
          '\n\n' + perChunk + (mode === 'fitb' ? diffInstr : '') +
          '\n\nReturn JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + MODE_MAP[mode] + '\n  }\n}';
        try {
          const r = useClaudeFor(mode)
            ? await callClaude(anthropicKey, sysWithLang(SYS_BATCH), prompt, 5000, mode)
            : await callOpenAI(openaiKey, sysWithLang(SYS_BATCH), [...imageBlocks, { type: 'text', text: prompt }], 5000, modelFor(mode), mode);
          const items = (r && r.results && r.results[mode] && r.results[mode][key]) || [];
          collected.push(...items);
          if (r && r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
        } catch (e) { /* one lost part must not sink the list */ }
        eDone++;
        await saveProgress(mode + ': ' + eDone + ' of ' + eChunks.length + ' parts…');
      });

      if (collected.length) {
        // Terms repeat across a document; keep the fullest version of each.
        const seen = new Map();
        for (const it of collected) {
          const id = String(it.term || it.text || '').toLowerCase().trim().replace(/\s+/g, ' ');
          if (!id) continue;
          const prev = seen.get(id);
          if (!prev || JSON.stringify(it).length > JSON.stringify(prev).length) seen.set(id, it);
        }
        combinedResults[mode] = {};
        combinedResults[mode][key] = Array.from(seen.values());
      }
      if (combinedResults[mode]) await saveProgress(mode + ' done — ' + combinedResults[mode][key].length + ' items');
      // Nothing came back from the parts: one call over the whole material.
      else await writeSingle(mode);
    })());

    const remaining = modesArr.filter(m =>
      m !== 'quiz' && m !== 'flashcards' && m !== 'notes' && m !== 'tutor' && enumerated.indexOf(m) === -1);
    async function writeSingle(mode) {
      const structure = MODE_MAP[mode] || ('"' + mode + '":{"content":"study content"}');
      const dInstr = ['practicetest', 'fitb'].indexOf(mode) !== -1 ? diffInstr : '';
      const qty = MODE_QTY[mode] ? '\n\n' + (shortUpload ? 'OUTPUT GUIDE (one per point the material has — no padding): ' + qtyFromSource(MODE_QTY[mode]) : 'REQUIRED OUTPUT: ' + MODE_QTY[mode]) : '';
      const prompt = 'Topic: ' + topicStr + '\n\nGenerate comprehensive ' + mode + ' content.' + qty + dInstr + uploadRule(mode) + '\n\nReturn JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + structure + '\n  }\n}';
      try {
        // 10k rather than 6k — these floors ask for materially more than the
        // old budget could hold, and a truncated array loses the whole mode.
        const r = await callAI(sysWithLang(SYS_OTHER), prompt, 10000, mode);
        // Take only the mode that was asked for. Assigning the whole results
        // object lets a stray key in one response overwrite another mode's
        // work — a chunked tutor lesson merged from fifteen calls could be
        // replaced by a single throwaway section returned alongside a summary.
        if (r && r.results && r.results[mode]) combinedResults[mode] = r.results[mode];
        if (r && r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
      } catch (e) { /* skip */ }
      // Each completed mode is published immediately so the page can render it
      // while the rest are still generating.
      await saveProgress(mode + ' done');
    }
    const restJob = runPool(remaining.length, 3, i => writeSingle(remaining[i]));
    await settleAll([tutorJob, restJob, ...enumJobs]);
    })();
    // These checks only need the modes above, so they start as soon as those
    // are written, while the notes, flashcards and quiz are still going.
    let looseResult = null;
    const checkTask = (async () => {
    await otherTask;

    // ── SOURCE CHECK for the modes the grounded pipeline does not write ────
    // Tutor lessons, practice tests, summaries and fill-in-the-blanks used to
    // reach the student unchecked. Measured on a real 59-slide chapter, about
    // 30% of the tutor lesson and practice test was not in the slides. Every
    // statement is now checked against the pages it draws on:
    //   contradicts the file      → removed, always
    //   not in the file (tutor)   → moved to the section's "Beyond your file"
    //   not in the file (others)  → removed
    const LOOSE = ['tutor', 'practicetest', 'summary', 'fitb'].filter(m => combinedResults[m]);
    const checkFiles = filesArr.filter(f => f && f.textContent && String(f.textContent).trim());
    if (hasUpload && openaiKey && LOOSE.length && checkFiles.length && Date.now() - startedAt < 12.5 * 60 * 1000) {
      try {
        await saveProgress('Checking ' + LOOSE.join(', ') + ' against your file…');
        const looseReport = await checkLooseModes(combinedResults, LOOSE, {
          apiKey: openaiKey, files: checkFiles, langInstr, meter,
          hardStop: startedAt + 14 * 60 * 1000,
        });
        looseResult = looseReport;
        console.log(JSON.stringify({ event: 'loose_check_done', requestId, report: looseReport }));
      } catch (e) {
        console.error(JSON.stringify({ event: 'loose_check_failed', requestId, error: e.message }));
      }
    }

    // Practice-test multiple choice gets the same blind answer check as the
    // quiz; fill-in-the-blank gets its own (a real set had haploid/diploid
    // swapped and "substitute price rises → demand falls"). Run side by side.
    const finalChecks = [];
    const checkOpts = { apiKey: openaiKey, files: filesArr.filter(f => f.textContent), langInstr, meter,
      hardStop: startedAt + 14 * 60 * 1000 };
    if (openaiKey && combinedResults.practicetest && Array.isArray(combinedResults.practicetest.sections)) {
      finalChecks.push(keepVerifiedPracticeMcq(combinedResults.practicetest, Object.assign({ tag: 'practicetest-check' }, checkOpts))
        .then(r => { mcqReport.practicetest = r; })
        .catch(e => console.error(JSON.stringify({ event: 'practicetest_check_failed', requestId, error: e.message }))));
    }
    if (openaiKey && combinedResults.fitb && Array.isArray(combinedResults.fitb.sentences) && combinedResults.fitb.sentences.length) {
      finalChecks.push(keepVerifiedFitb(combinedResults.fitb, Object.assign({ tag: 'fitb-check' }, checkOpts))
        .then(r => { mcqReport.fitb = r; })
        .catch(e => console.error(JSON.stringify({ event: 'fitb_check_failed', requestId, error: e.message }))));
    }
    if (finalChecks.length) {
      await saveProgress(combinedResults.fitb ? 'Double-checking every answer…' : 'Double-checking the practice test answers…');
      await Promise.all(finalChecks);
    }
    // Checked, so they can be shown now rather than when everything is done.
    // Balanced first: the page keeps the first version it shows (and a
    // balanced question is never moved again).
    if (combinedResults.practicetest && Array.isArray(combinedResults.practicetest.sections)) {
      const mc = [];
      combinedResults.practicetest.sections.forEach(sec => (sec && Array.isArray(sec.questions) ? sec.questions : []).forEach(q => { if (q && Array.isArray(q.options)) mc.push(q); }));
      balanceAnswers(mc);
    }
    ['tutor', 'practicetest', 'summary', 'fitb'].forEach(m => HELD_FOR_CHECK.delete(m));
    await saveProgress('Checked — ' + modesArr.filter(m => combinedResults[m]).join(', '));
    })();
    checkTask.catch(() => {});   // awaited below; this only stops an early failure counting as unhandled

    // If the grounded pipeline ever failed outright, wait for the checks above
    // to finish too before reporting it, so they can't save over the error.
    const grounded = (await Promise.allSettled([groundedTask]))[0];
    if (grounded.status === 'rejected') { await Promise.allSettled([checkTask]); throw grounded.reason; }

    // ── QUIZ — themed batches of 10, run concurrently ───────────────────
    // Quiz, flashcards and notes written without the grounded pipeline need
    // nothing from each other either, so they also run side by side.
    const typedQuiz = (async () => {
    if (modesArr.indexOf('quiz') !== -1 && !groundedDone.has('quiz')) {
      const quizLen = fullText.trim().length;

      // One batch per ~12k characters, so the number of questions follows the
      // amount of material instead of a fixed ceiling. The cap is 24 rather
      // than a smaller number for a specific reason: each batch samples at
      // most 25k characters of its own span, so with n batches the quiz reads
      // n x 25k of the document. Below len/25000 batches, part of the upload
      // is never read at all. 24 batches covers up to ~600k characters — a
      // 200-page textbook — end to end, which is the point of asking for
      // everything the file can give.
      const QUIZ_BATCHES = quizLen > 4000
        ? Math.max(5, Math.min(24, Math.round(quizLen / 12000)))
        : 5;

      // Split the document into one contiguous span per batch, so the batches
      // together cover every part of it.
      const quizSpans = (function () {
        if (quizLen <= 4000) return null;
        const n = QUIZ_BATCHES, out = [], step = Math.ceil(fullText.length / n);
        for (let i = 0; i < n; i++) {
          out.push(excerptAcross(fullText.slice(i * step, (i + 1) * step), 25000));
        }
        return out;
      })();

      // Angles, cycled when there are more batches than angles. Two batches
      // sharing an angle still read different spans, so they are not asking
      // the same thing twice.
      const QUIZ_ANGLES = [
        'testing DEFINITIONS AND KEY TERMS',
        'testing HOW THINGS WORK (processes, mechanisms, sequences)',
        'that are SCENARIO-BASED, set in real situations a student could meet',
        'testing CAUSE AND EFFECT relationships',
        'that are HARD and require analysing and combining several concepts',
        'testing COMPARISONS — how related concepts differ and when each applies',
      ];
      const batches = Array.from({ length: QUIZ_BATCHES }, (_, i) =>
        'Generate 10 multiple-choice questions ' + QUIZ_ANGLES[i % QUIZ_ANGLES.length] + '.' +
        // Without this the model routinely returns six and stops, which is how
        // a fifty-question quiz arrives as thirty.
        '\nWrite all 10. Do not stop early, do not summarise, and do not explain ' +
        'what you are about to do — return the 10 questions.' +
        // Options get reordered afterwards, so one that names other options
        // ("Both B and C") would point at the wrong ones.
        '\nEvery option must stand on its own: never "All of the above", "None of the above", "Both B and C" or anything else that refers to another option.' +
        // Each answer is re-answered blind afterwards; a question with two
        // defensible options is thrown away, so don't write one.
        '\nExactly one option is correct. Every wrong option must be clearly false — never partly true, true from another angle, or a matter of opinion. Ask about facts with one answer, not "the most significant" of several true things.'
      );
      // Indexed results so concurrency doesn't scramble easy→hard ordering.
      const slots = new Array(batches.length);
      let qDone = 0;
      await runPool(batches.length, 3, async function (i) {
        // Each themed batch reads a different span of the document. Five calls
        // either all read the same truncated head, or between them read the
        // whole thing — same cost, and the quiz stops ignoring later chapters.
        let span = '';
        if (quizSpans) {
          span = '\n\n[This set covers part ' + (i + 1) + ' of ' + quizSpans.length +
                 ' of the material — write questions ONLY from it]\n' + quizSpans[i];
        }
        const prompt = 'Topic: ' + topicStr + '\n\n' + batches[i] + span + diffInstr + '\n\nReturn JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + MODE_MAP.quiz + '\n  }\n}';
        try {
          // 6k not 4k: each question now carries options, a full explanation,
          // and the topic/subtopic/bloom tags, and a truncated batch is lost.
          const r = await callAI(sysWithLang(SYS_BATCH), prompt, 6000, 'quiz');
          const raw = (r && r.results && r.results.quiz && r.results.quiz.questions) || [];
          if (r && r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
          // Checked before this batch is published (the page keeps the first
          // version of a question it shows).
          const mcq = await keepVerifiedMcq(raw, {
            apiKey: openaiKey, files: filesArr.filter(f => f.textContent), langInstr, meter,
            hardStop: startedAt + 13 * 60 * 1000, tag: 'quiz-check' });
          slots[i] = mcq.kept;
          const t = mcqReport.quiz || (mcqReport.quiz = { checked: 0, wrong: 0, ambiguous: 0, unchecked: 0 });
          Object.keys(t).forEach(k => { t[k] += mcq.report[k] || 0; });
        } catch (e) { slots[i] = slots[i] || []; }
        qDone++;
        // Publish after every batch so the page can show questions early.
        const sofar = [];
        for (let k = 0; k < slots.length; k++) if (slots[k]) sofar.push(...slots[k]);
        const live = dedupeQuestions(sofar);
        balanceAnswers(live);
        if (live.length) combinedResults.quiz = { questions: live };
        await saveProgress('Quiz: ' + qDone + ' of ' + batches.length + ' sets done — ' + live.length + ' questions…');
      });
      const all = [];
      for (let k = 0; k < slots.length; k++) if (slots[k]) all.push(...slots[k]);
      const unique = dedupeQuestions(all);
      if (unique.length) combinedResults.quiz = { questions: unique };
      console.log(JSON.stringify({
        event: 'quiz_done', requestId, batches: batches.length,
        raw: all.length, unique: unique.length,
      }));
      await saveProgress('Quiz done — ' + unique.length + ' questions');
    }
    })();

    // ── FLASHCARDS — chunked over document, or themed batches without one ──
    const typedCards = (async () => {
    if (modesArr.indexOf('flashcards') !== -1 && !groundedDone.has('flashcards')) {
      const hasText = fullText.trim().length > 0;

      // With no uploaded document there is nothing to chunk: splitIntoChunks('')
      // returns a single empty chunk, so the old path asked for "6-12 cards
      // based ONLY on this chunk" once and returned a dozen cards for a typed
      // topic. Fall back to themed batches — the same technique the quiz path
      // uses to reach 50 questions.
      const FLASHCARD_THEMES = [
        'core definitions and the key terms a student must know cold',
        'processes and mechanisms — how each thing actually works, step by step',
        'cause-and-effect relationships between the concepts',
        'comparisons and distinctions between ideas students routinely confuse',
        'real-world applications and worked examples',
        'common misconceptions, exceptions and edge cases',
        'synthesis questions connecting two or more concepts together'
      ];
      const units = hasText
        ? docChunks.map(function (text) { return { chunk: text }; })
        : FLASHCARD_THEMES.map(function (theme) { return { theme: theme }; });

      const deadline = Date.now() + 13 * 60 * 1000;
      let successfulChunks = 0;
      let failedChunks = 0;
      let deadlineHit = false;
      const chunkResults = new Array(units.length);
      let nextIndex = 0;

      async function processChunk(ci) {
        console.log(JSON.stringify({ event: 'flashcard_chunk_attempt', chunk: ci + 1, total: units.length, mode: hasText ? 'document' : 'themed' }));
        const u = units[ci];
        const body = u.chunk !== undefined
          ? '\n\n[Chunk ' + (ci + 1) + ' of ' + units.length + ']\n' + u.chunk +
            '\n\nGenerate 8-14 flashcards based ONLY on this chunk. Mix key terms, processes, cause-effect, comparisons, and applications.'
          : '\n\nGenerate 8-14 flashcards on this topic covering ' + u.theme + '.' +
            '\n\nThis is set ' + (ci + 1) + ' of ' + units.length + ' — cover ONLY that angle so the sets do not overlap.';
        const prompt = 'Topic: ' + topicStr + body +
          '\n\nReturn JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + MODE_MAP.flashcards + '\n  }\n}';
        try {
          const r = useClaudeFor('flashcards')
            ? await callClaude(anthropicKey, sysWithLang(SYS_BATCH), prompt, 4000, 'flashcards')
            : await callOpenAI(openaiKey, sysWithLang(SYS_BATCH), hasText ? [{ type: 'text', text: prompt }] : [...imageBlocks, { type: 'text', text: prompt }], 4000, modelFor('flashcards'), 'flashcards');
          const items = (r && r.results && r.results.flashcards && r.results.flashcards.cards) || [];
          if (r && r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
          successfulChunks++;
          console.log(JSON.stringify({ event: 'flashcard_chunk_success', chunk: ci + 1, total: units.length, cards: items.length }));
          chunkResults[ci] = items;
        } catch (e) {
          failedChunks++;
          console.error(JSON.stringify({ event: 'flashcard_chunk_error', chunk: ci + 1, total: units.length, error: e.message }));
          chunkResults[ci] = [];
        }
        await saveProgress(
          'Flashcards: ' + successfulChunks + '/' + units.length + ' sets done (' + failedChunks + ' failed)…',
          { flashcardStats: { totalChunks: units.length, successfulChunks, failedChunks } }
        );
      }

      await runPool(units.length, 3, async function (ci) {
        if (Date.now() > deadline) { deadlineHit = true; return; }
        await processChunk(ci);
      });

      const allCards = [];
      for (let ci = 0; ci < chunkResults.length; ci++) allCards.push(...(chunkResults[ci] || []));
      const totalCardsBeforeDedupe = allCards.length;

      // Missing-concept review disabled during this reliability pass — it
      // doubles AI calls per document and risks exceeding the 15-min limit.
      const finalCards = dedupeFlashcards(allCards);

      flashcardMeta = { totalChunks: units.length, successfulChunks, failedChunks, totalCardsBeforeDedupe, partial: deadlineHit };

      if (finalCards.length) combinedResults.flashcards = { cards: finalCards };
      await saveProgress(
        'Flashcards done — ' + finalCards.length + ' cards' + (deadlineHit ? ' (partial — time limit reached)' : ''),
        { flashcardStats: flashcardMeta }
      );
    }
    })();

    // ── NOTES — chunked ──────────────────────────────────────────────────
    const typedNotes = (async () => {
    if (modesArr.indexOf('notes') !== -1 && !groundedDone.has('notes')) {
      const totalText = filesArr.filter(f => f.textContent).map(f => f.textContent || '').join('\n\n');
      const CHUNK = 8000;
      const notesQty = '\n\nGenerate 6-10 rich sections, each with: overview, 3 content paragraphs, 6+ bullets, key terms, examples, applications, cause-effect, key takeaway.';
      const chunks = totalText.length > CHUNK ? capChunks(splitIntoChunks(totalText, CHUNK), 20) : null;
      if (chunks) {
        const allSections = [];
        for (let ci = 0; ci < chunks.length; ci++) {
          await saveProgress('Notes: chunk ' + (ci + 1) + ' of ' + chunks.length + '…');
          const prompt = 'Topic: ' + topicStr + '\n\n[Chunk ' + (ci + 1) + ' of ' + chunks.length + ']\n' + chunks[ci] + notesQty + '\n\nReturn JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + MODE_MAP.notes + '\n  }\n}';
          try {
            const r = useClaudeFor('notes')
              ? await callClaude(anthropicKey, sysWithLang(SYS_NOTES), prompt, 8000, 'notes')
              : await callOpenAI(openaiKey, sysWithLang(SYS_NOTES), [...imageBlocks, { type: 'text', text: prompt }], 8000, modelFor('notes'), 'notes');
            if (r && r.results && r.results.notes && r.results.notes.sections) {
              allSections.push(...r.results.notes.sections);
              if (r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
            }
          } catch (e) { /* continue */ }
        }
        if (allSections.length) combinedResults.notes = { sections: allSections };
      } else {
        await saveProgress('Generating notes…');
        const prompt = 'Topic: ' + topicStr + notesQty + '\n\nReturn JSON:\n{\n  "topic": "name",\n  "results": {\n    ' + MODE_MAP.notes + '\n  }\n}';
        try {
          const r = await callAI(sysWithLang(SYS_NOTES), prompt, 8000, 'notes');
          if (r && r.results && r.results.notes) combinedResults.notes = r.results.notes;
          if (r && r.topic && r.topic !== 'the uploaded content') resolvedTopic = r.topic;
        } catch (e) { /* missing */ }
      }
      await saveProgress('Notes done');
    }
    })();
    await settleAll([typedQuiz, typedCards, typedNotes]);

    await checkTask;
    if (looseResult) {
      coverageReport = coverageReport || { version: 1, modes: {}, verification: {} };
      coverageReport.verification = Object.assign({}, coverageReport.verification, looseResult);
    }
    if (Object.keys(mcqReport).length) {
      console.log(JSON.stringify({ event: 'mcq_check_done', requestId, report: mcqReport }));
      if (coverageReport) coverageReport.answerCheck = mcqReport;
    }

    // Correct answers spread evenly over A-D. Without this, a real quiz put
    // 53% of its answers on B, so guessing B passed.
    if (combinedResults.quiz && Array.isArray(combinedResults.quiz.questions)) balanceAnswers(combinedResults.quiz.questions);
    if (combinedResults.practicetest && Array.isArray(combinedResults.practicetest.sections)) {
      const mc = [];
      combinedResults.practicetest.sections.forEach(sec => (sec && Array.isArray(sec.questions) ? sec.questions : []).forEach(q => { if (q && Array.isArray(q.options)) mc.push(q); }));
      balanceAnswers(mc);
    }

    // What this run cost, by what each call was for. In the function log, and
    // returned with the results so the page can print it to the console.
    // Nothing usable at all: say why, and give the generation back. "unread"
    // means the file never came through (no pages read), "service" means the
    // file was fine but the AI calls failed (outage, rate limit, no credit).
    let failure;
    const produced = modesArr.filter(m => hasContent(m, combinedResults[m]));
    if (gate.freeFile) await freeFileResult(gate.freeFile.owner, gate.freeFile.hash, produced, gate.freeFile.regen);
    if (!produced.length) {
      const pg = (coverageReport && coverageReport.pages) || {};
      const unread = (pg.total > 0 && !pg.processed) || (!fullText.trim() && !imageBlocks.length);
      let refunded = false;
      if (gate.user && gate.units) {
        try { refunded = await refund(gate.user.id, gate.ent && gate.ent.isPro, gate.units, gate.chargeKey || requestId); } catch (e) { /* reported below */ }
      }
      // AI refusals win: with no credit, the pages also come back unread, but the
      // file isn't the problem and telling the student it is would send them
      // off re-exporting a perfectly good PDF.
      const aiDown = AI_ERRORS.length > 0;
      failure = { kind: (unread && !aiDown) ? 'unread' : 'service', refunded, pagesTotal: pg.total || null };
      console.error(JSON.stringify({ event: 'study_produced_nothing', requestId, failure, aiErrors: AI_ERRORS.slice(0, 3) }));
    }

    const costs = meter.summary();
    costs.mapReused = !!(coverageReport && coverageReport.mapReused);
    costs.seconds = Math.round((Date.now() - startedAt) / 1000);
    console.log(JSON.stringify({ event: 'study_cost', requestId, modes: modesArr, costs }));
    await recordCost('study', costs.total, { uid: gate && gate.user && gate.user.id, pages: coverageReport && coverageReport.pages && coverageReport.pages.total, modes: modesArr, seconds: costs.seconds });
    RUN_METER = null;

    await store.setJSON(requestId, { status: 'done', data: { topic: resolvedTopic, results: combinedResults, coverage: coverageReport || undefined, costs, failure }, flashcardStats: flashcardMeta || undefined }, { ttl: 7200 });

  } catch (err) {
    console.error(JSON.stringify({ event: 'study_bg_crashed', requestId, error: err.message, aiErrors: AI_ERRORS.slice(0, 3) }));
    if (gate && gate.freeFile && gate.freeFile.regen) { try { await mcRegenRelease(gate.freeFile.owner); } catch (e) { /* ignore */ } }
    let refunded = false;
    if (gate && gate.user && gate.units) {
      try { refunded = await refund(gate.user.id, gate.ent && gate.ent.isPro, gate.units, gate.chargeKey || requestId); } catch (e) { /* ignore */ }
    }
    try { await store.setJSON(requestId, { status: 'error', error: err.message, code: 'generation_failed', refunded }, { ttl: 7200 }); } catch (e2) { /* ignore */ }
  }
};

module.exports = { handler, checkLooseModes, hasContent, dedupeQuestions };
