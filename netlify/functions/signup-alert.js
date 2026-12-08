// Messages Hussein when someone makes a StudLit account.
//
// Supabase calls this from a database trigger on auth.users (see
// tools/signup-alert.sql) with the new user's id. The body is not trusted:
// the function looks the user up with the service key, and only alerts for a
// real account created in the last 10 minutes. So the worst anyone can do by
// calling this URL is repeat an alert for a genuine brand-new signup.
//
// The alert arrives in Telegram. Google signups and email signups come from two
// different bots, so they show up as two separate chats ("contacts").
//
// Env vars (set in Netlify, never in code):
//   TELEGRAM_BOT_TOKEN_GOOGLE - bot that reports Google signups
//   TELEGRAM_BOT_TOKEN_EMAIL  - bot that reports email signups
//   TELEGRAM_BOT_TOKEN        - optional fallback if only one bot is set
//   TELEGRAM_CHAT_ID          - your Telegram user id (same for both bots)

const { admin, configured } = require('./lib/auth');

const RECENT_MS = 10 * 60 * 1000;
const seen = new Set(); // dedupe within a warm instance

// Pasted tokens often pick up spaces, line breaks or a stray "bot" prefix.
// Pull out just the "<digits>:<letters>" part so a messy paste still works.
function cleanToken(raw) {
  const m = String(raw || '').match(/\d{5,}:[A-Za-z0-9_-]{20,}/);
  return m ? m[0] : String(raw || '').trim();
}

function botTokenFor(provider) {
  const fallback = process.env.TELEGRAM_BOT_TOKEN || '';
  if (provider === 'google') return cleanToken(process.env.TELEGRAM_BOT_TOKEN_GOOGLE || fallback);
  return cleanToken(process.env.TELEGRAM_BOT_TOKEN_EMAIL || fallback);
}

function messageFor(user, provider) {
  const meta = user.user_metadata || {};
  const name = meta.full_name || meta.name || '';
  const how = provider === 'google' ? 'Google' : 'email';
  return `New StudLit signup (${how}): ${name ? name + ', ' : ''}${user.email || 'no email'}`;
}

async function sendTelegram(token, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: String(chatId).trim(), text, disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error(`Telegram ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'POST only' };

  let id;
  try { id = JSON.parse(event.body || '{}').id; } catch { /* fall through */ }
  if (!id || typeof id !== 'string' || id.length > 64) return { statusCode: 400, body: 'missing id' };
  if (seen.has(id)) return { statusCode: 200, body: 'already sent' };

  const missing = ['TELEGRAM_CHAT_ID'].filter((k) => !process.env[k]);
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
  const token = botTokenFor(provider);
  if (!token) {
    console.error(JSON.stringify({ event: 'signup_alert_no_bot_token', provider }));
    return { statusCode: 200, body: 'no bot token' };
  }

  seen.add(id);
  try {
    await sendTelegram(token, process.env.TELEGRAM_CHAT_ID, messageFor(user, provider));
    console.log(JSON.stringify({ event: 'signup_alert_sent', provider }));
    return { statusCode: 200, body: 'sent' };
  } catch (e) {
    seen.delete(id);
    console.error(JSON.stringify({ event: 'signup_alert_failed', provider, error: e.message }));
    return { statusCode: 502, body: 'send failed' };
  }
};

exports._test = { botTokenFor, messageFor, cleanToken };
