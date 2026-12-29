import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dbInsert = vi.fn();
  const generateEmbedding = vi.fn();
  const invalidatePattern = vi.fn().mockResolvedValue(0);
  return { dbInsert, generateEmbedding, invalidatePattern };
});

vi.mock('../../src/shared/db.js', () => ({
  db: { insert: mocks.dbInsert },
}));

vi.mock('../../src/shared/embeddings.js', () => ({
  generateEmbedding: mocks.generateEmbedding,
}));

vi.mock('../../src/shared/cache.js', () => ({
  invalidatePattern: mocks.invalidatePattern,
}));

vi.mock('../../src/shared/logger.js', () => {
  const noop = vi.fn();
  const child = { info: noop, warn: noop, error: noop, debug: noop };
  return {
    logger: { ...child, child: vi.fn().mockReturnValue(child) },
    createChildLogger: vi.fn().mockReturnValue(child),
  };
});

const { insertPredictions, storeActionLogs, storeProfiles } = await import(
  '../../src/mirofish/data-store.js'
);

describe('data-store batching and bounded concurrency', () => {
  const insertedChunks: unknown[][] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    insertedChunks.length = 0;
    mocks.dbInsert.mockImplementation(() => ({
      values: vi.fn((rows: unknown[]) => {
        insertedChunks.push(rows);
        return {
          onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
          onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
        };
      }),
    }));
    mocks.generateEmbedding.mockResolvedValue(new Array(384).fill(0.1));
  });

  it('bulk-inserts action logs in chunks with bounded embedding concurrency', async () => {
    let active = 0;
    let maxActive = 0;
    mocks.generateEmbedding.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return new Array(384).fill(0.1);
    });

    const actions = Array.from({ length: 300 }, (_, i) => ({
      agent_id: i,
      round: 1,
      platform: 'twitter',
      action_type: 'CREATE_POST',
      content: `Action ${i}`,
      metadata: {},
    }));

    await storeActionLogs('sim-1', 'tenant-1', actions);

    // 300 rows -> 2 bulk insert calls (250 + 50), not 300 individual inserts!
    expect(mocks.dbInsert).toHaveBeenCalledTimes(2);
    expect(insertedChunks.map((c) => c.length)).toEqual([250, 50]);
    expect(maxActive).toBeLessThanOrEqual(8);
  });

  it('chunks large profile upserts to stay well below Postgres parameter limits', async () => {
    const profiles = Array.from({ length: 600 }, (_, i) => ({
      user_id: i,
      username: `user_${i}`,
      name: `User ${i}`,
      persona: 'analyst',
    }));

    await storeProfiles('sim-1', 'tenant-1', profiles);

    expect(mocks.dbInsert).toHaveBeenCalledTimes(3);
    expect(insertedChunks.map((c) => c.length)).toEqual([250, 250, 100]);
  });

  it('chunks large prediction inserts and invalidates cache once', async () => {
    const preds = Array.from({ length: 300 }, (_, i) => ({
      theater: 'Global',
      predictionType: 'escalation',
      summary: `Prediction ${i}`,
      confidence: 0.75,
      timeHorizon: '72h',
      supportingFactions: [],
      dissentingFactions: [],
    }));

    await insertPredictions('sim-1', 'tenant-1', preds);

    expect(mocks.dbInsert).toHaveBeenCalledTimes(2);
    expect(insertedChunks.map((c) => c.length)).toEqual([250, 50]);
    expect(mocks.invalidatePattern).toHaveBeenCalledTimes(1);
  });
});
