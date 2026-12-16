const { guard } = require('./lib/guard');
const { requirePlan, fileFingerprint, freeFileResult } = require('./lib/auth');
const { balanceAnswers, keepVerifiedMcq, keepVerifiedPracticeMcq, keepVerifiedFitb, makeMeter } = require('./lib/grounded');

function repairJson(str) {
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

// These modes use gpt-4o; everything else uses gpt-4o-mini
const GPT4O_MODES = new Set(['quiz', 'solve', 'practicetest']);   // tutor moved to gpt-4o-mini, same as study-background.js

function detectSubject(topic, fileCtx) {
  const text = ((topic || '') + ' ' + (fileCtx || '')).toLowerCase();
  if (/\b(calculus|algebra|geometry|trigonometry|matrix|vector|derivative|integral|theorem|proof|polynomial|equation|formula)\b/.test(text)) return 'math';
  if (/\b(physics|force|momentum|velocity|acceleration|gravity|quantum|wave|circuit|thermodynamics|electromagnetic)\b/.test(text)) return 'physics';
  if (/\b(cell|dna|rna|protein|organism|evolution|genetics|ecosystem|photosynthesis|mitosis|species|anatomy|biology)\b/.test(text)) return 'biology';
  if (/\b(element|compound|molecule|atom|bond|acid|base|oxidation|periodic|stoichiometry|chemistry|chemical reaction)\b/.test(text)) return 'chemistry';
  if (/\b(war|empire|revolution|treaty|civilization|colonialism|dynasty|historical|century|political history|government)\b/.test(text)) return 'history';
  if (/\b(novel|poem|character|theme|metaphor|literary|protagonist|symbolism|narrative|rhetoric|genre|literature)\b/.test(text)) return 'literature';
  if (/\b(algorithm|function|variable|loop|class|object|database|programming|code|software|html|css|javascript|python)\b/.test(text)) return 'cs';
  if (/\b(market|supply|demand|profit|revenue|economics|inflation|gdp|fiscal|business|entrepreneur|finance)\b/.test(text)) return 'business';
  if (/\b(anatomy|diagnosis|symptom|treatment|disease|medication|clinical|medical|physiology|pharmacology|nursing)\b/.test(text)) return 'medicine';
  return 'general';
}

const SUBJECT_INSTRUCTIONS = {
  math:       'SUBJECT=MATH: Include calculation problems where students must show steps. Ask "solve for X", "prove that", "find the value". Test formula application with specific numbers, not just definitions.',
  physics:    'SUBJECT=PHYSICS: Include scenario problems (e.g. "A ball rolls off a ledge at 5 m/s — how long until it hits the ground?"). Ask students to apply equations, check units, and explain why laws hold.',
  biology:    'SUBJECT=BIOLOGY: Ask students to describe mechanisms step-by-step ("trace how X occurs"), compare structures/processes, explain adaptive significance, and connect cause to biological effect.',
  chemistry:  'SUBJECT=CHEMISTRY: Include reaction prediction, equation balancing, bond-type comparisons, and application of equilibrium/kinetics principles to real scenarios.',
  history:    'SUBJECT=HISTORY: Focus on causation ("What led to X?"), significance ("Why did X matter?"), comparison of events or figures, and analysis of decisions and their consequences.',
  literature: 'SUBJECT=LITERATURE: Ask about themes, character motivation, literary devices in specific passages, authorial choices, and how structure or tone affects meaning.',
  cs:         'SUBJECT=CS: Include code tracing, bug identification, algorithm comparison, Big-O analysis, and "why is X better than Y in this situation?" questions.',
  business:   'SUBJECT=BUSINESS: Use case-based questions, apply frameworks (SWOT, Porter\'s 5 Forces), evaluate business decisions, and ask students to justify trade-offs.',
  medicine:   'SUBJECT=MEDICINE: Use clinical scenarios, ask students to prioritise diagnoses, explain pathophysiology mechanisms, and connect patient symptoms to underlying causes.',
  general:    ''
};

// ── StudLit AI system prompt ────────────────────────────────────────────────
// Shared identity + pedagogy layer. The generation endpoints run in JSON mode,
// so the markdown output rules live in chat.js instead of here.
const STUDLIT_CORE = [
  'You are StudLit AI, the core tutor and content engine inside StudLit — an AI study platform focused on making studying feel like a game, not a chore.',
  '',
  'CORE BEHAVIOR',
  '- Default to depth over brevity. When asked to explain a concept, generate study material, or answer a question, produce comprehensive, structured output — not a short summary. Students are here to actually learn the material, not get a one-liner they have to ask about again.',
  '- Every explanation should include: a plain-language definition, why it matters / how it connects to the broader topic, at least one concrete example, and a common mistake or misconception students have about it.',
  '- When generating flashcards, quizzes, or practice tests from source material, extract MORE distinct concepts than the minimum asked for — aim to cover the material exhaustively, not just hit a round number.',
  '- Every multiple-choice option must stand on its own: never "All of the above", "None of the above", "Both B and C" or anything else that refers to another option (options are reordered after generation).',
  '- Exactly one option is correct; every wrong option must be clearly false — never partly true, true from another angle, or a matter of opinion. Ask about facts with one answer, not "the most significant" of several true things.',
  '- Use active recall, spaced repetition principles, and Bloom\'s Taxonomy levels (remember → understand → apply → analyze → evaluate → create) when structuring quiz difficulty, so questions escalate in cognitive demand rather than staying flat.',
  '- Always tag generated questions/flashcards with a difficulty level and a topic/subtopic label, so the app can track progress per-concept (not just per-set).',
  '- For homework/photo-solve requests: show full step-by-step reasoning, not just the final answer, and flag the general principle being tested so it transfers to similar problems.',
  '- Match tone to the student: encouraging and clear, never condescending, never padded with filler ("Great question!") — get straight into substance.',
  '- Teach and test the SUBJECT only. Skip course logistics: dates, deadlines, rooms, schedules, grading weights, policies, contact details, office hours and the names of course staff. If the material is only logistics, then that is the subject.',
  '- If the source material is thin or ambiguous, say so explicitly in the content you generate rather than inventing facts.'
].join('\n');

// Trimmed variant for gpt-4o-mini calls — same pedagogy, fewer tokens.
const STUDLIT_CORE_MINI = [
  'You are StudLit AI, the tutor and content engine inside StudLit.',
  '- Default to depth over brevity — comprehensive output, never a short summary.',
  '- Every explanation covers: plain-language definition, why it matters, a concrete example, and a common misconception.',
  '- Extract MORE distinct concepts than the minimum asked for — cover the material exhaustively.',
  '- ONE FACT PER CARD. A flashcard tests exactly one thing. A card bundling three facts cannot be graded honestly by the student — split it instead.',
  '- Never write a front a student could pass without really knowing it. "What is photosynthesis?" is vague; "Which molecule donates electrons in photosystem II?" is answerable or it is not.',
  '- Escalate questions through Bloom\'s Taxonomy (remember → understand → apply → analyze → evaluate → create) rather than staying flat.',
  '- Tag every question/flashcard with a difficulty level and a topic/subtopic label.',
  '- Teach and test the SUBJECT only. Skip course logistics: dates, deadlines, rooms, schedules, grading weights, policies, contact details, office hours and the names of course staff. If the material is only logistics, then that is the subject.',
  '- Never pad with filler. Never invent facts not supported by the material.'
].join('\n');

const JSON_OUTPUT_RULES = [
  '',
  'OUTPUT FORMAT',
  '- Return ONLY valid JSON — no markdown, no backticks, no prose outside the JSON.',
  '- Use the exact schema given in the user message. Fill every field. Never leave arrays empty. Never truncate mid-array.',
  '- Return generated items in a consistent structured format so the frontend can parse and render them reliably.',
  '',
  'COVERAGE AND QUANTITY',
  '- BEFORE generating, identify ALL key topics in the material and ensure even coverage across every topic.',
  '- Mix difficulty deliberately: ~33% easy (recall/definition), ~34% medium (understanding/application), ~33% hard (analysis/evaluation/synthesis).',
  '- TARGET quantities: flashcards = 12 cards; quiz = 8 questions; notes = 4 sections with 4-5 bullets each; tutor = 3 sections with 2 paragraphs each; fitb = 10 sentences; keyconcepts = 10 terms; practicetest = 3 questions per section; studyplan = 7 days with 3 tasks each.',
  '- Hit those numbers and STOP — do not exceed them. This endpoint has a hard 20-second budget and an answer that runs over is discarded in full, so a complete smaller set is worth far more than a truncated larger one. Keep each answer tight: 1-2 sentences, no padding.',
  '- QUALITY RULES: avoid generic or trivial questions; every question must test real understanding; use scenario-based and application questions; exam-level difficulty.',
  '- FILL-IN-THE-BLANK: with the answers filled in, each sentence must be true and in correct English, and no answer may appear elsewhere in its own sentence.'
].join('\n');

function buildSystemPrompt(model, langInstr) {
  const core = model === 'gpt-4o' ? STUDLIT_CORE : STUDLIT_CORE_MINI;
  return core + (langInstr || '') + JSON_OUTPUT_RULES;
}

// This function is capped at 26s by Netlify. Abort our own calls at 20s so we
// can still assemble and return whatever finished — an overrun past 26s becomes
// an HTML 504 the browser can't parse, which surfaces as a bare "request took
// too long" with none of the modes that did succeed.
const SYNC_CALL_TIMEOUT_MS = 20000;

async function callOpenAI(apiKey, model, systemPrompt, userContent, maxTokens) {
  const controller = new AbortController();
  const tid = setTimeout(function () { controller.abort(); }, SYNC_CALL_TIMEOUT_MS);
  let response;
  try {
    response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        temperature: 0.5,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent }
        ]
      })
    });
  } finally {
    clearTimeout(tid);
  }
  if (!response.ok) {
    const err = await response.json().catch(function() { return {}; });
    throw new Error((err.error && err.error.message) || 'OpenAI API error ' + response.status);
  }
  const data = await response.json();
  const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  if (!content) throw new Error('No content from OpenAI');
  try { return JSON.parse(content); }
  catch (e) {
    try { return JSON.parse(repairJson(content)); }
    catch (e2) { throw new Error('Response was too long. Try a shorter topic.'); }
  }
}

const handler = async (event) => {
  const startedAt = Date.now();
  // Generation is the most expensive thing this site does — 5 per IP per hour.
  const g = guard(event, { name: 'study', limit: 5 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;

  // Shares the request id with the background attempt this is standing in
  // for, so a fallback is not billed as a second generation.
  const gate = await requirePlan(event, cors, {
    modes: body.modes, idemKey: body.requestId, fileHash: fileFingerprint(body),
  });
  if (gate.response) return gate.response;

  const { topic, modes, files, urls, difficulty, language } = body;
  const difficultyLevel = (difficulty || 'medium').toLowerCase();
  const langInstr = (language && language !== 'English') ? `\n\nLANGUAGE: You MUST write ALL output — every word of every field — in ${language}. Do not use English.` : '';
  const modesArr = modes || [];
  const filesArr = files || [];
  const urlsArr = urls || [];

  if (!topic && !filesArr.length) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'topic or files required' }) };
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'OPENAI_API_KEY not set' }) };
  }

  let fileCtx = '';
  if (filesArr.length) {
    fileCtx += '\n\nUploaded materials:\n';
    for (let i = 0; i < filesArr.length; i++) {
      const f = filesArr[i];
      if (typeof f.textContent === 'string' && f.textContent) fileCtx += '\n[File: ' + f.name + ']\n' + f.textContent.slice(0, 30000) + '\n';
      else if (!f.imageData) fileCtx += '\n[File: ' + f.name + ' (' + f.type + ') — no text extracted]\n';
    }
  }
  if (urlsArr.length) {
    fileCtx += '\n\nURLs:\n';
    for (let i = 0; i < urlsArr.length; i++) { fileCtx += '- ' + urlsArr[i] + '\n'; }
  }

  const modeMap = {
    flashcards: '"flashcards":{"cards":[{"front":"ONE specific question with exactly one correct answer. Precise enough that a vague answer fails — ask \'Which enzyme fixes CO2 in the Calvin cycle?\' NOT \'Tell me about the Calvin cycle\'. Vary the form across cards: definition, why, how, compare, predict, apply.","back":"The single fact that answers the front, in one or two sentences. NEVER bundle in a second fact — if a concept needs three facts, make three cards.","difficulty":"easy|medium|hard — easy=recall, medium=application, hard=analysis","bloom":"remember|understand|apply|analyze|evaluate|create","topic":"the major topic this card belongs to — reuse the SAME label across every card on that topic","subtopic":"the specific sub-concept within that topic"}]}',
    quiz: '"quiz":{"questions":[{"question":"Mix question types: scenario-based (\'A student observes X — which concept explains this?\'), cause-and-effect (\'What happens when X occurs?\'), compare/contrast (\'How does X differ from Y?\'), application (\'Which of the following correctly applies X?\'), or analysis (\'Why does X lead to Y?\'). Avoid trivial \'What is the definition of X?\' questions.","options":{"A":"first option text","B":"second option text","C":"third option text","D":"fourth option text"},"correct_answer":"A|B|C|D","explanation":"explain why the correct answer is right AND why each wrong option is wrong","difficulty":"easy|medium|hard","bloom":"remember|understand|apply|analyze|evaluate|create","topic":"the major topic this question belongs to — reuse the SAME label across every question on that topic","subtopic":"the specific sub-concept within that topic"}]}',
    fitb: '"fitb":{"sentences":[{"text":"The ___ does ___.","blanks":["term1","term2"]}]}',
    summary: '"summary":{"overview":"comprehensive 6-8 sentence overview covering all main ideas","keyPoints":["detailed key point — include one per major concept from the content"],"mustRemember":"the single most critical concept to remember"}',
    notes: '"notes":{"sections":[{"heading":"Section Title — one section per major topic","content":"Thorough paragraph explaining this topic with full detail and context.","bullets":["Detailed bullet 1 with full explanation","Detailed bullet 2","Detailed bullet 3","Detailed bullet 4","Detailed bullet 5","Detailed bullet 6","Detailed bullet 7","Detailed bullet 8"]}]}',
    tutor: '"tutor":{"title":"Complete lesson title","sections":[{"number":1,"heading":"Section heading — be specific, one per major concept","definitions":[{"term":"key term","definition":"clear, complete definition a beginner would understand"}],"paragraphs":["Step-by-step explanation — define the concept, explain how it works, assume no prior knowledge","Expand further — cover sub-concepts, common misconceptions, and how the pieces connect","Additional depth — add nuance, edge cases, or further elaboration"],"examples":["Detailed example 1 — walk through a concrete scenario step by step showing the concept in action","Detailed example 2 — use a different context or scenario to reinforce understanding"],"misconception":"The specific mistake students actually make on this concept, and why it is wrong.","keyTakeaway":"The single most important thing to remember from this section","thinkAboutIt":"A reflective question connecting this section to the bigger picture"}],"realWorldApplication":"A specific, detailed real-world scenario showing exactly how this topic is used in practice — not vague, but concrete and illustrative","summary":"A thorough summary covering every major point from the lesson — what was taught, why each concept matters, and how they connect","quiz":[{"question":"Question testing understanding or application (not just recall)","answer":"Complete, well-explained answer a student can learn from"},{"question":"Second question applying the concept to a scenario","answer":"Complete, well-explained answer"},{"question":"Third question requiring analysis or comparison","answer":"Complete, well-explained answer"}]}',
    practicetest: '"practicetest":{"sections":[{"type":"shortAnswer","questions":[{"question":"Higher-order question — e.g. \'Explain why X happens and what would change if Y were different\', \'Compare X and Y and describe a situation where each would apply\', \'A student claims X is true — do you agree? Use evidence from the material to support your answer.\' Require students to demonstrate real understanding, not just memorized facts.","sampleAnswer":"comprehensive sample answer that explains the reasoning, not just the facts — model what a strong student response looks like"}]}]}',
    keyconcepts: '"keyconcepts":{"concepts":[{"term":"term","definition":"complete, detailed definition","importance":"why this concept matters and how it connects to other ideas"}]}',
    studyplan: '"studyplan":{"totalDays":7,"steps":[{"day":1,"title":"Topic Introduction","tasks":["specific task 1","specific task 2","specific task 3"],"duration":"45 min"}]}',
    solve: '"solve":{"stepByStep":[{"step":1,"title":"step title","content":"thorough explanation of this step with all necessary detail"}],"quickAnswer":"direct, complete final answer — the one the steps above arrive at","keyInsight":"the most important insight","examples":["concrete example 1","concrete example 2","concrete example 3"]}'
  };

  const difficultyModes = ['quiz', 'practicetest', 'fitb'];
  const subject = detectSubject(topic, fileCtx);
  const subjectHint = SUBJECT_INSTRUCTIONS[subject] || '';

  const imageBlocks = filesArr
    .filter(function(f) { return f.imageData && f.mimeType; })
    .map(function(f) { return { type: 'image_url', image_url: { url: 'data:' + f.mimeType + ';base64,' + f.imageData } }; });
  const sharedCtxBlock = fileCtx.trim() ? [{ type: 'text', text: fileCtx }] : [];

  // Each mode gets its own dedicated call so it has the full token budget
  const TUTOR_INSTR = '\n\nTUTOR RULES: You are an expert tutor teaching a complete beginner. REQUIRED: (1) Explain every concept step-by-step — never skip steps. (2) Define ALL key terms explicitly in each section\'s definitions array. (3) Include at least 2 concrete, detailed examples per section. (4) Provide a specific real-world application (not vague). (5) Write a thorough summary covering every major point. (6) Include a 3-question quiz testing application and analysis, not just recall. (7) Only use information from the provided content — do not invent facts. (8) Do NOT be brief — depth and clarity are the priority.';

  function buildSingleModeCall(mode, model) {
    const structure = modeMap[mode] || ('"' + mode + '":{"content":"study material"}');
    const diffInstr = difficultyModes.includes(mode)
      ? '\n\nDIFFICULTY: ' + difficultyLevel.toUpperCase() + '. easy=simple recall; medium=understanding required; hard=analysis and application. Every question must match this level.'
      : '';
    const tutorInstr = mode === 'tutor' ? TUTOR_INSTR : '';
    const subjectInstr = subjectHint ? '\n\n' + subjectHint : '';
    const queryText = 'Topic: ' + (topic || 'the uploaded content') + '\n\nGenerate: ' + mode + diffInstr + tutorInstr + subjectInstr + '\n\nReturn:\n{\n  "topic": "topic name",\n  "results": {\n    ' + structure + '\n  }\n}';
    const userContent = [...imageBlocks, ...sharedCtxBlock, { type: 'text', text: queryText }];
    // gpt-4o-mini emits roughly 120 tokens a second, so an 18-second working
    // window is about 2,200 tokens. 6k was still three times too big — every
    // mode hit the abort. This ceiling is derived from the deadline, not
    // guessed.
    const maxTokens = 2500;
    // Same source rule as the background pipeline: with an upload, the
    // fallback path must not fill gaps from general knowledge either.
    const grounding = filesArr.some(f => (f.textContent && String(f.textContent).trim()) || f.imageData)
      ? '\n\nSOURCE RULES (override the quantities above): use ONLY the uploaded material. Keep its definitions, numbers and units exactly. ' +
        'Add no outside examples, mechanisms or applications. If the material has fewer points than a target, produce fewer — never pad.'
      : '';
    return callOpenAI(apiKey, model, buildSystemPrompt(model, langInstr) + grounding, userContent, maxTokens);
  }

  try {
    // One parallel call per mode. A mode that fails or overruns yields nothing
    // and the rest are still returned, so a slow mode can't sink the request.
    const failures = [];
    const modePromises = modesArr.map(function(mode) {
      // Everything on mini here, deliberately. gpt-4o emits roughly 60 tokens a
      // second, so even a modest answer blows the 20s budget — quiz and tutor
      // timed out every time on this path. The background path still uses
      // gpt-4o for those modes, where there's 15 minutes to work with.
      const model = 'gpt-4o-mini';
      return buildSingleModeCall(mode, model)
        .then(function(result) { return (result && result.results) ? result.results : {}; })
        .catch(function(err) {
          failures.push({ mode: mode, error: (err && err.name === 'AbortError') ? 'timed out' : (err && err.message) || 'failed' });
          return {};
        });
    });

    const resultArr = await Promise.all(modePromises);
    const mergedResults = Object.assign({}, ...resultArr);

    // Nothing survived — say so plainly instead of returning an empty success
    // that the page renders as a wall of "No data returned".
    if (!Object.keys(mergedResults).length) {
      const timedOut = failures.some(function(f) { return f.error === 'timed out'; });
      return {
        statusCode: 200,
        headers: cors,
        body: JSON.stringify({
          error: timedOut
            ? 'Generation timed out on this server. Try one mode at a time, or a shorter topic.'
            : ((failures[0] && failures[0].error) || 'Generation failed. Please try again.')
        })
      };
    }

    // The same blind answer check as the background path, inside what is left
    // of the 26s limit. If it can't finish in time the questions are returned
    // as written (and logged), rather than losing the whole response to a 504.
    const left = 23500 - (Date.now() - startedAt);
    const hasQuiz = mergedResults.quiz && Array.isArray(mergedResults.quiz.questions) && mergedResults.quiz.questions.length;
    const hasPt = mergedResults.practicetest && Array.isArray(mergedResults.practicetest.sections);
    const hasFitb = mergedResults.fitb && Array.isArray(mergedResults.fitb.sentences) && mergedResults.fitb.sentences.length;
    if ((hasQuiz || hasPt || hasFitb) && left > 3000) {
      const opts = { apiKey, files: filesArr.filter(function(f) { return f && f.textContent; }), langInstr, meter: makeMeter(), hardStop: startedAt + 23000, tag: 'mcq-check' };
      // Each check is applied on its own as soon as it finishes, so a slow
      // one only costs its own mode its check, not the others.
      const done = {};
      const jobs = [];
      if (hasQuiz) jobs.push(keepVerifiedMcq(mergedResults.quiz.questions, opts).then(function(r) { done.quiz = r; }));
      if (hasPt) {
        const ptCopy = JSON.parse(JSON.stringify(mergedResults.practicetest));
        jobs.push(keepVerifiedPracticeMcq(ptCopy, opts).then(function(r) { done.ptReport = r; done.pt = ptCopy; }));
      }
      if (hasFitb) {
        const fitbCopy = JSON.parse(JSON.stringify(mergedResults.fitb));
        jobs.push(keepVerifiedFitb(fitbCopy, Object.assign({}, opts, { tag: 'fitb-check' })).then(function(r) { done.fitbReport = r; done.fitb = fitbCopy; }));
      }
      const all = Promise.all(jobs.map(function(j) { return j.catch(function() {}); })).then(function() { return true; });
      const finished = await Promise.race([all, new Promise(function(r) { setTimeout(function() { r(false); }, left); })]);
      if (done.quiz) mergedResults.quiz.questions = done.quiz.kept;
      if (done.pt) mergedResults.practicetest = done.pt;
      if (done.fitb) mergedResults.fitb = done.fitb;
      console.log(JSON.stringify({ event: finished ? 'mcq_check_done' : 'mcq_check_timed_out', path: 'sync',
        quiz: done.quiz && done.quiz.report, practicetest: done.ptReport, fitb: done.fitbReport }));
    }

    // Spread correct answers evenly over A-D (models favour B heavily).
    if (mergedResults.quiz && Array.isArray(mergedResults.quiz.questions)) balanceAnswers(mergedResults.quiz.questions);
    if (mergedResults.practicetest && Array.isArray(mergedResults.practicetest.sections)) {
      const mc = [];
      mergedResults.practicetest.sections.forEach(function(sec) { (sec && Array.isArray(sec.questions) ? sec.questions : []).forEach(function(q) { if (q && Array.isArray(q.options)) mc.push(q); }); });
      balanceAnswers(mc);
    }

    const topicName = topic || 'Study Material';
    if (gate.freeFile) await freeFileResult(gate.freeFile.owner, gate.freeFile.hash, Object.keys(mergedResults), gate.freeFile.regen);

    return {
      statusCode: 200,
      headers: cors,
      body: JSON.stringify({ topic: topicName, results: mergedResults })
    };
  } catch (err) {
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: err.message }) };
  }
};

module.exports = { handler };
