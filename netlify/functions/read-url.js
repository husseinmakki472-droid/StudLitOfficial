// Reads a link a student pastes so it can be studied like an upload:
// a web page becomes its article text, a YouTube video its captions, a PDF
// link its pages. Before this, the link itself was sent as the "material",
// so nothing in the set came from it.
//
// Safety: signed-in users only; only http(s) on the normal ports; every
// address (including each redirect) must resolve to a public IP, so the
// function can't be used to reach the server's own network; time and size
// limits on every download.

const dns = require('dns').promises;
const net = require('net');
const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');
const { htmlToStudyText } = require('./extract');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TEXT = 150000;
const TIMEOUT_MS = 12000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224 || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  const v = ip.toLowerCase();
  if (v === '::1' || v === '::' || v.startsWith('fe80') || v.startsWith('fc') || v.startsWith('fd')) return true;
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? isPrivateIp(mapped[1]) : false;
}

async function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { throw codeErr('bad_url'); }
  if (!/^https?:$/.test(u.protocol)) throw codeErr('bad_url');
  if (u.port && !['80', '443'].includes(u.port)) throw codeErr('bad_url');
  if (u.username || u.password) throw codeErr('bad_url');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) throw codeErr('bad_url');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => { throw codeErr('not_found'); });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw codeErr('bad_url');
  return u;
}

function codeErr(code) { const e = new Error(code); e.code = code; return e; }

// Fetch with redirects followed by hand, so each hop is checked again.
async function safeFetch(rawUrl, opts) {
  let url = await checkUrl(rawUrl);
  for (let hop = 0; hop < 5; hop++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url.href, Object.assign({ redirect: 'manual', signal: ctrl.signal }, opts, {
        headers: Object.assign({ 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, (opts && opts.headers) || {}),
      }));
    } catch (e) { clearTimeout(t); const x = codeErr(e.name === 'AbortError' ? 'timeout' : 'unreachable'); x.detail = String((e.cause && e.cause.code) || e.message || '').slice(0, 80); throw x; }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      clearTimeout(t);
      url = await checkUrl(new URL(res.headers.get('location'), url).href);
      continue;
    }
    if (!res.ok) { clearTimeout(t); const e = codeErr(res.status === 401 || res.status === 403 ? 'blocked' : res.status === 404 ? 'not_found' : 'unreachable'); e.detail = 'HTTP ' + res.status; throw e; }
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) { clearTimeout(t); throw codeErr('too_big'); }
    const reader = res.body.getReader();
    const chunks = []; let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BYTES) { ctrl.abort(); throw codeErr('too_big'); }
        chunks.push(value);
      }
    } catch (e) { clearTimeout(t); throw e.code ? e : codeErr('timeout'); }
    clearTimeout(t);
    return { url, type: (res.headers.get('content-type') || '').toLowerCase(), buf: Buffer.concat(chunks) };
  }
  const e = codeErr('unreachable'); e.detail = 'too many redirects'; throw e;
}

const decode = t => String(t || '')
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");

// Study material is cited by page, so long text is cut into "pages" of about
// 2,500 characters at paragraph breaks.
function toPages(text, labelFor) {
  // Paragraphs, or lines when the text has no blank lines; a line longer
  // than a page is cut at sentence ends.
  let paras = String(text).split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  if (paras.some(p => p.length > 2500)) paras = paras.flatMap(p => p.length > 2500 ? p.split('\n') : [p]).map(p => p.trim()).filter(Boolean);
  paras = paras.flatMap(p => p.length <= 2500 ? [p] : (p.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [p]).reduce((acc, x) => {
    if (acc.length && (acc[acc.length - 1] + x).length <= 2500) acc[acc.length - 1] += x; else acc.push(x); return acc;
  }, []));
  const pages = []; let cur = '';
  for (const p of paras) {
    if (cur && (cur.length + p.length) > 2500) { pages.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + p;
  }
  if (cur) pages.push(cur);
  return pages.map((p, i) => '[Page ' + (i + 1) + ']\n' + (labelFor ? labelFor(i, p) : '') + p).join('\n\n');
}

// Main text of an article page: drop the parts that are never the article,
// then prefer <article> or <main> when the page marks one.
function articleText(html) {
  let h = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|template|canvas|form|button|select)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, '');
  const pick = tag => { const m = h.match(new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'gi')); return m ? m.join('\n') : ''; };
  const body = pick('article') || pick('main') || (h.match(/<body\b[^>]*>([\s\S]*)<\/body>/i) || [, h])[1];
  let lines = decode(htmlToStudyText(body)).split('\n').map(l => l.replace(/\[(?:edit|\d{1,3}|citation needed|note \d+)\]/gi, '').replace(/\s{2,}/g, ' ').trim());
  // Everything after "References", "See also" and the like is lists of
  // sources and links, not material to study.
  const endAt = lines.findIndex((l, i) => i > 5 && /^#{1,3}\s*(references|see also|external links|notes|further reading|sources|bibliography|citations|footnotes)\s*$/i.test(l));
  if (endAt > 0) lines = lines.slice(0, endAt);
  return lines
    // Short lines left over from menus and share buttons.
    .filter((l, i, a) => l.length > 2 && l !== a[i - 1] && !/^(share|tweet|subscribe|sign in|log in|cookie|accept|advertisement|related|read more|menu|jump to content|from wikipedia, the free encyclopedia)\b/i.test(l))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function titleOf(html) {
  const og = String(html).match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) || String(html).match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title/i);
  const t = og ? og[1] : (String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [, ''])[1];
  return decode(t).replace(/\s+/g, ' ').trim().slice(0, 140);
}

function youtubeId(u) {
  const h = u.hostname.replace(/^www\.|^m\./, '');
  if (h === 'youtu.be') return u.pathname.slice(1).split('/')[0];
  if (h === 'youtube.com' || h === 'music.youtube.com') {
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{6,})/);
    if (m) return m[1];
  }
  return null;
}

const clock = s => { s = Math.floor(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

// YouTube serves servers a stripped watch page, and its web caption links
// need a browser token. The Android app's player API returns caption tracks
// that download without one. The key below is YouTube's public app key,
// built into every copy of the app; it is not a StudLit secret.
// Several of YouTube's own app clients are tried in turn: when one is asked
// to "confirm you're not a bot" another often is not.
const YT_CLIENTS = [
  { name: 'ANDROID', id: '3', version: '20.10.38', ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip', extra: { androidSdkVersion: 34 } },
  { name: 'IOS', id: '5', version: '20.10.4', ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)', extra: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' } },
];
async function youtubeTracksViaApp(id) {
  let last = null;
  for (const c of YT_CLIENTS) {
    try {
      const res = await safeFetch('https://www.youtube.com/youtubei/v1/player?key=AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w&prettyPrint=false', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': c.ua, 'X-YouTube-Client-Name': c.id, 'X-YouTube-Client-Version': c.version },
        body: JSON.stringify(Object.assign({ videoId: id, context: { client: Object.assign({ clientName: c.name, clientVersion: c.version, hl: 'en', gl: 'US' }, c.extra) }, contentCheckOk: true, racyCheckOk: true }, c.thirdParty ? { context: { client: Object.assign({ clientName: c.name, clientVersion: c.version, hl: 'en', gl: 'US' }, c.extra), thirdParty: c.thirdParty } } : {})),
      });
      const j = JSON.parse(page_text(res));
      const ps = j.playabilityStatus || {};
      const tracks = (((j.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks) || [];
      if (tracks.length) return { title: ((j.videoDetails || {}).title) || '', tracks };
      if (ps.status && ps.status !== 'OK') {
        const why = String(ps.reason || '') + ' ' + JSON.stringify(ps.errorScreen || '').slice(0, 300);
        // A client YouTube has retired says "no longer supported": try the next.
        if (/no longer supported/i.test(why)) { last = last || codeErr('yt_blocked'); continue; }
        last = codeErr(/bot/i.test(why) ? 'yt_blocked' : /private|age|inappropriate|sign in/i.test(why) ? 'yt_private' : 'yt_unavailable');
        last.detail = c.name + ': ' + ps.status + (ps.reason ? ' ' + String(ps.reason).slice(0, 80) : '');
        if (last.code === 'yt_private' || last.code === 'yt_unavailable') throw last;
        continue;
      }
      last = codeErr('no_captions'); last.detail = c.name + ': no tracks';
    } catch (e) { if (e.code === 'yt_private' || e.code === 'yt_unavailable') throw e; last = e; }
  }
  throw last || codeErr('no_captions');
}
function page_text(res) { return res.buf.toString('utf8'); }

async function readYoutube(id) {
  if (!/^[\w-]{6,20}$/.test(id)) throw codeErr('bad_url');
  let viaApp = null;
  let appErr = null;
  try { viaApp = await youtubeTracksViaApp(id); } catch (e) { if (e.code === 'yt_private' || e.code === 'yt_unavailable') throw e; appErr = e; }
  if (viaApp && viaApp.tracks.length) return captionsToLesson(viaApp.title, viaApp.tracks);
  const page = await safeFetch('https://www.youtube.com/watch?v=' + id + '&hl=en', { headers: { Cookie: 'CONSENT=YES+1; SOCS=CAI' } });
  const html = page.buf.toString('utf8');
  const title = decode((html.match(/"title":"((?:[^"\\]|\\.)*)","lengthSeconds"/) || [, ''])[1].replace(/\\u0026/g, '&').replace(/\\"/g, '"')) || titleOf(html).replace(/ - YouTube$/, '');
  const m = html.match(/"captionTracks":(\[.*?\])\s*,\s*"audioTracks"/) || html.match(/"captionTracks":(\[.*?\])/);
  if (!m) throw (appErr && appErr.code === 'yt_blocked') ? appErr : codeErr('no_captions');
  let tracks;
  try { tracks = JSON.parse(m[1].replace(/\\u0026/g, '&')); } catch (e) { throw codeErr('no_captions'); }
  if (!Array.isArray(tracks) || !tracks.length) throw codeErr('no_captions');
  return captionsToLesson(title || (viaApp && viaApp.title), tracks);
}

async function captionsToLesson(title, tracks) {
  // Prefer English, then a human-made track over auto-captions.
  const score = t => (/^en/.test(t.languageCode || '') ? 0 : 2) + (t.kind === 'asr' ? 1 : 0);
  const track = tracks.slice().sort((a, b) => score(a) - score(b))[0];
  const cap = await safeFetch(track.baseUrl.replace(/&fmt=[^&]*/, '') + '&fmt=json3');
  let lines = [];
  try {
    const j = JSON.parse(cap.buf.toString('utf8'));
    lines = (j.events || []).filter(e => e.segs).map(e => ({ t: (e.tStartMs || 0) / 1000, s: e.segs.map(x => x.utf8 || '').join('').replace(/\s+/g, ' ').trim() })).filter(x => x.s);
  } catch (e) {
    // Older XML format.
    const xml = cap.buf.toString('utf8');
    lines = Array.from(xml.matchAll(/<text start="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)).map(x => ({ t: Number(x[1]), s: decode(decode(x[2])).replace(/\s+/g, ' ').trim() })).filter(x => x.s);
  }
  if (!lines.length) throw codeErr('no_captions');
  // About a minute of speech per paragraph, so each "page" can say where in
  // the video it is.
  const paras = []; let cur = null;
  for (const l of lines) {
    if (!cur || l.t - cur.t >= 60) { cur = { t: l.t, s: [] }; paras.push(cur); }
    cur.s.push(l.s);
  }
  const text = paras.map(p => '(' + clock(p.t) + ') ' + p.s.join(' ')).join('\n\n');
  return { kind: 'youtube', title: title || 'YouTube video', text: toPages(text.slice(0, MAX_TEXT)), auto: track.kind === 'asr' };
}

async function readPdf(buf) {
  const pdfParse = require('pdf-parse');
  let pageNo = 0;
  const result = await pdfParse(buf, {
    pagerender: async function (pageData) {
      const n = ++pageNo;
      const tc = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
      let lastY, text = '';
      for (const item of tc.items) { text += (lastY === item.transform[5] || lastY === undefined) ? item.str : '\n' + item.str; lastY = item.transform[5]; }
      return '[Page ' + n + ']\n' + text.trim();
    },
  });
  const text = (result.text || '').trim();
  if (!text.replace(/\[Page \d+\]/g, '').trim()) throw codeErr('no_text');
  return { text: text.slice(0, MAX_TEXT), pageCount: result.numpages || pageNo };
}

async function readUrl(raw) {
  const u = await checkUrl(raw);
  const yt = youtubeId(u);
  if (yt) return readYoutube(yt);
  const page = await safeFetch(u.href);
  const name = decodeURIComponent(page.url.pathname.split('/').pop() || page.url.hostname);
  if (page.type.includes('pdf') || /\.pdf$/i.test(page.url.pathname)) {
    let r;
    try { r = await readPdf(page.buf); } catch (e) { if (e.code) throw e; const x = codeErr('bad_pdf'); x.detail = String(e.message || '').slice(0, 80); throw x; }
    return { kind: 'pdf', title: name, text: r.text, pageCount: r.pageCount };
  }
  if (page.type.includes('text/plain')) {
    const t = page.buf.toString('utf8').trim();
    if (t.length < 200) throw codeErr('no_text');
    return { kind: 'web', title: name, text: toPages(t.slice(0, MAX_TEXT)) };
  }
  if (!page.type.includes('html') && page.type) throw codeErr('unsupported');
  const html = page.buf.toString('utf8');
  const text = articleText(html);
  // Under ~300 characters is a page that builds itself with JavaScript or
  // sits behind a login: there is nothing to study in what came back.
  if (text.replace(/\s+/g, ' ').length < 300) throw codeErr('no_text');
  return { kind: 'web', title: titleOf(html) || page.url.hostname, text: toPages(text.slice(0, MAX_TEXT)) };
}

const MESSAGES = {
  bad_url: 'That link can\'t be opened. Check it starts with https://.',
  not_found: 'That page couldn\'t be found. Check the link.',
  blocked: 'That site doesn\'t let other apps read it (it may need a login). Download the page or file and upload it instead.',
  unreachable: 'That site didn\'t respond. Try again, or upload the file instead.',
  timeout: 'That site took too long to respond. Try again, or upload the file instead.',
  too_big: 'That file is too big to read from a link (8 MB max). Download it and upload it instead.',
  no_text: 'No readable text was found on that page. It may need a login or build itself with code. Copy the text and paste it instead.',
  no_captions: 'That video has no captions to study from. Paste a transcript instead.',
  bad_pdf: 'That PDF couldn\'t be read. Download it and upload it instead.',
  unsupported: 'That kind of link isn\'t supported yet. Links to web pages, PDFs and YouTube videos work.',
  yt_blocked: 'YouTube isn\'t letting StudLit read this video automatically right now. On the video, click "…more" under the title, then "Show transcript", copy it and paste it here instead.',
  yt_private: 'That video needs a sign-in (it may be private or age-restricted), so it can\'t be read. Paste a transcript instead.',
  yt_unavailable: 'That video isn\'t available to read. Check the link, or paste a transcript instead.',
};

const handler = async (event) => {
  const g = guard(event, { name: 'read-url', limit: 30, maxBytes: 8 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;
  try {
    const r = await readUrl(body && body.url);
    return { statusCode: 200, headers: cors, body: JSON.stringify(r) };
  } catch (e) {
    const code = e.code && MESSAGES[e.code] ? e.code : 'unreachable';
    console.warn('read-url failed', code, e.detail || e.message);
    return { statusCode: 422, headers: cors, body: JSON.stringify({ error: MESSAGES[code], code, detail: e.detail || undefined }) };
  }
};

module.exports = { handler, readUrl, readPdf, articleText, titleOf, youtubeId, isPrivateIp, checkUrl, toPages };
