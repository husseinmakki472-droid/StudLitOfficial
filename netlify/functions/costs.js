// Owner-only: what StudLit's AI features cost over the last 30 days, for the
// "Costs" row in Settings. Only accounts listed in ADMIN_EMAILS (comma-
// separated, set in Netlify) can read it; everyone else gets 404.

const { guard } = require('./lib/guard');
const { getUser, configured } = require('./lib/auth');
const { costSummary } = require('./lib/costlog');

function isAdmin(user) {
  const list = String(process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  const email = String(user && user.email || '').toLowerCase();
  return !!email && list.includes(email) && !!(user.email_confirmed_at || user.confirmed_at);
}

const handler = async (event) => {
  const g = guard(event, { name: 'costs', limit: 30, maxBytes: 4 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  const notFound = { statusCode: 404, headers: cors, body: JSON.stringify({ error: 'Not found' }) };
  if (!configured()) return notFound;
  const user = await getUser(event);
  if (!user || !isAdmin(user)) return notFound;
  try {
    const summary = await costSummary(Number(body && body.days) || 30);
    return { statusCode: 200, headers: cors, body: JSON.stringify(summary) };
  } catch (e) {
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'Couldn\'t read costs right now.' }) };
  }
};

module.exports = { handler, isAdmin };
