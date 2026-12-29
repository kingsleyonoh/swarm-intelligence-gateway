import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Tests for readIntelligence — WorldMonitor live data reader.
 *
 * WorldMonitor Redis is an EXTERNAL service — mocking ioredis is allowed.
 * The reader creates a short-lived connection, reads, then disconnects.
 */

// ── Hoisted mocks ────────────────────────────────────────────────────

const mocks = vi.hoisted(() => {
  const redisScan = vi.fn();
  const redisLrange = vi.fn();
  const redisQuit = vi.fn().mockResolvedValue('OK');
  const redisConnect = vi.fn().mockResolvedValue(undefined);
  const pipelineExec = vi.fn();
  const pipelineHgetall = vi.fn();
  const redisPipeline = vi.fn(() => {
    const queuedKeys: string[] = [];
    const chain = {
      hgetall: (key: string) => {
        pipelineHgetall(key);
        queuedKeys.push(key);
        return chain;
      },
      exec: () => pipelineExec(queuedKeys),
    };
    return chain;
  });

  return {
    redisScan,
    redisLrange,
    redisQuit,
    redisConnect,
    redisPipeline,
    pipelineHgetall,
    pipelineExec,
  };
});

vi.mock('ioredis', () => {
  class MockRedis {
    scan = mocks.redisScan;
    pipeline = mocks.redisPipeline;
    lrange = mocks.redisLrange;
    quit = mocks.redisQuit;
    connect = mocks.redisConnect;
    disconnect = vi.fn();
    status = 'wait';
  }
  return { Redis: MockRedis };
});

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../../src/shared/logger.js', () => {
  const childLogger = loggerMocks;
  return {
    logger: { ...childLogger, child: vi.fn().mockReturnValue(childLogger) },
    createChildLogger: vi.fn().mockReturnValue(childLogger),
  };
});

const mockEnv = vi.hoisted(() => ({
  WORLDMONITOR_REDIS_URL: 'redis://worldmonitor:6382' as string | undefined,
  REDIS_URL: 'redis://localhost:6383',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
  PORT: 3000,
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  POLL_INTERVAL_MINUTES: 60,
  DEFAULT_AGENT_COUNT: 4096,
  DEFAULT_ROUND_COUNT: 5,
  DATA_RETENTION_DAYS: 90,
  SELF_REGISTRATION_ENABLED: true,
  NOTIFICATION_HUB_ENABLED: false,
  DEMO_MODE: false,
}));

vi.mock('../../src/config/env.js', () => ({
  env: mockEnv,
}));

const { readIntelligence } = await import(
  '../../src/worldmonitor/intelligence-reader.js'
);

// ── Test data builders ───────────────────────────────────────────────

function storyHash(overrides: Record<string, string> = {}) {
  return {
    title: 'Test Story',
    link: 'https://example.com/story',
    currentScore: '85',
    severity: 'critical',
    lastSeen: '1712500000',
    ...overrides,
  };
}

function forecastHistoryEntry() {
  return JSON.stringify({
    predictions: [
      {
        id: 'pred-1',
        domain: 'geopolitical',
        region: 'Middle East',
        title: 'Escalation Risk',
        probability: 0.72,
        confidence: 0.85,
        timeHorizon: '30d',
        signals: ['signal-a', 'signal-b', 'signal-c'],
      },
      {
        id: 'pred-2',
        domain: 'economic',
        region: 'Asia Pacific',
        title: 'Trade Disruption',
        probability: 0.45,
        confidence: 0.6,
        timeHorizon: '90d',
        signals: ['signal-x'],
      },
    ],
  });
}

// ── Tests ────────────────────────────────────────────────────────────

describe('readIntelligence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.WORLDMONITOR_REDIS_URL = 'redis://worldmonitor:6382';
    mocks.redisConnect.mockResolvedValue(undefined);
    mocks.pipelineExec.mockResolvedValue([]);
  });

  it('should return stories sorted by currentScore descending using SCAN + pipeline', async () => {
    mocks.redisScan.mockResolvedValueOnce([
      '0',
      ['story:track:v1:aaa', 'story:track:v1:bbb', 'story:track:v1:ccc'],
    ]);
    mocks.pipelineExec.mockResolvedValueOnce([
      [null, storyHash({ title: 'Low', currentScore: '10' })],
      [null, storyHash({ title: 'High', currentScore: '99' })],
      [null, storyHash({ title: 'Mid', currentScore: '50' })],
    ]);
    mocks.redisLrange.mockResolvedValue([]);

    const result = await readIntelligence();

    expect(mocks.redisScan).toHaveBeenCalledWith('0', 'MATCH', 'story:track:v1:*', 'COUNT', 100);
    expect(mocks.redisPipeline).toHaveBeenCalledTimes(1);
    expect(result.stories).toHaveLength(3);
    expect(result.stories[0].title).toBe('High');
    expect(result.stories[0].currentScore).toBe(99);
    expect(result.stories[1].title).toBe('Mid');
    expect(result.stories[2].title).toBe('Low');
  });

  it('should return forecasts from history list', async () => {
    mocks.redisScan.mockResolvedValueOnce(['0', []]);
    mocks.redisLrange.mockResolvedValue([forecastHistoryEntry()]);

    const result = await readIntelligence();

    expect(result.forecasts).toHaveLength(2);
    expect(result.forecasts[0]).toEqual({
      id: 'pred-1',
      domain: 'geopolitical',
      region: 'Middle East',
      title: 'Escalation Risk',
      probability: 0.72,
      confidence: 0.85,
      timeHorizon: '30d',
      signalCount: 3,
    });
    expect(result.forecasts[1].signalCount).toBe(1);
  });

  it('should deduplicate keys returned across multiple SCAN cursor pages', async () => {
    mocks.redisScan
      .mockResolvedValueOnce(['42', ['story:track:v1:dup', 'story:track:v1:unique1']])
      .mockResolvedValueOnce(['0', ['story:track:v1:dup', 'story:track:v1:unique2']]);
    mocks.pipelineExec.mockResolvedValueOnce([
      [null, storyHash({ title: 'Dup', currentScore: '80' })],
      [null, storyHash({ title: 'Unique 1', currentScore: '90' })],
      [null, storyHash({ title: 'Unique 2', currentScore: '70' })],
    ]);
    mocks.redisLrange.mockResolvedValue([]);

    const result = await readIntelligence();

    expect(mocks.redisScan).toHaveBeenCalledTimes(2);
    expect(mocks.pipelineHgetall).toHaveBeenCalledTimes(3);
    expect(mocks.pipelineHgetall.mock.calls.map(([k]) => k)).toEqual([
      'story:track:v1:dup',
      'story:track:v1:unique1',
      'story:track:v1:unique2',
    ]);
    expect(result.stories.map((s) => s.title)).toEqual(['Unique 1', 'Dup', 'Unique 2']);
  });

  it('should return empty arrays on connection error', async () => {
    mocks.redisConnect.mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await readIntelligence();

    expect(result.stories).toEqual([]);
    expect(result.forecasts).toEqual([]);
    expect(result.fetchedAt).toBeDefined();
  });

  it('should fail closed without connecting when WORLDMONITOR_REDIS_URL is unset', async () => {
    mockEnv.WORLDMONITOR_REDIS_URL = undefined;

    const result = await readIntelligence();

    expect(result.stories).toEqual([]);
    expect(result.forecasts).toEqual([]);
    expect(mocks.redisConnect).not.toHaveBeenCalled();
  });

  it('should limit stories to 50', async () => {
    const keys = Array.from({ length: 60 }, (_, i) => `story:track:v1:s${i}`);
    mocks.redisScan.mockResolvedValueOnce(['0', keys]);
    mocks.pipelineExec.mockResolvedValueOnce(
      keys.map((_, i) => [null, storyHash({ title: `Story ${i}`, currentScore: String(i) })]),
    );
    mocks.redisLrange.mockResolvedValue([]);

    const result = await readIntelligence();

    expect(result.stories).toHaveLength(50);
    expect(result.stories[0].currentScore).toBe(59);
    expect(result.stories[49].currentScore).toBe(10);
  });

  it('should include a fetchedAt ISO timestamp', async () => {
    mocks.redisScan.mockResolvedValueOnce(['0', []]);
    mocks.redisLrange.mockResolvedValue([]);

    const result = await readIntelligence();

    expect(result.fetchedAt).toBeDefined();
    expect(new Date(result.fetchedAt).toISOString()).toBe(result.fetchedAt);
  });

  it('should disconnect Redis client after reading', async () => {
    mocks.redisScan.mockResolvedValueOnce(['0', []]);
    mocks.redisLrange.mockResolvedValue([]);

    await readIntelligence();

    expect(mocks.redisQuit).toHaveBeenCalled();
  });

  it('should handle empty forecast history gracefully', async () => {
    mocks.redisScan.mockResolvedValueOnce(['0', ['story:track:v1:a']]);
    mocks.pipelineExec.mockResolvedValueOnce([[null, storyHash()]]);
    mocks.redisLrange.mockResolvedValue([]);

    const result = await readIntelligence();

    expect(result.forecasts).toEqual([]);
    expect(result.stories).toHaveLength(1);
  });
});
