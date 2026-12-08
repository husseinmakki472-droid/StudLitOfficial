// Texts Hussein when someone makes a StudLit account.
//
// Supabase calls this from a database trigger on auth.users (see
// tools/signup-alert.sql) with the new user's id. The body is not trusted:
// the function looks the user up with the service key, and only texts for a
// real account created in the last 10 minutes. So the worst anyone can do by
// calling this URL is repeat an alert for a genuine brand-new signup.
//
// Google signups and email signups come from different Twilio numbers, so they
// show up as two separate contacts on the phone.
//
// Env vars (set in Netlify, never in code):
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN
//   TWILIO_FROM_GOOGLE  - number Google signups are texted from
//   TWILIO_FROM_EMAIL   - number email signups are texted from
//   TWILIO_FROM         - optional fallback if only one number is set
//   ALERT_PHONE         - your mobile, e.g. +15195551234

const { admin, configured } = require('./lib/auth');

const RECENT_MS = 10 * 60 * 1000;
const seen = new Set(); // dedupe within a warm instance

function fromNumberFor(provider) {
  const fallback = process.env.TWILIO_FROM || '';
  if (provider === 'google') return process.env.TWILIO_FROM_GOOGLE || fallback;
  return process.env.TWILIO_FROM_EMAIL || fallback;
}

function messageFor(user, provider) {
  const meta = user.user_metadata || {};
  const name = meta.full_name || meta.name || '';
  const how = provider === 'google' ? 'Google' : 'email';
  return `New StudLit signup (${how}): ${name ? name + ', ' : ''}${user.email || 'no email'}`;
}

async function sendText(from, to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ From: from, To: to, Body: body }).toString(),
  });
  if (!res.ok) throw new Error(`Twilio ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'POST only' };

  let id;
  try { id = JSON.parse(event.body || '{}').id; } catch { /* fall through */ }
  if (!id || typeof id !== 'string' || id.length > 64) return { statusCode: 400, body: 'missing id' };
  if (seen.has(id)) return { statusCode: 200, body: 'already sent' };

  const missing = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'ALERT_PHONE'].filter((k) => !process.env[k]);
  if (!configured() || missing.length) {
    console.error(JSON.stringify({ event: 'signup_alert_not_configured', missing }));
    return { statusCode: 200, body: 'not configured' };
  }

  const { data, error } = await admin().auth.admin.getUserById(id);
  const user = data && data.user;
  if (error || !user) return { statusCode: 404, body: 'no such user' };
  if (Date.now() - new Date(user.created_at).getTime() > RECENT_MS) {
    return { statusCode: 200, body: 'not a new signup' };
  }

  const provider = (user.app_metadata && user.app_metadata.provider) || 'email';
  const from = fromNumberFor(provider);
  if (!from) {
    console.error(JSON.stringify({ event: 'signup_alert_no_from_number', provider }));
    return { statusCode: 200, body: 'no from number' };
  }

  seen.add(id);
  try {
    await sendText(from, process.env.ALERT_PHONE, messageFor(user, provider));
    console.log(JSON.stringify({ event: 'signup_alert_sent', provider }));
    return { statusCode: 200, body: 'sent' };
  } catch (e) {
    seen.delete(id);
    console.error(JSON.stringify({ event: 'signup_alert_failed', provider, error: e.message }));
    return { statusCode: 502, body: 'send failed' };
  }
};

exports._test = { fromNumberFor, messageFor };
