import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cleanSecret,
  describeTokenFailure,
  hostForTokenKind,
  tokenKind,
  tokenShapeError,
} from './ig-token.mjs';

const IG = `IG${'a'.repeat(40)}`;
const EAA = `EAA${'b'.repeat(40)}`;

test('trims a trailing newline and reports it', () => {
  const cleaned = cleanSecret(`${EAA}\n`);
  assert.equal(cleaned.value, EAA);
  assert.ok(cleaned.notes.includes('newline'));
  assert.equal(tokenShapeError(cleaned.value), null);
  assert.equal(tokenKind(cleaned.value), 'facebook-login');
});

test('strips wrapping quotes, a Bearer prefix, and internal whitespace', () => {
  const cleaned = cleanSecret(`  "Bearer ${IG.slice(0, 10)}\n${IG.slice(10)}"  `);
  assert.equal(cleaned.value, IG);
  assert.deepEqual(cleaned.notes, [
    'newline',
    'surrounding whitespace',
    'wrapping quotes',
    'Bearer prefix',
    'internal whitespace',
  ]);
  assert.equal(tokenKind(cleaned.value), 'instagram-login');
});

test('strips a BOM and zero-width characters without keeping them in the token', () => {
  const cleaned = cleanSecret(`\uFEFF${EAA.slice(0, 8)}\u200B${EAA.slice(8)}`);
  assert.equal(cleaned.value, EAA);
  assert.ok(cleaned.notes.includes('BOM'));
  assert.ok(cleaned.notes.includes('invisible characters'));
});

test('a quote left inside the token is malformed, not expired', () => {
  const message = tokenShapeError(`${EAA}"`);
  assert.match(message, /malformed/);
  assert.match(message, /not an expired/);
});

test('a too-short secret is malformed, not expired', () => {
  const message = tokenShapeError('EAA123');
  assert.match(message, /malformed/);
  assert.match(message, /too short/);
});

test('classifies Graph 190 responses', () => {
  assert.equal(
    describeTokenFailure({ message: 'Malformed access token', code: 190 }).kind,
    'malformed'
  );
  assert.equal(
    describeTokenFailure({
      message: 'Error validating access token: Session has expired on Tuesday',
      code: 190,
      error_subcode: 463,
    }).kind,
    'expired'
  );
  const dead = describeTokenFailure({
    message: 'Error validating access token: The session has been invalidated because the user changed their password',
    code: 190,
    error_subcode: 460,
  });
  assert.equal(dead.kind, 'dead');
  assert.match(dead.text, /dead/);
  assert.equal(describeTokenFailure({ message: 'reduce the amount of data', code: 1 }), null);
});

test('picks the refresh host from the token type', () => {
  assert.equal(hostForTokenKind('instagram-login'), 'graph.instagram.com');
  assert.equal(hostForTokenKind('facebook-login'), 'graph.facebook.com');
  assert.equal(hostForTokenKind('unknown'), null);
});
