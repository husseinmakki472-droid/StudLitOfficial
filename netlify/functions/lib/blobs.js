// One way to open a Netlify Blobs store, for every function that needs one.
//
// These handlers use the Lambda-compatible signature (`async (event) => ...`),
// and for that signature Netlify does not configure Blobs automatically: it
// attaches short-lived credentials to each request as `event.blobs`, and they
// only take effect once `connectLambda(event)` reads them in. Nothing called
// it, so Blobs failed with "not configured", and the fix at the time was a
// personal access token in NETLIFY_TOKEN. That token later expired and every
// read came back 401 — usage checks, generation progress, results, all of it.
//
// Per-request credentials cannot expire between requests and only reach this
// site's stores. A personal access token reaches the whole Netlify account.

const { getStore, connectLambda } = require('@netlify/blobs');

/** Call at the top of every handler that touches Blobs. Safe to call twice. */
function connectBlobs(event) {
  if (!event || !event.blobs) return false;
  try {
    connectLambda(event);
    return true;
  } catch (e) {
    console.error('blobs_connect_failed', e.message);
    return false;
  }
}

function hasRuntimeContext() {
  return Boolean(globalThis.netlifyBlobsContext || process.env.NETLIFY_BLOBS_CONTEXT);
}

/**
 * The runtime's own credentials win whenever they are present. The token
 * fallback is kept only for a run with no runtime context at all — a script,
 * or an old local setup — and is never preferred over the request's own.
 */
function blobStore(name) {
  if (hasRuntimeContext()) return getStore({ name });
  const siteID = process.env.SITE_ID;
  const token = process.env.NETLIFY_TOKEN;
  if (siteID && token) return getStore({ name, siteID, token });
  return getStore({ name });
}

module.exports = { connectBlobs, blobStore };
