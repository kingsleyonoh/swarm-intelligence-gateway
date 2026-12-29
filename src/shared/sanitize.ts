/**
 * Helpers for redacting secrets and bounding untrusted strings before
 * they are written to logs, errors, or database columns.
 */

const DEFAULT_MAX_LENGTH = 300;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]'],
  [/\bsig_[a-f0-9]{16,}\b/gi, 'sig_[REDACTED]'],
  [/\b(sk|gsk|rk|pk)[_-][A-Za-z0-9_-]{16,}\b/gi, '$1_[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/)[^:/\s]*:[^@/\s]+@/gi, '$1[REDACTED]:[REDACTED]@'],
  [
    /((?:api[_-]?key|x-api-key|x-webhook-secret|webhook[_-]?secret|access[_-]?token|auth[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi,
    '$1[REDACTED]',
  ],
];

/** Redact common credential patterns and truncate to a bounded length. */
export function sanitizeSecretText(
  input: string,
  maxLength = DEFAULT_MAX_LENGTH,
): string {
  let sanitized = input.replace(/[\r\n\t]+/g, ' ');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  const safeMax = Math.max(1, maxLength);
  if (sanitized.length > safeMax) {
    return `${sanitized.slice(0, safeMax)}...[truncated]`;
  }
  return sanitized;
}

/** Extract and sanitize an error message from any thrown value. */
export function sanitizeErrorMessage(
  error: unknown,
  maxLength = DEFAULT_MAX_LENGTH,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeSecretText(raw, maxLength);
}

/** Strip userinfo, query string, and hash fragment from a URL for logging. */
export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return sanitizeSecretText(rawUrl.split('?')[0].split('#')[0], 200);
  }
}

/** Ensure an adapter base URL uses HTTP or HTTPS. */
export function assertHttpUrl(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} must be a valid HTTP(S) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http: or https: protocol`);
  }
  return parsed;
}
