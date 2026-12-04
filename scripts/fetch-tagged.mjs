#!/usr/bin/env node
/**
 * Fetches posts that tag your Instagram account, mirrors their images into
 * ./media, and writes ./feed.json for the Shopify section to read.
 *
 * Two things this handles that a naive version wouldn't:
 *
 * 1. Instagram's media_url values are signed CDN links that expire, so we keep
 *    our own copy of every image rather than caching a link that will 404.
 * 2. The feed is CUMULATIVE. Instagram's /tags edge only returns a recent
 *    window, but a post you approved a year ago must keep working. Once a post
 *    is known it stays in feed.json and keeps its mirrored image forever.
 *
 * Env:
 *   IG_TOKEN       (required) long-lived Instagram access token
 *   IG_USER_ID     (required) your Instagram user id
 *   GRAPH_HOST     graph.instagram.com (default) | graph.facebook.com
 *   GRAPH_VERSION  default v21.0
 *   IG_FULL_SYNC   "1" to walk the entire history instead of stopping early
 */

import { writeFile, readFile, mkdir, readdir, unlink, stat } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import {
  TokenError,
  cleanSecret,
  describeTokenFailure,
  hostForTokenKind,
  tokenKind,
  tokenShapeError,
} from './ig-token.mjs';

const cleanedToken = cleanSecret(process.env.IG_TOKEN);
const cleanedUser = cleanSecret(process.env.IG_USER_ID);
const cleanedHost = cleanSecret(process.env.GRAPH_HOST || '');

const TOKEN = cleanedToken.value;
const USER_ID = cleanedUser.value;
const HOST = cleanedHost.value || 'graph.instagram.com';
const VERSION = (process.env.GRAPH_VERSION || 'v21.0').trim();
const FULL_SYNC = process.env.IG_FULL_SYNC === '1';

class TransientError extends Error {}

const PAGE_SIZE = 1;
const MAX_PAGES = 2100;

// Small pause between page requests, and backoff/retry on transient errors,
// so a burst of many small requests doesn't trip Meta's rate limiting.
const PAGE_DELAY_MS = 1500;
const MAX_ATTEMPTS = 10;

const TRANSIENT_CODES = new Set([1, 2, 4, 17, 32, 341]);

const ROOT = path.resolve(process.cwd());
const MEDIA_DIR = path.join(ROOT, 'media');
const FEED_PATH = path.join(ROOT, 'feed.json');

const FIELDS = [
  'id',
  'media_type',
  'media_url',
  'permalink',
  'thumbnail_url',
  'caption',
  'username',
  'timestamp',
  'children{media_url,thumbnail_url,media_type}',
].join(',');

function redact(text) {
  let out = String(text ?? '');
  const raw = process.env.IG_TOKEN;
  if (TOKEN) out = out.split(TOKEN).join('[token]');
  if (raw && raw !== TOKEN) out = out.split(raw).join('[token]');
  return out;
}

/** Expose a result to the workflow: ok | transient | needs-human. */
function setOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) {
    try {
      appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
    } catch {
      /* the log line is enough when the output file cannot be written */
    }
  }
}

/** Something only a human can fix (bad/expired/dead token, missing secret). Exit code 2. */
function die(msg) {
  console.error(`\n✗ ${redact(msg)}\n`);
  setOutput('result', 'needs-human');
  setOutput('reason', redact(msg).replace(/\s+/g, ' ').slice(0, 400));
  process.exit(2);
}

/** Meta/network trouble that should clear on its own. Keep the last good feed, stay green. */
function softFail(msg) {
  console.log(`::warning::Transient failure, keeping the last good feed.json. ${redact(msg)}`);
  setOutput('result', 'transient');
  setOutput('reason', redact(msg).replace(/\s+/g, ' ').slice(0, 400));
  process.exit(0);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (cleanedToken.missing) die('IG_TOKEN is not set. Add it as a repository secret.');
if (cleanedUser.missing) die('IG_USER_ID is not set. Add it as a repository secret.');
const tokenShape = tokenShapeError(TOKEN);
if (tokenShape) die(tokenShape);
if (!USER_ID) die('IG_USER_ID is empty after removing whitespace and quotes. Re-save the numeric user id.');
if (HOST !== 'graph.instagram.com' && HOST !== 'graph.facebook.com') {
  die(`GRAPH_HOST must be graph.instagram.com or graph.facebook.com. Got "${HOST}".`);
}
const TOKEN_KIND = tokenKind(TOKEN);

/** Pull the shortcode out of a permalink: .../p/ABC123/ -> ABC123 */
function shortcode(permalink, fallback) {
  const m = String(permalink || '').match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : String(fallback);
}

/** Best available still image, accounting for videos and carousel albums. */
function pickImage(post) {
  if (post.media_type === 'VIDEO') return post.thumbnail_url || post.media_url;
  if (post.media_url) return post.media_url;
  const child = post.children?.data?.[0];
  if (child) return child.media_type === 'VIDEO' ? child.thumbnail_url : child.media_url;
  return null;
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Instagram Login tokens (IG…) are refreshed on graph.instagram.com.
 * Facebook Login tokens (EAA…) do not use that endpoint: page tokens do not
 * expire, and user tokens can only be extended with the app secret.
 * Refresh follows the token prefix, not GRAPH_HOST.
 */
async function refreshToken() {
  if (TOKEN_KIND !== 'instagram-login') {
    if (TOKEN_KIND === 'facebook-login') {
      console.log('· Facebook Login token (EAA…). Not calling ig_refresh_token; that only refreshes Instagram Login tokens (IG…).');
      console.log('· Page tokens do not expire. User tokens last about 60 days and can only be extended with the Meta app id and app secret (fb_exchange_token), which this workflow does not have.');
    } else if (TOKEN_KIND === 'facebook-app') {
      console.log('· App token detected. App tokens are not refreshed here and cannot read tagged media. Use an Instagram Login token or a Facebook user/page token.');
    } else {
      console.log('· Token prefix is neither IG (Instagram Login) nor EAA (Facebook Login), so it was not refreshed.');
    }
    const expected = hostForTokenKind(TOKEN_KIND);
    if (expected && expected !== HOST) {
      console.log(`· GRAPH_HOST is ${HOST}, which does not match this token type. Tagged reads for it belong on ${expected}.`);
    }
    return;
  }

  console.log('· Instagram Login token. Refreshing via graph.instagram.com ig_refresh_token.');
  try {
    const url = new URL('https://graph.instagram.com/refresh_access_token');
    url.searchParams.set('grant_type', 'ig_refresh_token');
    url.searchParams.set('access_token', TOKEN);
    const res = await fetch(url);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      const problem = describeTokenFailure(body?.error || {});
      if (problem) throw new TokenError(problem.kind, `Token refresh: ${problem.text}`);
      console.log(`· Instagram token refresh failed (non-fatal): ${redact(body?.error?.message || res.status)}. Continuing with the current token.`);
      return;
    }
    const days = Math.round((body.expires_in || 0) / 86400);
    console.log(`· Instagram Login token refreshed, about ${days} days of life reported.`);
    if (body.access_token !== TOKEN) {
      console.log('· Meta issued a different token string. It is not printed here, and this job cannot update the IG_TOKEN secret, so the stored secret is unchanged and keeps its original expiry.');
    }
  } catch (e) {
    if (e instanceof TokenError) throw e;
    console.log(`· Instagram token refresh failed (non-fatal): ${redact(e.message)}`);
  }
}

/**
 * Walks the /tags edge. Stops early once a whole page is already known, since
 * routine runs only need the new arrivals — unless IG_FULL_SYNC forces a full
 * walk (used for the initial backlog import).
 *
 * Meta's backend intermittently rejects requests with a generic "reduce the
 * amount of data" / "unknown error" (code 1) 500 when hit with a burst of
 * requests in quick succession. Neither is about this request's own size —
 * retrying with backoff, and pacing requests with a short delay, clears it.
 */
async function fetchTagged(known, host = HOST) {
  const first = new URL(`https://${host}/${VERSION}/${USER_ID}/tags`);
  first.searchParams.set('fields', FIELDS);
  first.searchParams.set('limit', String(PAGE_SIZE));
  first.searchParams.set('access_token', TOKEN);

  let next = first;
  let pages = 0;
  const out = [];

  while (next && pages < MAX_PAGES) {
    let body;
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(next, { signal: AbortSignal.timeout(30000) });
      } catch (netErr) {
        // DNS, reset, timeout: always transient.
        if (attempt >= MAX_ATTEMPTS) throw new TransientError(`network error on /tags: ${netErr.message}`);
        const wait = Math.min(60000, 3000 * attempt) + Math.floor(Math.random() * 1500);
        console.log(
          `  · network error on page ${pages + 1}, attempt ${attempt}/${MAX_ATTEMPTS}, retrying in ${wait}ms: ${netErr.message}`
        );
        await sleep(wait);
        continue;
      }
      body = await res.json().catch(() => ({}));

      if (res.ok) break;

      const err = body?.error || {};
      // 429, 5xx and Graph codes 1, 2, 4, 17, 32, 341 all mean "try again later".
      const transient = res.status >= 500 || res.status === 429 || TRANSIENT_CODES.has(err.code);
      if (transient && attempt < MAX_ATTEMPTS) {
        const wait = Math.min(60000, 3000 * attempt) + Math.floor(Math.random() * 1500);
        console.log(
          `  · transient error on page ${pages + 1}, attempt ${attempt}/${MAX_ATTEMPTS}, retrying in ${wait}ms: ${
            err.message || res.status
          }`
        );
        await sleep(wait);
        continue;
      }

      const problem = describeTokenFailure(err);
      if (problem) throw new TokenError(problem.kind, problem.text);

      const msg =
        `Graph API ${res.status} on /tags: ${redact(err.message || 'unknown error')}` +
        (err.code ? ` (code ${err.code})` : '');
      // Out of retries on a transient error: soft failure. Anything else (permissions, bad field) needs a human.
      if (transient) throw new TransientError(msg);
      throw new Error(msg);
    }

    const batch = body.data || [];
    out.push(...batch);
    pages++;
    console.log(`  · page ${pages}: ${batch.length} post(s)`);

    if (!batch.length) break;

    if (!FULL_SYNC) {
      const allKnown = batch.every((p) => known.has(shortcode(p.permalink, p.id)));
      if (allKnown) {
        console.log('  · reached already-known posts, stopping early');
        break;
      }
    }

    next = body.paging?.next ? new URL(body.paging.next) : null;

    if (next) await sleep(PAGE_DELAY_MS);
  }

  return out;
}

async function download(url, dest) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1024) throw new Error('suspiciously small file');
      await writeFile(dest, buf);
      return buf.length;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}

async function readFeed() {
  try {
    const parsed = JSON.parse(await readFile(FEED_PATH, 'utf8'));
    return Array.isArray(parsed.posts) ? parsed.posts : [];
  } catch {
    return [];
  }
}

function logTokenCheck() {
  const removed = cleanedToken.notes.length
    ? ` Removed from the secret before use: ${cleanedToken.notes.join(', ')}.`
    : ' No whitespace, quotes, or Bearer prefix on the secret.';
  console.log(
    `→ Token check: ${TOKEN_KIND}, ${TOKEN.length} characters (secret length ${cleanedToken.rawLength}).${removed}`
  );
  if (cleanedUser.notes.length) {
    console.log(`→ IG_USER_ID had extra characters removed: ${cleanedUser.notes.join(', ')}.`);
  }
  if (cleanedHost.notes.length) {
    console.log(`→ GRAPH_HOST had extra characters removed: ${cleanedHost.notes.join(', ')}.`);
  }
}

/** Best-effort: ask Meta when this token expires and surface it to the workflow. Never fatal. */
async function checkTokenExpiry() {
  if (TOKEN_KIND === 'instagram-login') return; // refreshed on every run
  try {
    const url = new URL(`https://graph.facebook.com/${VERSION}/debug_token`);
    url.searchParams.set('input_token', TOKEN);
    url.searchParams.set('access_token', TOKEN);
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const d = (await res.json().catch(() => ({})))?.data;
    if (!d) return;
    if (!d.expires_at) {
      console.log('· Token check: this token does not expire. Nothing to renew.');
      setOutput('days_left', 'never');
      return;
    }
    const days = Math.floor((d.expires_at * 1000 - Date.now()) / 86400000);
    console.log(`· Token check: expires in about ${days} day(s).`);
    setOutput('days_left', String(days));
    if (days <= 14) console.log(`::warning::IG_TOKEN expires in ${days} day(s).`);
  } catch (e) {
    console.log(`· Token expiry check skipped: ${redact(e.message)}`);
  }
}

async function main() {
  logTokenCheck();
  console.log(`→ Fetching tagged posts from ${HOST}${FULL_SYNC ? ' (full sync)' : ''}`);

  await refreshToken();
  await checkTokenExpiry();
  await mkdir(MEDIA_DIR, { recursive: true });

  // Start from what we already have so nothing previously approved disappears.
  const previous = await readFeed();
  const byCode = new Map(previous.map((p) => [p.code, p]));
  console.log(`→ ${byCode.size} post(s) already in feed.json`);

  let raw;
  try {
    raw = await fetchTagged(new Set(byCode.keys()));
  } catch (e) {
    const expected = hostForTokenKind(TOKEN_KIND);
    if (e instanceof TokenError && e.kind === 'malformed' && expected && expected !== HOST) {
      console.log(`· /tags on ${HOST} rejected the token as malformed. Retrying on ${expected}, which matches the token type.`);
      raw = await fetchTagged(new Set(byCode.keys()), expected);
    } else {
      throw e;
    }
  }
  console.log(`→ ${raw.length} post(s) returned from API`);

  let added = 0;
  for (const post of raw) {
    const code = shortcode(post.permalink, post.id);
    const file = `${code}.jpg`;
    const dest = path.join(MEDIA_DIR, file);

    // Known and still mirrored — nothing to do.
    if (byCode.has(code) && (await exists(dest))) continue;

    const src = pickImage(post);
    if (!src) {
      console.log(`  · skip ${code}: no usable image`);
      continue;
    }

    try {
      const bytes = await download(src, dest);
      console.log(`  ✓ ${file} (${Math.round(bytes / 1024)} KB)`);
    } catch (e) {
      // One bad image shouldn't sink the whole run.
      console.log(`  · skip ${code}: image download failed (${e.message})`);
      continue;
    }

    byCode.set(code, {
      code,
      permalink: post.permalink,
      username: post.username || '',
      caption: (post.caption || '').slice(0, 300),
      timestamp: post.timestamp || '',
      type: post.media_type || 'IMAGE',
      image: `media/${file}`,
    });
    added++;
  }

  // Drop entries whose mirrored image went missing, so the storefront never
  // renders a broken tile.
  const posts = [];
  for (const p of byCode.values()) {
    if (await exists(path.join(ROOT, p.image))) posts.push(p);
    else console.log(`  · dropping ${p.code}: mirrored image missing`);
  }

  posts.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));

  // Prune only files no post references. Everything in the feed is kept
  // forever — an approved post must never lose its image.
  const referenced = new Set(posts.map((p) => path.basename(p.image)));
  let pruned = 0;
  for (const file of await readdir(MEDIA_DIR)) {
    if (file.endsWith('.jpg') && !referenced.has(file)) {
      await unlink(path.join(MEDIA_DIR, file));
      pruned++;
    }
  }
  if (pruned) console.log(`→ Pruned ${pruned} unreferenced image(s)`);

  await writeFile(
    FEED_PATH,
    JSON.stringify({ updated: new Date().toISOString(), count: posts.length, posts }, null, 2)
  );
  console.log(`✓ feed.json: ${posts.length} post(s) total, ${added} new`);
}

main()
  .then(() => setOutput('result', 'ok'))
  .catch((e) => {
    if (e instanceof TransientError) return softFail(e.message);
    // Token problems and anything unexpected need a human, and should be noticed rather than retried forever.
    return die(e.message);
  });
