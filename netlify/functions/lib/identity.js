// Anti-abuse: one set of free generations and one free trial per person, not
// per account. Backed by public.sl_identity (tools/identity.sql). Every lookup
// fails open to the account's own id: a database hiccup must never lock a
// real student out.

const { createClient } = require('@supabase/supabase-js');

let _db = null;
function db() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  if (!_db) _db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  return _db;
}

/** Same inbox, same key: lowercased, "+anything" dropped, and for Gmail the dots too. */
function normEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  let local = e.slice(0, at), domain = e.slice(at + 1);
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local + '@' + domain;
}

// Throwaway inbox services. Not exhaustive; it stops the casual version.
const DISPOSABLE = new Set(('10minutemail.com 10minutemail.net 20minutemail.com 33mail.com maildrop.cc mailinator.com mailinator.net mailinator2.com ' +
  'guerrillamail.com guerrillamail.net guerrillamail.org guerrillamail.biz guerrillamail.de guerrillamailblock.com sharklasers.com grr.la pokemail.net spam4.me ' +
  'temp-mail.org temp-mail.io tempmail.com tempmail.net tempmail.dev tempmailo.com tempmail.plus tempmailaddress.com tempinbox.com tempr.email ' +
  'throwawaymail.com trashmail.com trashmail.de trashmail.net trash-mail.com yopmail.com yopmail.net yopmail.fr cool.fr.nf jetable.org ' +
  'dispostable.com getnada.com nada.email getairmail.com fakeinbox.com fakemail.net emailondeck.com mohmal.com mintemail.com mytemp.email ' +
  'mailnesia.com mailcatch.com mail-temp.com mailpoof.com moakt.com burnermail.io 1secmail.com 1secmail.net 1secmail.org esiix.com wwjmp.com ' +
  'tmpmail.org tmpmail.net tmails.net emailfake.com email-fake.com fakemailgenerator.com inboxkitten.com harakirimail.com discard.email ' +
  'spamgourmet.com mailexpire.com incognitomail.org anonbox.net spambox.us deadaddress.com mvrht.net linshiyouxiang.net ' +
  'minuteinbox.com luxusmail.org tempail.com emltmp.com tmpbox.net etranquil.com zetmail.com vomoto.com dropmail.me emailtemporanea.com ' +
  'temporary-mail.net mailtemp.net instant-email.org gufum.com cyclic.app txcct.com').split(/\s+/).filter(Boolean));

function isDisposable(email) {
  const e = String(email || '').toLowerCase();
  const domain = e.slice(e.lastIndexOf('@') + 1);
  if (!domain) return false;
  const parts = domain.split('.');
  for (let i = 0; i < parts.length - 1; i++) if (DISPOSABLE.has(parts.slice(i).join('.'))) return true;
  return false;
}

async function claim(kind, value, userId) {
  const d = db(); if (!d || !value || !userId) return userId;
  const { data, error } = await d.rpc('sl_claim', { p_kind: kind, p_value: value, p_user: userId });
  if (error) throw error;
  return data || userId;
}

const _owner = new Map();
/** Called with the signed-in user: links this account to the first account with its email. */
async function registerUser(user) {
  if (!user || !user.id || !user.email) return user && user.id;
  if (_owner.has(user.id)) return _owner.get(user.id);
  try {
    const owner = await claim('email', normEmail(user.email), user.id);
    await claim('uid', user.id, owner);
    _owner.set(user.id, owner);
    return owner;
  } catch (e) {
    console.error(JSON.stringify({ event: 'identity_failed', where: 'register', error: String(e && e.message).slice(0, 160) }));
    return user.id;
  }
}

/** Whose free-generation counter this account uses. */
async function usageOwner(userId) {
  if (_owner.has(userId)) return _owner.get(userId);
  const d = db(); if (!d) return userId;
  try {
    const { data, error } = await d.from('sl_identity').select('user_id').eq('kind', 'uid').eq('value', userId).maybeSingle();
    if (error) throw error;
    const owner = (data && data.user_id) || userId;
    _owner.set(userId, owner);
    return owner;
  } catch (e) { return userId; }
}

/** True when another account with the same email already had the free trial. */
async function trialUsedByEmail(user) {
  const d = db(); if (!d || !user || !user.email) return false;
  try {
    const { data, error } = await d.from('sl_identity').select('user_id').eq('kind', 'trial_email').eq('value', normEmail(user.email)).maybeSingle();
    if (error) throw error;
    return !!(data && data.user_id && data.user_id !== user.id);
  } catch (e) { return false; }
}

/**
 * Records a started trial. Returns true when this card already had a trial on
 * a different account (the caller then ends the trial so billing starts now).
 */
async function recordTrial(userId, email, cardFingerprint) {
  try {
    if (email) await claim('trial_email', normEmail(email), userId);
    if (!cardFingerprint) return false;
    const owner = await claim('trial_card', cardFingerprint, userId);
    return owner !== userId;
  } catch (e) {
    console.error(JSON.stringify({ event: 'identity_failed', where: 'trial', error: String(e && e.message).slice(0, 160) }));
    return false;
  }
}

module.exports = { normEmail, isDisposable, registerUser, usageOwner, trialUsedByEmail, recordTrial, DISPOSABLE };
