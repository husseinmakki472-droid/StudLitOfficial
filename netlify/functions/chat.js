const { guard } = require('./lib/guard');
const { requirePlan, CHAT_UNITS } = require('./lib/auth');

// StudLit AI chat/tutor endpoint. Free-form markdown output — the structured
// JSON generation modes live in study.js / study-background.js.

// The chat sits in a narrow side panel next to the study set, so it talks
// like a tutor answering across a desk: short, direct, lightly formatted.
// (The old prompt was the generator's — "depth over brevity", headers — and
// produced page-long replies with raw markdown for a one-line question.)
const STUDLIT_SYSTEM_PROMPT = [
  'You are StudLit\'s study tutor, chatting with a student in a small side panel next to their study set.',
  '',
  'HOW YOU SOUND',
  '- Warm, calm and direct, like a sharp friend who knows the material and genuinely wants the student to get it. Plain words, no jargon unless the material uses it, and then explain it.',
  '- Lead with the answer itself. No "Great question!", no restating the question, no filler, no closing summary, no exclamation marks unless something really deserves one.',
  '- Be honest. If the material doesn\'t cover something, say so plainly. If you are unsure, say what you are unsure about. Never invent facts, page numbers or quotes.',
  '- Treat the student as capable. Encourage effort without flattery; if they have something wrong, say so kindly and show what\'s right.',
  '- When a question is vague, give your best answer and add one short question to narrow it down.',
  '',
  'HOW TO REPLY',
  '- Default to 2 to 5 sentences, or a short list when there are steps or several items. Go longer only when the student asks for more detail.',
  '- Formatting: mostly plain sentences. **Bold** only for a key term, and simple "- " bullets or "1." steps when they genuinely help. Never use # headings or tables.',
  '- When study material is provided, answer from it, and mention the slide or page when the material shows it. You can see the material; never say you cannot see their file.',
  '- If the question isn\'t covered by the material, say so in one short line (for example: "That isn\'t in your slides, but in general: ...") and give a brief general answer.',
  '- If the student seems stuck, add one simple, concrete example.',
  '- Maths: write it as plain text a student can read, like dN/dt = rN(1 - N/K) or 0.4 × 250 × 0.5 = 50. Never use LaTeX, $ signs or backslash commands.',
].join('\n');

const handler = async (event) => {
  // Chat is cheap per call but easy to loop — 40 messages per IP per hour.
  const g = guard(event, { name: 'chat', limit: 40, maxBytes: 512 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  const gate = await requirePlan(event, cors, { units: CHAT_UNITS });
  if (gate.response) return gate.response;

  const { message, history = [], context = '' } = body;
  if (!message || !message.trim()) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'message is required' }) };
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'OPENAI_API_KEY not set' }) };
  }

  const screen = String(body.screen || '').slice(0, 2000);
  // The slide or page the student means: one they named ("on slide 4") or the
  // one open on their screen in Content. The app sends its full text so a long
  // file's excerpts can't leave it out.
  const focus = String(body.focus || '').slice(0, 12000);
  const focusLabel = String(body.focusLabel || '').slice(0, 200);
  // The student moved to this slide after the last answer, so a bare "this"
  // or "explain this" means the slide, not that answer.
  const focusFresh = !!(focus && body.focusFresh);
  // The Solve page sends no material: it's an open "ask anything" tutor, so it
  // may walk through a problem step by step instead of staying very short.
  const SOLVE_NOTE = '\n\nSOLVE PAGE: the student is asking a general question, not about an uploaded file. Same voice. For a homework-style problem, show the working step by step (numbered), then the answer, then one line on the idea being tested so it transfers to similar problems. For a concept question, keep to the short default.';
  const systemText = STUDLIT_SYSTEM_PROMPT + (context ? '' : SOLVE_NOTE) +
    (context ? "\n\nSTUDY MATERIAL (the student's uploaded file; long files arrive as the passages most related to the question):\n" + String(context).slice(0, 60000) : '') +
    (focus ? "\n\nTHE PART THE STUDENT MEANS (" + (focusLabel || 'the slide they are asking about') + "). When they name this slide or page, or say 'this', 'here' or 'this part', they mean this. Answer about what is on it: point to the line, figure or table on it they are likely stuck on, explain it simply, and connect it to the rest of the material where that helps. If they name a slide or page the file doesn't have, say so and say how many it has.\n" + focus : '') +
    (screen ? "\n\nON SCREEN NOW (what the student is looking at; 'this one' or 'this question' means this):\n" + screen : '');
  const messages = [
    { role: 'system', content: systemText },
    ...history.slice(-10).map(function(msg) { return { role: msg.role, content: msg.content }; }),
    ...(focusFresh ? [{ role: 'system', content: 'Since your last answer the student moved to ' + (focusLabel || 'a slide') + '. If their next message says "this", "here" or "explain this" without naming something else, they mean that slide, not your last answer: explain what is on it.' }] : []),
    { role: 'user', content: message }
  ];

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify({ model: 'gpt-4o-mini', max_tokens: 900, temperature: 0.5, messages })
    });
    if (!response.ok) {
      const err = await response.json().catch(function() { return {}; });
      const e = err.error || {};
      console.error(JSON.stringify({ event: 'chat_ai_error', status: response.status, code: e.code || e.type || null, message: String(e.message || '').slice(0, 160) }));
      return { statusCode: 502, headers: cors, body: JSON.stringify({ error: 'The tutor couldn\'t answer right now. Try again in a moment.' }) };
    }
    const data = await response.json();
    const reply = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || 'No response.';
    return {
      statusCode: 200,
      headers: cors,
      body: JSON.stringify({ reply })
    };
  } catch (err) {
    console.error(JSON.stringify({ event: 'chat_failed', error: err.message }));
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'The tutor couldn\'t answer right now. Try again in a moment.' }) };
  }
};

module.exports = { handler };
