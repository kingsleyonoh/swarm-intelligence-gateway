import { request } from 'undici';

import { createChildLogger } from '../shared/logger.js';
import {
  assertHttpUrl,
  sanitizeSecretText,
  sanitizeUrlForLog,
} from '../shared/sanitize.js';

const log = createChildLogger({ module: 'mirofish-http' });
const RETRYABLE_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET']);

export const DEFAULT_MIROFISH_TIMEOUT_MS = 30_000;

export interface HttpRetryOptions {
  maxRetries: number;
  retryBaseDelayMs: number;
  timeoutMs?: number;
}

export type MirofishRequestOptions = NonNullable<Parameters<typeof request>[1]>;

function isRetryableError(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && RETRYABLE_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function drainBody(body: { dump?: () => Promise<void> }): Promise<void> {
  if (typeof body.dump === 'function') {
    await body.dump();
  }
}

/** HTTP adapter shared by the MiroFish pipeline, polling, and data readers. */
export async function requestWithRetry<T>(
  url: string,
  options: MirofishRequestOptions,
  retry: HttpRetryOptions,
): Promise<T> {
  assertHttpUrl(url, 'MIROFISH_API_URL');
  const timeoutMs = retry.timeoutMs ?? DEFAULT_MIROFISH_TIMEOUT_MS;
  const safeUrl = sanitizeUrlForLog(url);
  let lastError: Error | undefined;

  for (let attempt = 0; attempt < retry.maxRetries; attempt++) {
    try {
      // undici v7 does not follow redirects by default; 3xx responses are rejected below.
      const response = await request(url, {
        ...options,
        headersTimeout: options.headersTimeout ?? timeoutMs,
        bodyTimeout: options.bodyTimeout ?? timeoutMs,
        signal: options.signal ?? AbortSignal.timeout(timeoutMs),
      });
      if (response.statusCode >= 300 && response.statusCode < 400) {
        await drainBody(response.body);
        throw new Error(`MiroFish API redirect rejected: ${response.statusCode}`);
      }
      if (response.statusCode >= 400) {
        const rawBody = await response.body.text();
        const safeBody = sanitizeSecretText(rawBody, 200);
        throw new Error(`MiroFish API error: ${response.statusCode} — ${safeBody}`);
      }
      return await response.body.json() as T;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      lastError = error;
      if (!isRetryableError(error) || attempt === retry.maxRetries - 1) throw error;

      const delayMs = retry.retryBaseDelayMs * 2 ** attempt;
      log.warn(
        { url: safeUrl, attempt: attempt + 1, maxRetries: retry.maxRetries, delayMs },
        'Retrying MiroFish request after connection error',
      );
      await sleep(delayMs);
    }
  }

  throw lastError ?? new Error('MiroFish request failed after all retries');
}
