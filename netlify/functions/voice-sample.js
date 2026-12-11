// TEMPORARY: a short side-by-side voice test for the owner, so the podcast
// voices can be compared before switching. Reads the same three lines with
// the current voices (tts-1) and the newer model (gpt-4o-mini-tts) with
// instructions for a natural, conversational delivery. A few cents a call.
// Signed-in users only, 5 calls per window. Remove once the choice is made.

const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');

const LINES = [
  { speaker: 'Alex', text: "Okay, so today we're doing the nitrogen cycle, which honestly sounded boring to me at first." },
  { speaker: 'Jordan', text: "Same! But wait, it's actually kind of cool. Plants can't even use the nitrogen in the air, right?" },
  { speaker: 'Alex', text: "Exactly. Bacteria in the soil have to turn it into ammonia first. Without them, basically nothing grows." },
];
const OLD = { Alex: 'onyx', Jordan: 'nova' };
const NEW = { Alex: 'ash', Jordan: 'coral' };
const STYLE = {
  Alex: 'You are Alex, a friendly university student co-hosting a casual study podcast with your classmate Jordan. Speak naturally and conversationally, like explaining something to a friend: relaxed, warm, real enthusiasm, natural pauses and varied intonation. Not a narrator or an announcer.',
  Jordan: 'You are Jordan, a curious, upbeat university student co-hosting a casual study podcast with your classmate Alex. Sound genuinely interested and a little surprised when something clicks; natural pauses, quick reactions, conversational pacing. Not a narrator or an announcer.',
};

async function speak(model, voice, text, instructions, apiKey) {
  const body = { model, voice, input: text, response_format: 'mp3' };
  if (instructions) body.instructions = instructions;
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(model + ' ' + res.status + ' ' + (await res.text()).slice(0, 200));
  return Buffer.from(await res.arrayBuffer());
}

const handler = async (event) => {
  const g = guard(event, { name: 'voice-sample', limit: 5, maxBytes: 2 * 1024 });
  if (g.response) return g.response;
  const { headers: cors } = g;
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'Not configured' }) };
  try {
    const t0 = Date.now();
    const old = await Promise.all(LINES.map((l) => speak('tts-1', OLD[l.speaker], l.text, null, apiKey)));
    const t1 = Date.now();
    const neu = await Promise.all(LINES.map((l) => speak('gpt-4o-mini-tts', NEW[l.speaker], l.text, STYLE[l.speaker], apiKey)));
    const t2 = Date.now();
    return { statusCode: 200, headers: cors, body: JSON.stringify({
      old: Buffer.concat(old).toString('base64'),
      new: Buffer.concat(neu).toString('base64'),
      seconds: { old: (t1 - t0) / 1000, new: (t2 - t1) / 1000 },
    }) };
  } catch (e) {
    return { statusCode: 502, headers: cors, body: JSON.stringify({ error: String(e.message || e) }) };
  }
};

module.exports = { handler };
