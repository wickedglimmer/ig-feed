/**
 * Pure helpers for IG_TOKEN / IG_USER_ID cleanup and Graph error classification.
 * Nothing in this file prints or returns a token to logs.
 */

export class TokenError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'TokenError';
    this.kind = kind;
  }
}

const TOKEN_CHARS = /^[A-Za-z0-9._|-]+$/;

/**
 * Trim a secret and strip the junk people paste in with it: a trailing
 * newline from the GitHub secret box, wrapping quotes, a BOM, zero-width
 * characters, and a leading "Bearer ".
 */
export function cleanSecret(raw) {
  if (typeof raw !== 'string') {
    return { value: '', notes: [], rawLength: 0, missing: raw == null };
  }

  const notes = [];
  let value = raw;
  const rawLength = value.length;

  if (value.charCodeAt(0) === 0xfeff) {
    value = value.slice(1);
    notes.push('BOM');
  }
  if (/[\u200B\u200C\u200D\u2060\u00A0]/.test(value)) {
    value = value.replace(/[\u200B\u200C\u200D\u2060\u00A0]/g, '');
    notes.push('invisible characters');
  }
  if (/[\r\n]/.test(value)) notes.push('newline');
  if (value !== value.trim()) notes.push('surrounding whitespace');
  value = value.trim();

  const wrapped =
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2);
  if (wrapped) {
    value = value.slice(1, -1).trim();
    notes.push('wrapping quotes');
  }
  if (/^Bearer\s+/i.test(value)) {
    value = value.replace(/^Bearer\s+/i, '').trim();
    notes.push('Bearer prefix');
  }
  if (/\s/.test(value)) {
    value = value.replace(/\s+/g, '');
    notes.push('internal whitespace');
  }

  return { value, notes, rawLength, missing: false };
}

/** Instagram Login tokens start with IG. Facebook Login tokens start with EAA. */
export function tokenKind(token) {
  if (/^IG[A-Za-z0-9]/.test(token)) return 'instagram-login';
  if (/^EAA[A-Za-z0-9]/.test(token)) return 'facebook-login';
  if (/^\d+\|[A-Za-z0-9]/.test(token)) return 'facebook-app';
  return 'unknown';
}

export function hostForTokenKind(kind) {
  if (kind === 'instagram-login') return 'graph.instagram.com';
  if (kind === 'facebook-login') return 'graph.facebook.com';
  return null;
}

/**
 * Local shape check, before any network call.
 * Returns a user-facing message when the secret cannot be a token, or null.
 */
export function tokenShapeError(token) {
  if (!token) {
    return (
      'IG_TOKEN is malformed: it is empty after removing whitespace, quotes, and a Bearer prefix. ' +
      'Re-save the secret as the raw token only. This is not an expired or revoked token.'
    );
  }
  if (token.length < 20) {
    return (
      `IG_TOKEN is malformed: it is ${token.length} characters after cleanup, too short to be an access token. ` +
      'Re-save the raw token. This is not an expired or revoked token.'
    );
  }
  if (!TOKEN_CHARS.test(token)) {
    return (
      'IG_TOKEN is malformed: after cleanup it still contains characters that cannot appear in an access token. ' +
      'Re-save the raw token only, with no quotes or extra text. This is not an expired or revoked token.'
    );
  }
  return null;
}

/**
 * Classify a Graph API error body.
 * `malformed` = the string itself is not a token (cleanup already ran).
 * `expired` = session expired (subcode 463).
 * `dead` = revoked, logged out, password change, or otherwise invalidated.
 * Returns null for errors that are not about the token.
 */
export function describeTokenFailure(error = {}) {
  const message = String(error.message || '').trim();
  const code = error.code;
  const sub = error.error_subcode;
  const lower = message.toLowerCase();
  const aboutToken =
    code === 190 || /malformed access token|could not be decrypted|cannot parse access token/.test(lower);
  if (!aboutToken) return null;

  const bits = [];
  if (code != null) bits.push(`code ${code}`);
  if (sub != null) bits.push(`subcode ${sub}`);
  const where = bits.length ? ` (${bits.join(', ')})` : '';

  if (
    lower.includes('malformed') ||
    lower.includes('could not be decrypted') ||
    lower.includes('cannot parse')
  ) {
    return {
      kind: 'malformed',
      text:
        `The access token is malformed${where}: Meta could not parse the token string. ` +
        'Whitespace, quotes, and newlines were already removed, so the secret value itself is bad ' +
        '(truncated, the wrong text, or not a token). This is not expiry and not a revoked session. ' +
        'Generate a new token and replace IG_TOKEN with the raw value only.',
    };
  }

  if (sub === 463 || lower.includes('expired')) {
    return {
      kind: 'expired',
      text:
        `The access token is expired${where}: ${message || 'the session has expired'}. ` +
        'Generate a new long-lived token and replace IG_TOKEN. Cleanup cannot extend it.',
    };
  }

  return {
    kind: 'dead',
    text:
      `The access token is dead${where}: ${message || 'Meta rejected it'}. ` +
      'It was revoked, the session was invalidated, or the app no longer has access. ' +
      'Generate a new token. Cleanup cannot fix this.',
  };
}
