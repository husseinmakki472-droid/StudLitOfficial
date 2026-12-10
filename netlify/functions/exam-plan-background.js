// Writes an exam study plan from what the student says is on the exam (typed
// or from an uploaded outline) and when it is. The plan lists every topic,
// then lays out each day from today to the exam: what to study, how, and for
// how long, with spaced review and practice so everything is covered in time.
//
// One gpt-4o-mini call, about $0.001-0.003 a plan. Runs as a background
// function (a long plan can take more than the 26 seconds a normal function
// gets); the page polls study-status with the same requestId, like podcasts.
//
// Everything returned is checked: dates must fall between today and the
// exam, texts are trimmed, and any topic no task covers is added to a review
// day so nothing on the exam is left out.

const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');
const { blobStore, connectBlobs } = require('./lib/blobs');
const { recordCost } = require('./lib/costlog');

const DAY = 86400000;
const isKey = k => /^\d{4}-\d{2}-\d{2}$/.test(String(k)) && !isNaN(Date.parse(k + 'T00:00:00Z'));
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);
const addDays = (k, n) => new Date(Date.parse(k + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const weekday = k => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(k + 'T12:00:00Z').getUTCDay()];

function buildPrompt({ today, examDate, examName, about, minutes }) {
  const left = daysBetween(today, examDate);
  return [
    'TODAY: ' + today + ' (' + weekday(today) + ')',
    'EXAM: "' + (examName || 'Exam') + '" on ' + examDate + ' (' + weekday(examDate) + ', ' + left + ' day' + (left === 1 ? '' : 's') + ' away)',
    'STUDY TIME: about ' + minutes + ' minutes a day. Keep each day within ' + Math.round(minutes * 1.25) + ' minutes; the last 3 days may go up to ' + Math.round(minutes * 1.5) + '.',
    'WHAT THE STUDENT SAYS IS ON THE EXAM (typed by them or from their exam outline):',
    '"""', about, '"""',
    '',
    'Step 1 - topics: list every topic the exam covers, in the order given, using the student\'s / outline\'s own words. Split a range ("Chapters 2-5", "Lectures 17-22") into one topic per chapter or lecture; a range with no word for what it counts ("midterm 2-6") becomes "Part 2", "Part 3" and so on, never the exam name repeated. Split a listed chapter into its subtopics only when the text names them. Never invent course content the text does not mention. Mark a topic "heavy": true only when the text itself says it is worth more, a focus, or the biggest part; otherwise false.',
    'Step 2 - plan every day from today to the exam day like an expert tutor:',
    '- First learn every topic once, in roughly the first 60% of the days (all of them in the first days if time is short). Heavy topics get more time and come early.',
    '- Spaced review: revisit each topic about 1-3 days after learning it and again about a week later or closer to the exam, always with active recall (close the notes and write out what you remember, then check; practice questions; flashcards made from your notes; explain it out loud; redo examples/problems without looking).',
    '- Mix topics on review days. About 2-3 days before the exam: a full timed practice run (past exam, practice questions from every topic). After it: go back over whatever was weak.',
    '- Day before: light mixed review of every topic, then rest. Exam day: one 10-20 minute warm-up.',
    '- Every topic must appear in at least one learn task and one review task.',
    '- If there are many days, some days can be light or rest days (empty tasks).',
    '- "what" always starts with an action (Learn, Review, Practice, Redo, Test yourself on, Warm up with) and names the topic.',
    '- If the text is too vague to know the actual topics (e.g. only a range of numbers), say so kindly in the summary and suggest adding the lecture or chapter titles for a sharper plan.',
    '- "how" must be concrete and specific to the topic and subject (e.g. for a biology mechanism: "draw the pathway from memory, then compare with your slides"; for math/physics: "redo 5 problems from the lecture without looking"). Use the student\'s own materials (notes, slides, textbook, past questions); never pretend to know what their slides say.',
    '',
    'Write in a warm, plain tutor voice for a university student. Short sentences.',
    'Return JSON:',
    '{"summary":"2-3 sentences: the strategy for this exam and what deserves the most attention",',
    ' "topics":[{"name":"short topic name","heavy":false}],',
    ' "days":[{"date":"YYYY-MM-DD","focus":"2-5 words","tasks":[{"what":"what to study (name the topic)","how":"how to study it, 1 sentence","minutes":30,"topics":[1,2]}]}]}',
    '"topics" in a task are the 1-based numbers of the topics it covers. Include every date from today to the exam date, in order.',
  ].join('\n');
}

async function callModel(prompt, apiKey) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 180000);
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: 'gpt-4o-mini', temperature: 0.3, max_tokens: 9000, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: 'You are an expert study coach who builds realistic exam study plans using spaced repetition, active recall and interleaving. You only schedule the topics the student gives you.' },
          { role: 'user', content: prompt }] }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((j.error && j.error.message) || ('OpenAI ' + res.status));
    const usage = j.usage || {};
    return { out: JSON.parse(j.choices[0].message.content), cost: ((usage.prompt_tokens || 0) * 0.15 + (usage.completion_tokens || 0) * 0.6) / 1e6 };
  } finally { clearTimeout(t); }
}

function cleanPlan(out, { today, examDate, about }) {
  const weighted = /%|worth|weight|focus|emphasi|heav|most of|majority|important|key topic/i.test(String(about || ''));
  const txt = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
  const topics = (Array.isArray(out && out.topics) ? out.topics : []).slice(0, 60)
    .map(t => (typeof t === 'string' ? { name: t } : t || {}))
    .map(t => ({ name: txt(t.name, 90), heavy: weighted && !!t.heavy })).filter(t => t.name);
  const seen = new Set();
  const days = [];
  (Array.isArray(out && out.days) ? out.days : []).forEach(d => {
    const date = String(d && d.date || '');
    if (!isKey(date) || date < today || date > examDate || seen.has(date)) return;
    seen.add(date);
    const tasks = (Array.isArray(d.tasks) ? d.tasks : []).slice(0, 6).map(t => ({
      what: txt(t && t.what, 160),
      how: txt(t && t.how, 240),
      minutes: Math.max(5, Math.min(240, Math.round(Number(t && t.minutes) || 30))),
      topics: (Array.isArray(t && t.topics) ? t.topics : []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= topics.length),
    })).filter(t => t.what);
    days.push({ date, focus: txt(d.focus, 50), tasks });
  });
  days.sort((a, b) => (a.date < b.date ? -1 : 1));
  // Nothing left out: a topic no task covers goes on the last review day before the exam.
  const covered = new Set(); days.forEach(d => d.tasks.forEach(t => t.topics.forEach(n => covered.add(n))));
  const missed = topics.map((t, i) => i + 1).filter(n => !covered.has(n));
  if (missed.length && topics.length) {
    const target = days.filter(d => d.date < examDate).slice(-2)[0] || days[0];
    if (target) {
      missed.forEach(n => target.tasks.push({ what: 'Cover ' + topics[n - 1].name, how: 'Read through it once, then close your notes and write down what you remember. Check what you missed.', minutes: 25, topics: [n] }));
    }
  }
  const taskCount = days.reduce((n, d) => n + d.tasks.length, 0);
  return { ok: taskCount >= 1 && days.length >= 1, summary: txt(out && out.summary, 500), topics, days };
}

const handler = async (event) => {
  connectBlobs(event);
  const g = guard(event, { name: 'exam-plan', limit: 20, maxBytes: 120 * 1024 });
  const b = (g && g.body) || {};
  const requestId = String(b.requestId || '').replace(/[^\w-]/g, '').slice(0, 80);
  if (!requestId) return;
  let store;
  try { store = blobStore('study-results'); } catch (e) { console.error('exam_plan_store', e.message); return; }
  const save = v => store.setJSON(requestId, v, { ttl: 7200 }).catch(() => {});
  const fail = (error, code) => save({ status: 'error', error, code: code || 'error' });
  if (g.response) { let info = {}; try { info = JSON.parse(g.response.body || '{}'); } catch (e) {} return fail(info.error || 'Not allowed.', info.code); }
  // Free for students: it costs a fraction of a cent.
  const gate = await requirePlan(event, { 'Content-Type': 'application/json' }, { charge: false });
  if (gate.response) { let info = {}; try { info = JSON.parse(gate.response.body || '{}'); } catch (e) {} return fail(info.error || 'Sign in to plan an exam.', info.code || 'auth'); }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return fail('Not configured');

  const today = String(b.today || '');
  const examDate = String(b.examDate || '');
  if (!isKey(today) || !isKey(examDate) || examDate < today) return fail('Pick an exam date after today.');
  if (daysBetween(today, examDate) > 120) return fail('Pick an exam date within the next 4 months.');
  const about = String(b.about || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 12000);
  if (about.length < 3) return fail('Tell us what\'s on the exam first.');
  const args = { today, examDate, about, examName: String(b.examName || '').slice(0, 60), minutes: Math.max(15, Math.min(300, parseInt(b.minutes, 10) || 60)) };
  await save({ status: 'processing', progress: 'Writing your plan…' });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const t0 = Date.now();
      const { out, cost } = await callModel(buildPrompt(args), apiKey);
      const plan = cleanPlan(out, args);
      console.log(JSON.stringify({ event: 'exam_plan', ok: plan.ok, topics: plan.topics.length, days: plan.days.length, ms: Date.now() - t0, cost: Math.round(cost * 1e5) / 1e5 }));
      await recordCost('exam-plan', cost, { uid: gate.user && gate.user.id });
      if (plan.ok) return save({ status: 'done', summary: plan.summary, topics: plan.topics, days: plan.days });
    } catch (e) { console.warn('exam-plan', e && e.message); }
  }
  return fail('Couldn\'t write the plan right now. Try again in a minute.');
};

module.exports = { handler, cleanPlan, buildPrompt };
