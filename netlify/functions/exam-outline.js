// Reads an exam outline ("Midterm covers Chapters 2–5 and Lectures 5–9")
// against the student's study sets: which sets the exam covers, and which
// exam topics no set covers yet. Only names, topics and note headings of the
// sets are sent, never their content. One small, cheap model call.

const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');

const handler = async (event) => {
  const g = guard(event, { name: 'exam-outline', limit: 20, maxBytes: 120 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  // Free to use: it costs a fraction of a cent and helps students plan.
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'Not configured' }) };

  const outline = String((body && body.outline) || '').replace(/\s+\n/g, '\n').trim().slice(0, 15000);
  const sets = (Array.isArray(body && body.sets) ? body.sets : []).slice(0, 150).map(s => ({
    id: String(s && s.id || '').slice(0, 64),
    name: String(s && s.name || '').slice(0, 120),
    topics: (Array.isArray(s && s.topics) ? s.topics : []).slice(0, 15).map(t => String(t).slice(0, 90)),
  })).filter(s => s.id && s.name);
  if (outline.length < 15) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Paste or upload the exam outline first.' }) };
  if (!sets.length) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'You have no study sets to match yet.' }) };

  const list = sets.map((s, i) => (i + 1) + '. ' + s.name + (s.topics.length ? ' — covers: ' + s.topics.join('; ') : '')).join('\n');
  const prompt = 'EXAM OUTLINE (from the student\'s course):\n"""\n' + outline + '\n"""\n\nTHE STUDENT\'S STUDY SETS:\n' + list +
    '\n\nTasks:\n1. covered: the NUMBERS (from the list above) of every study set whose material the exam outline includes (by chapter or lecture number, title, or topic). When the outline names a range ("Chapters 2-5"), include every set inside it. If unsure, leave the set out.\n' +
    '2. missing: each item the outline says is on the exam that none of the sets covers, as a short label in the outline\'s own words (e.g. "Lecture 8: Speciation"). [] when everything is covered.\n' +
    '3. emphasis: items the outline says are worth more or are a focus (e.g. "Chapter 3 is 40%"), as short labels; [] when it says nothing like that.\n' +
    'Use only what the outline and the set list say. Return JSON {"covered":[1,2],"missing":["..."],"emphasis":["..."]}';

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 22000);
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: 'gpt-4o-mini', temperature: 0, max_tokens: 1200, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: 'You match a course exam outline to a student\'s study sets. Be exact; never guess.' }, { role: 'user', content: prompt }] }),
    });
    clearTimeout(t);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((j.error && j.error.message) || ('OpenAI ' + res.status));
    let out = {};
    try { out = JSON.parse(j.choices[0].message.content); } catch (e) { out = {}; }
    const clean = a => (Array.isArray(a) ? a : []).map(x => String(x).trim().slice(0, 120)).filter(Boolean).slice(0, 30);
    // The model answers with list numbers; a set id or the set's name is
    // accepted too. Anything that is not one of the student's sets is dropped.
    const norm = x => String(x).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const pick = x => {
      const v = String(x).trim().replace(/^\[|\]$/g, '');
      if (/^\d+$/.test(v) && sets[Number(v) - 1]) return sets[Number(v) - 1].id;
      const byId = sets.find(s => s.id === v); if (byId) return byId.id;
      const byName = sets.find(s => norm(s.name) === norm(v)); return byName ? byName.id : null;
    };
    const covered = [...new Set((Array.isArray(out.covered) ? out.covered : []).map(pick).filter(Boolean))];
    return { statusCode: 200, headers: cors, body: JSON.stringify({
      covered,
      missing: clean(out.missing),
      emphasis: clean(out.emphasis),
    }) };
  } catch (e) {
    console.warn('exam-outline failed', e && e.message);
    return { statusCode: 502, headers: cors, body: JSON.stringify({ error: 'Couldn\'t read the outline right now. Try again, or tick the sets yourself.' }) };
  }
};

module.exports = { handler };
