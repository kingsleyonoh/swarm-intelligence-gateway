import { describe, expect, it } from 'vitest';

import {
  assertHttpUrl,
  sanitizeErrorMessage,
  sanitizeSecretText,
  sanitizeUrlForLog,
} from '../../src/shared/sanitize.js';

describe('sanitize helpers', () => {
  it('redacts Bearer tokens, API keys, and URL credentials', () => {
    const raw =
      'Bearer eyJhbGciOiJIUzI1NiJ9.secret sig_0123456789abcdef0123456789abcdef redis://admin:supersecret@db.local:6379 api_key=abc123token';
    const clean = sanitizeSecretText(raw);

    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(clean).not.toContain('0123456789abcdef0123456789abcdef');
    expect(clean).not.toContain('supersecret');
    expect(clean).not.toContain('abc123token');
    expect(clean).toContain('[REDACTED]');
  });

  it('redacts password-only Redis URLs without username', () => {
    const clean = sanitizeSecretText('connect failed: redis://:onlysecret@redis.local:6379');
    expect(clean).not.toContain('onlysecret');
    expect(clean).toContain('redis://[REDACTED]:[REDACTED]@redis.local:6379');
  });

  it('truncates long strings and collapses newlines', () => {
    const raw = `line1\nline2\t${'a'.repeat(500)}`;
    const clean = sanitizeSecretText(raw, 50);

    expect(clean).not.toContain('\n');
    expect(clean).not.toContain('\t');
    expect(clean.endsWith('...[truncated]')).toBe(true);
    expect(clean.length).toBeLessThanOrEqual(70);
  });

  it('sanitizes thrown Error instances and non-Error values', () => {
    expect(sanitizeErrorMessage(new Error('password=my-secret-pw failed'))).toContain('[REDACTED]');
    expect(sanitizeErrorMessage('token=xyz999')).not.toContain('xyz999');
  });

  it('strips userinfo, query string, and fragment from URLs', () => {
    const clean = sanitizeUrlForLog('https://user:pass@example.com/api/items?token=secret#frag');
    expect(clean).toBe('https://example.com/api/items');
  });

  it('accepts HTTP(S) URLs and rejects other schemes', () => {
    expect(assertHttpUrl('http://127.0.0.1:5000', 'TEST_URL').protocol).toBe('http:');
    expect(assertHttpUrl('https://example.com', 'TEST_URL').protocol).toBe('https:');
    expect(() => assertHttpUrl('file:///etc/passwd', 'TEST_URL')).toThrow(/http: or https:/i);
    expect(() => assertHttpUrl('not-a-url', 'TEST_URL')).toThrow(/valid HTTP\(S\) URL/i);
  });
});
