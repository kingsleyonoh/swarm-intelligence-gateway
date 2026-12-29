/**
 * WorldMonitor Intelligence Reader.
 *
 * Connects to WorldMonitor's Redis, reads live story tracks and
 * forecast predictions, then disconnects. Returns a typed payload
 * for the public /api/intelligence endpoint.
 *
 * Connection pattern mirrors poller.ts — create, read, disconnect.
 */

import { Redis } from 'ioredis';

import { env } from '../config/env.js';
import { createChildLogger } from '../shared/logger.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';

import type {
  IntelligencePayload,
  StoryTrack,
  ForecastPrediction,
} from './intelligence-types.js';

const log = createChildLogger({ module: 'intelligence-reader' });

const STORY_KEY_PATTERN = 'story:track:v1:*';
const FORECAST_HISTORY_KEY = 'forecast:predictions:history:v1';
const MAX_STORIES = 50;
const MAX_SCANNED_KEYS = 500;
const SCAN_COUNT = 100;

/**
 * Read live intelligence data from WorldMonitor Redis.
 *
 * Fails closed when WORLDMONITOR_REDIS_URL is unset. Creates a short-lived
 * ioredis connection, reads story tracks (via non-blocking SCAN + pipeline)
 * and the latest forecast predictions, then disconnects.
 *
 * On failure (Redis unreachable, bad data), returns empty arrays
 * with a current timestamp — never throws.
 */
export async function readIntelligence(): Promise<IntelligencePayload> {
  if (!env.WORLDMONITOR_REDIS_URL) {
    log.debug('WORLDMONITOR_REDIS_URL is not configured — returning empty intelligence payload');
    return { stories: [], forecasts: [], fetchedAt: new Date().toISOString() };
  }

  let wmRedis: Redis | undefined;

  try {
    wmRedis = new Redis(env.WORLDMONITOR_REDIS_URL, {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      lazyConnect: true,
      connectTimeout: 5000,
      commandTimeout: 5000,
    });

    await wmRedis.connect();

    const [stories, forecasts] = await Promise.all([
      readStories(wmRedis),
      readForecasts(wmRedis),
    ]);

    return {
      stories,
      forecasts,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    log.warn(
      { error: sanitizeErrorMessage(err) },
      'WorldMonitor intelligence read failed — returning empty payload',
    );
    return { stories: [], forecasts: [], fetchedAt: new Date().toISOString() };
  } finally {
    if (wmRedis) {
      try {
        await wmRedis.quit();
      } catch (error) {
        log.debug(
          { error: sanitizeErrorMessage(error) },
          'WorldMonitor Redis connection was already closed',
        );
      }
    }
  }
}

/**
 * Read story tracks using non-blocking SCAN and a single Redis pipeline.
 * Returns top MAX_STORIES sorted by currentScore descending.
 */
async function readStories(redis: Redis): Promise<StoryTrack[]> {
  const keySet = new Set<string>();
  let cursor = '0';

  do {
    const [nextCursor, batch] = await redis.scan(
      cursor,
      'MATCH',
      STORY_KEY_PATTERN,
      'COUNT',
      SCAN_COUNT,
    );
    cursor = nextCursor;
    for (const key of batch) {
      if (keySet.size >= MAX_SCANNED_KEYS) break;
      keySet.add(key);
    }
  } while (cursor !== '0' && keySet.size < MAX_SCANNED_KEYS);

  if (keySet.size === 0) return [];

  const pipeline = redis.pipeline();
  for (const key of keySet) {
    pipeline.hgetall(key);
  }
  const results = await pipeline.exec();
  if (!results) return [];

  const stories: StoryTrack[] = [];
  for (const [err, value] of results) {
    if (err || !value || typeof value !== 'object') continue;
    const h = value as Record<string, string>;
    if (!h.title) continue;
    stories.push({
      title: h.title,
      link: h.link ?? '',
      currentScore: Number(h.currentScore) || 0,
      severity: h.severity ?? 'info',
      lastSeen: Number(h.lastSeen) || 0,
    });
  }

  stories.sort((a, b) => b.currentScore - a.currentScore);

  return stories.slice(0, MAX_STORIES);
}

/**
 * Read the latest forecast predictions from the history list.
 * Maps each prediction's signals array to a signalCount number.
 */
async function readForecasts(redis: Redis): Promise<ForecastPrediction[]> {
  const entries = await redis.lrange(FORECAST_HISTORY_KEY, 0, 0);

  if (entries.length === 0) return [];

  try {
    const parsed = JSON.parse(entries[0]) as {
      predictions?: Array<{
        id: string;
        domain: string;
        region: string;
        title: string;
        probability: number;
        confidence: number;
        timeHorizon: string;
        signals?: unknown[];
      }>;
    };

    if (!parsed.predictions || !Array.isArray(parsed.predictions)) return [];

    return parsed.predictions.slice(0, MAX_STORIES).map((p) => ({
      id: p.id,
      domain: p.domain,
      region: p.region,
      title: p.title,
      probability: p.probability,
      confidence: p.confidence,
      timeHorizon: p.timeHorizon,
      signalCount: Array.isArray(p.signals) ? p.signals.length : 0,
    }));
  } catch (error) {
    log.warn(
      { error: sanitizeErrorMessage(error) },
      'Failed to parse forecast history entry',
    );
    return [];
  }
}
