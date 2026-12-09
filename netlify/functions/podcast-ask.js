// "Raise hand": the student pauses the podcast and asks a question; one of
// the hosts answers out loud, briefly, from the study material, and the
// podcast carries on. A short text answer plus its audio.

const { guard } = require('./lib/guard');
const { requirePlan, CHAT_UNITS } = require('./lib/auth');

const VOICES = { Alex: 'onyx', Jordan: 'nova' };

const handler = async (event) => {
  const g = guard(event, { name: 'podcast-ask', limit: 60, maxBytes: 256 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  const gate = await requirePlan(event, cors, { units: CHAT_UNITS });
  if (gate.response) return gate.response;

  const question = String(body.question || '').trim().slice(0, 600);
  if (!question) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Ask a question first.' }) };
  const host = body.host === 'Jordan' ? 'Jordan' : 'Alex';
  const material = String(body.context || '').slice(0, 30000);
  const recent = String(body.recent || '').slice(-2500);
  const apiKey = process.env.OPENAI_API_KEY;
  const fail = (status) => ({ statusCode: status, headers: cors, body: JSON.stringify({ error: 'The hosts couldn\'t answer right now. Try again in a moment.' }) });

  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: 'gpt-4o-mini', max_tokens: 300, temperature: 0.5,
        messages: [
          { role: 'system', content: 'You are ' + host + ', a host of a study podcast. A listener just raised their hand mid-episode with a question. Answer it out loud: warm, clear, 2 to 5 sentences, no lists or markdown, as if speaking. Answer from the study material; if it is not covered, say so briefly and give a short general answer. End by saying you will get back to the episode.' +
            (material ? '\n\nSTUDY MATERIAL:\n' + material : '') + (recent ? '\n\nWHAT WAS JUST SAID ON THE PODCAST:\n' + recent : '') },
          { role: 'user', content: question },
        ],
      }),
    });
    if (!r.ok) { console.error(JSON.stringify({ event: 'podcast_ask_error', status: r.status })); return fail(502); }
    const d = await r.json();
    const text = String((d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '').trim();
    if (!text) return fail(502);
    const a = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: 'tts-1', voice: VOICES[host], input: text.slice(0, 3000), response_format: 'mp3' }),
    });
    const audio = a.ok ? Buffer.from(await a.arrayBuffer()).toString('base64') : '';
    return { statusCode: 200, headers: cors, body: JSON.stringify({ host, text, audio }) };
  } catch (e) {
    console.error(JSON.stringify({ event: 'podcast_ask_failed', error: e.message }));
    return fail(500);
  }
};

module.exports = { handler };
