#!/usr/bin/env node
/**
 * OPTIONAL auto-renewal. Only runs when META_APP_ID, META_APP_SECRET and
 * SECRETS_PAT are all set. Swaps a Facebook Login USER token (expires in ~60
 * days) for the linked Page's token, which Meta issues as non-expiring when it
 * is derived from a long-lived user token. The workflow then writes it back to
 * the IG_TOKEN secret, so after one successful run nothing ever needs renewing.
 *
 * Prints nothing secret. Writes the new token to the file named by NEW_TOKEN_FILE.
 */
import { writeFileSync } from 'node:fs';
import { cleanSecret, tokenKind } from './ig-token.mjs';

const token = cleanSecret(process.env.IG_TOKEN).value;
const userId = cleanSecret(process.env.IG_USER_ID).value;
const appId = cleanSecret(process.env.META_APP_ID).value;
const appSecret = cleanSecret(process.env.META_APP_SECRET).value;
const V = 'v21.0';
const out = process.env.NEW_TOKEN_FILE || 'new-token.txt';

const get = async (path, params) => {
  const u = new URL(`https://graph.facebook.com/${V}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${b?.error?.message || r.status}`);
  return b;
};

if (!appId || !appSecret) {
  console.log('META_APP_ID or META_APP_SECRET is absent; nothing to renew.');
  process.exit(0);
}

if (tokenKind(token) !== 'facebook-login') {
  console.log('Not a Facebook Login token; nothing to renew.');
  process.exit(0);
}

// 1. Is it already non-expiring?
const dbg = (await get('debug_token', { input_token: token, access_token: `${appId}|${appSecret}` })).data || {};
if (dbg.type === 'PAGE' && !dbg.expires_at) {
  console.log('Token is already a non-expiring Page token.');
  process.exit(0);
}

// 2. Extend the user token, then take the Page token for this Instagram account.
const longLived = (await get('oauth/access_token', {
  grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: token,
})).access_token;
const pages = (await get('me/accounts', {
  fields: 'id,access_token,instagram_business_account{id}', limit: '100', access_token: longLived,
})).data || [];
const page = pages.find((p) => p.instagram_business_account?.id === userId);
if (!page?.access_token) throw new Error('No Page linked to this Instagram account was found for this token.');

const check = (await get('debug_token', { input_token: page.access_token, access_token: `${appId}|${appSecret}` })).data || {};
console.log(`New token type ${check.type}, expires ${check.expires_at ? new Date(check.expires_at * 1000).toISOString() : 'never'}.`);
writeFileSync(out, page.access_token, { mode: 0o600 });
console.log('::add-mask::' + page.access_token);
