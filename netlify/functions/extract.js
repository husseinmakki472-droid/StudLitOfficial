const { guard } = require('./lib/guard');
const { requirePlan } = require('./lib/auth');

// Word HTML → plain text that keeps the document's shape: headings marked,
// list items bulleted, table cells separated so each row stays one line.
function htmlToStudyText(html) {
  const dec = t => t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return dec(String(html)
    // Word wraps every table cell in its own paragraph; flatten those first
    // so a row stays one line.
    .replace(/<(td|th)([^>]*)>([\s\S]*?)<\/\1>/gi, (m, tag, attrs, inner) => '<' + tag + '>' + inner.replace(/<\/?p[^>]*>/gi, ' ').replace(/\s+/g, ' ').trim() + '</' + tag + '>')
    .replace(/<h([1-6])[^>]*>/gi, (m, n) => '\n\n' + '#'.repeat(Number(n)) + ' ')
    .replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>\s*<(td|th)[^>]*>/gi, ' | ')
    .replace(/<tr[^>]*>/gi, '\n')
    .replace(/<(p|div|br|table|ul|ol)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const handler = async (event) => {
  // No model calls here, but PDF/DOCX parsing is CPU-bound and takes a raw
  // file — worth bounding. Uploads arrive one file per request.
  const g = guard(event, { name: 'extract', limit: 60, maxBytes: 6 * 1024 * 1024 });
  if (g.response) return g.response;
  const { headers: cors, body } = g;
  // Signed-in only, but free of charge: parsing costs CPU, not model tokens,
  // and billing someone for an upload they have not generated from yet would
  // make the quota feel arbitrary.
  const gate = await requirePlan(event, cors, { charge: false });
  if (gate.response) return gate.response;

  const { name, mimeType, data } = body;
  if (!data) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'No file data provided' }) };

  const buf = Buffer.from(data, 'base64');
  const lname = (name || '').toLowerCase();
  const isPdf = mimeType === 'application/pdf' || lname.endsWith('.pdf');
  const isDocx = lname.endsWith('.docx') || (mimeType && mimeType.includes('wordprocessingml'));

  try {
    if (isPdf) {
      // Each page keeps its number, so generated material can cite it and the
      // coverage report can say which pages were read. Pages with almost no
      // text are reported back: on slides those are usually diagrams or
      // scans, which text extraction cannot see.
      const pdfParse = require('pdf-parse');
      const lowTextPages = [];
      let pageNo = 0;
      const result = await pdfParse(buf, {
        pagerender: async function (pageData) {
          const n = ++pageNo;
          const tc = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
          let lastY, text = '';
          for (const item of tc.items) {
            text += (lastY === item.transform[5] || lastY === undefined) ? item.str : '\n' + item.str;
            lastY = item.transform[5];
          }
          if (text.replace(/\s+/g, '').length < 40) lowTextPages.push(n);
          return '[Page ' + n + ']\n' + text.trim();
        },
      });
      const text = (result.text || '').trim();
      const pageCount = result.numpages || pageNo;
      const hasWords = text.replace(/\[Page \d+\]/g, '').trim().length > 0;
      return { statusCode: 200, headers: cors, body: JSON.stringify({ text: hasWords ? text : '', pageCount, lowTextPages }) };
    }
    if (isDocx) {
      // Headings, lists and tables survive as structure rather than being
      // flattened into one run of text.
      const mammoth = require('mammoth');
      const html = await mammoth.convertToHtml({ buffer: buf });
      let text = htmlToStudyText(html.value || '');
      if (!text) text = ((await mammoth.extractRawText({ buffer: buf })).value || '').trim();
      return { statusCode: 200, headers: cors, body: JSON.stringify({ text }) };
    }
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Unsupported file type' }) };
  } catch (err) {
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: err.message }) };
  }
};

module.exports = { handler, htmlToStudyText };
