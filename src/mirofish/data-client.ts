import { request } from 'undici';

import { createChildLogger } from '../shared/logger.js';
import { assertHttpUrl, sanitizeErrorMessage } from '../shared/sanitize.js';

import {
  normalizeAction,
  normalizeGraphData,
  normalizeProfiles,
  parseActionLogJsonl,
} from './remote-data.js';
import { DEFAULT_MIROFISH_TIMEOUT_MS, type MirofishRequestOptions } from './http.js';
import type {
  ActionLogEntry,
  MirofishAgentProfile,
  MirofishGraphData,
} from './types.js';

const log = createChildLogger({ module: 'mirofish-data-client' });
const MAX_ACTION_LOG_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface DataRequest {
  request<T>(path: string, options: MirofishRequestOptions): Promise<T>;
}

/** Reads completed simulation data and normalizes upstream response variants. */
export class MirofishDataClient {
  constructor(
    private readonly adapter: DataRequest,
    private readonly baseUrl: string,
  ) {}

  async fetchActionLog(simulationId: string): Promise<ActionLogEntry[]> {
    const encodedId = encodeURIComponent(simulationId);
    try {
      const response = await this.adapter.request<Record<string, unknown>>(
        `/api/simulation/${encodedId}/actions`,
        { method: 'GET' },
      );
      const data = response.data as Record<string, unknown> | undefined;
      const actions = Array.isArray(data?.actions) ? data.actions : [];
      const normalized = actions
        .map((action) => normalizeAction(action))
        .filter((action): action is ActionLogEntry => action !== null);
      if (normalized.length > 0) return normalized;
    } catch (error) {
      log.debug({ simulationId, error: sanitizeErrorMessage(error) }, 'Action log API failed; trying file fallback');
    }

    return this.fetchActionLogFile(simulationId);
  }

  async fetchProfiles(simulationId: string): Promise<MirofishAgentProfile[]> {
    const encodedId = encodeURIComponent(simulationId);
    try {
      const response = await this.adapter.request<Record<string, unknown>>(
        `/api/simulation/${encodedId}/profiles`,
        { method: 'GET' },
      );
      const profiles = normalizeProfiles(response);
      if (profiles.length > 0) return profiles;
      log.warn({ simulationId }, 'MiroFish returned no agent profiles');
    } catch (error) {
      log.warn({ simulationId, error: sanitizeErrorMessage(error) }, 'Agent profiles unavailable from MiroFish');
    }
    return [];
  }

  async fetchGraphData(projectId: string): Promise<MirofishGraphData> {
    const encodedId = encodeURIComponent(projectId);
    const response = await this.adapter.request<Record<string, unknown>>(
      `/api/graph/data/${encodedId}`,
      { method: 'GET' },
    );
    return normalizeGraphData(response);
  }

  private async fetchActionLogFile(simulationId: string): Promise<ActionLogEntry[]> {
    const fileUrl = `${this.baseUrl}/uploads/simulations/${encodeURIComponent(simulationId)}/twitter/actions.jsonl`;
    try {
      assertHttpUrl(fileUrl, 'MIROFISH_API_URL');
      // undici v7 does not follow redirects by default; non-200 (incl. 3xx) are rejected below.
      const response = await request(fileUrl, {
        method: 'GET',
        headersTimeout: DEFAULT_MIROFISH_TIMEOUT_MS,
        bodyTimeout: DEFAULT_MIROFISH_TIMEOUT_MS,
        signal: AbortSignal.timeout(DEFAULT_MIROFISH_TIMEOUT_MS),
      });
      if (response.statusCode !== 200) {
        if (typeof response.body.dump === 'function') await response.body.dump();
        log.warn({ simulationId, statusCode: response.statusCode }, 'MiroFish action log file unavailable');
        return [];
      }
      const contentLengthHeader = response.headers?.['content-length'];
      const declaredLength = typeof contentLengthHeader === 'string'
        ? Number.parseInt(contentLengthHeader, 10)
        : NaN;
      if (Number.isFinite(declaredLength) && declaredLength > MAX_ACTION_LOG_BYTES) {
        if (typeof response.body.dump === 'function') await response.body.dump();
        log.warn({ simulationId, declaredLength, maxBytes: MAX_ACTION_LOG_BYTES }, 'MiroFish action log file exceeds size limit');
        return [];
      }
      const text = await readBodyWithLimit(response.body, MAX_ACTION_LOG_BYTES);
      if (text === null) {
        log.warn({ simulationId, maxBytes: MAX_ACTION_LOG_BYTES }, 'MiroFish action log body exceeds size limit');
        return [];
      }
      const parsed = parseActionLogJsonl(text);
      if (parsed.malformedLines > 0) {
        log.warn({ simulationId, malformedLines: parsed.malformedLines }, 'Skipped malformed MiroFish action log lines');
      }
      if (parsed.entries.length > 0) {
        log.info({ simulationId, count: parsed.entries.length }, 'Loaded action log from MiroFish file');
      }
      return parsed.entries;
    } catch (error) {
      log.warn({ simulationId, error: sanitizeErrorMessage(error) }, 'MiroFish action log file fallback failed');
      return [];
    }
  }
}

interface LimitReadableBody {
  [Symbol.asyncIterator](): AsyncIterator<Buffer | Uint8Array | string>;
  destroy?: (err?: Error) => void;
  dump?: () => Promise<void>;
}

/** Stream response chunks while enforcing a hard byte cap before buffering the full body. */
async function readBodyWithLimit(
  body: LimitReadableBody,
  maxBytes: number,
): Promise<string | null> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      if (typeof body.destroy === 'function') {
        body.destroy();
      } else if (typeof body.dump === 'function') {
        await body.dump();
      }
      return null;
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}
