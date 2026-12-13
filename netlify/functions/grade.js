const { guard } = require('./lib/guard');
const { requirePlan, gradeSlot, gradeRelease } = require('./lib/auth');

// Most papers fit easily; this keeps a 15-page paper whole (about 10,000 words).
const PAPER_MAX = 60000;
const RUBRIC_MAX = 15000;
const FRIENDLY = 'Something went wrong grading your paper. It didn\'t count toward today\'s limit, so try again.';

function letterFor(n) {
  return n >= 97 ? 'A+' : n >= 93 ? 'A' : n >= 90 ? 'A-' : n >= 87 ? 'B+' : n >= 83 ? 'B' : n >= 80 ? 'B-' : n >= 77 ? 'C+' : n >= 73 ? 'C' : n >= 70 ? 'C-' : n >= 67 ? 'D+' : n >= 63 ? 'D' : n >= 60 ? 'D-' : 'F';
}

const handler = async (event) => {
  // Every call is a full gpt-4o pass over a whole paper — 10 per IP per hour.
  const g = guard(event, { name: 'grade', limit: 10, maxBytes: 1024 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  const { paper, prompt, rubric } = body;
  if (!paper || typeof paper !== 'string' || !paper.trim()) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Add your paper first.' }) };
  }
  // The Paper Grader is free: it uses none of the free study uploads. A
  // signed-in account is still needed, and there is a daily limit (5 a day on
  // the free plan) so one account can't run up the bill.
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;
  let slot = { allowed: true, owner: null };
  if (gate.user) {
    slot = await gradeSlot(gate.user, !!(gate.ent && gate.ent.isPro));
    if (!slot.allowed) {
      const msg = slot.reason === 'storage'
        ? 'We cannot check your usage right now. Please try again in a minute.'
        : (gate.ent && gate.ent.isPro
          ? 'You have graded ' + slot.limit + ' papers today. Come back tomorrow for more.'
          : 'You have graded your ' + slot.limit + ' free papers for today. Come back tomorrow, or start your free trial for more.');
      return { statusCode: 429, headers: cors, body: JSON.stringify({ error: msg, code: slot.reason === 'storage' ? 'usage_unavailable' : 'grade_daily_limit', limit: slot.limit }) };
    }
  }
  // Any failure gives today's slot back.
  const fail = async (why, status) => {
    console.error(JSON.stringify({ event: 'grade_failed', why: String(why).slice(0, 200), status: status || null }));
    await gradeRelease(slot.owner);
    return { statusCode: 502, headers: cors, body: JSON.stringify({ error: FRIENDLY, refunded: true }) };
  };

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return fail('OPENAI_API_KEY not set');
  }

  const systemMsg = `You are an expert academic paper grader with deep knowledge across all subjects. Analyze the paper thoroughly and return ONLY valid JSON (no markdown, no backticks, no extra text).

CRITICAL GRADING RULES — YOU MUST FOLLOW THESE:
1. Use the FULL grade range A+ through F. Do NOT default to B or B+.
2. Poor writing (vague thesis, weak evidence, many grammar errors, shallow thinking) MUST receive C, D, or F.
3. Average writing receives C+ to B-. Good writing receives B to B+. Only excellent writing receives A range. Exceptional, near-perfect work receives A+.
4. Each criterion score must reflect ACTUAL quality found in the paper — score low when problems exist.
5. Your scores must vary meaningfully across criteria based on what the paper actually does well or poorly.
6. If an assignment prompt or rubric is given, grade against it: follow the rubric's own criteria, weights and point scale wherever it states them, judge how well the paper does what the prompt asks, and say in the feedback where the paper misses a requirement. Still return the 5 criteria below, with feedback that refers to the rubric.
6b. If there is no assignment prompt, judge the paper on its own merits as standalone academic writing.
7. Be honest and direct — a student getting an inflated grade helps nobody.

Grade on a 0-100 scale across 5 criteria. Return this exact JSON structure:
{"overall":{"grade":"B+","score":87,"summary":"2-3 sentences summarising the overall quality and main strengths/weaknesses"},"criteria":[{"name":"Thesis & Argument","score":88,"grade":"B+","feedback":"3-4 specific sentences about how well the main argument or thesis is developed, supported, and communicated"},{"name":"Evidence & Support","score":85,"grade":"B","feedback":"3-4 sentences on use of evidence, examples, citations, or data to support claims"},{"name":"Structure & Organization","score":90,"grade":"A-","feedback":"3-4 sentences on logical flow, paragraph transitions, introduction, body, and conclusion"},{"name":"Writing Style & Grammar","score":86,"grade":"B+","feedback":"3-4 sentences on clarity, word choice, grammar, punctuation, and academic tone"},{"name":"Critical Thinking","score":82,"grade":"B","feedback":"3-4 sentences on depth of analysis, original insights, and engagement with complexity"}],"strengths":["Specific strength 1","Specific strength 2","Specific strength 3","Specific strength 4","Specific strength 5"],"improvements":["Specific actionable improvement 1","Specific actionable improvement 2","Specific actionable improvement 3","Specific actionable improvement 4","Specific actionable improvement 5"],"comments":"4-6 sentences of detailed overall commentary. Synthesise the evaluation, highlight the most important things to address, and give concrete actionable guidance the student can apply immediately."}

When a GRADING RUBRIC is given, ALSO include a "rubric" object scored on the rubric's own scale:
"rubric":{"items":[{"criterion":"name from the rubric","earned":3,"max":5,"comment":"1-2 sentences: what earned or lost points, naming any requirement the paper misses"}]}
- One item per rubric criterion, using the rubric's names and point values. If the rubric gives percentages instead of points, use max = the percentage.
- Score strictly against what the rubric asks for. A requirement the paper does not meet (for example "cite sources" with no sources) must lose most of that criterion's points.
- The overall score must equal the rubric total as a percentage.

Grade scale: 97+=A+, 93-96=A, 90-92=A-, 87-89=B+, 83-86=B, 80-82=B-, 77-79=C+, 73-76=C, 70-72=C-, 67-69=D+, 63-66=D, 60-62=D-, 0-59=F`;

  let userMsg = '';
  if (prompt && typeof prompt === 'string') userMsg += `Assignment Prompt:\n${prompt.slice(0, RUBRIC_MAX)}\n\n`;
  if (rubric && typeof rubric === 'string') userMsg += `Grading Rubric:\n${rubric.slice(0, RUBRIC_MAX)}\n\n`;
  userMsg += `Paper to grade:\n\n${paper.slice(0, PAPER_MAX)}`;

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: 'gpt-4o',
        max_tokens: 2500,
        temperature: 0.5,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemMsg },
          { role: 'user', content: userMsg },
        ],
      }),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      return fail((err.error && err.error.message) || 'OpenAI API error', response.status);
    }

    const data = await response.json();
    const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    if (!content) return fail('No content returned from OpenAI');

    let parsed;
    try { parsed = JSON.parse(content); }
    catch (e) { return fail('Failed to parse grading response'); }
    if (!parsed || !parsed.overall) return fail('Grading response missing overall grade');
    // Rubric scores: keep only sane items, and make the overall grade match them.
    if (rubric && parsed.rubric && Array.isArray(parsed.rubric.items)) {
      const items = parsed.rubric.items.map(it => ({
        criterion: String(it && it.criterion || '').slice(0, 120),
        max: Math.max(0, Number(it && it.max) || 0),
        earned: Math.max(0, Number(it && it.earned) || 0),
        comment: String(it && it.comment || '').slice(0, 600),
      })).filter(it => it.criterion && it.max > 0).map(it => Object.assign(it, { earned: Math.min(it.earned, it.max) }));
      if (items.length) {
        const total = items.reduce((a, it) => a + it.max, 0);
        const earned = items.reduce((a, it) => a + it.earned, 0);
        const pct = Math.round((earned / total) * 100);
        parsed.rubric = { items, total: Math.round(total * 10) / 10, earned: Math.round(earned * 10) / 10 };
        parsed.overall.score = pct;
        parsed.overall.grade = letterFor(pct);
      } else delete parsed.rubric;
    } else delete parsed.rubric;
    if (paper.length > PAPER_MAX) parsed.truncated = true;

    return {
      statusCode: 200,
      headers: cors,
      body: JSON.stringify(parsed),
    };
  } catch (err) {
    return fail(err && err.message);
  }
};

module.exports = { handler };
