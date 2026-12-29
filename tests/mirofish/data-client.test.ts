import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, request: mocks.request };
});

vi.mock('../../src/shared/logger.js', () => {
  const noop = vi.fn();
  const child = { info: noop, warn: noop, error: noop, debug: noop };
  return {
    logger: { ...child, child: vi.fn().mockReturnValue(child) },
    createChildLogger: vi.fn().mockReturnValue(child),
  };
});

const { MirofishDataClient } = await import('../../src/mirofish/data-client.js');

describe('MirofishDataClient security and limits', () => {
  const adapter = {
    request: vi.fn().mockRejectedValue(new Error('API unavailable')),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    adapter.request.mockRejectedValue(new Error('API unavailable'));
  });

  it('applies timeout guards and encodes simulationId on file fallback', async () => {
    mocks.request.mockResolvedValue({
      statusCode: 200,
      headers: { 'content-length': '10' },
      body: { text: vi.fn().mockResolvedValue(''), dump: vi.fn().mockResolvedValue(undefined) },
    });

    const client = new MirofishDataClient(adapter, 'http://localhost:5000');
    await client.fetchActionLog('../bad/id');

    expect(mocks.request).toHaveBeenCalledWith(
      'http://localhost:5000/uploads/simulations/..%2Fbad%2Fid/twitter/actions.jsonl',
      expect.objectContaining({
        method: 'GET',
        headersTimeout: 30_000,
        bodyTimeout: 30_000,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('drains and rejects 3xx redirect responses on file fallback', async () => {
    const dump = vi.fn().mockResolvedValue(undefined);
    const text = vi.fn();
    mocks.request.mockResolvedValue({
      statusCode: 302,
      headers: { location: 'http://evil.example/actions.jsonl' },
      body: { text, dump },
    });

    const client = new MirofishDataClient(adapter, 'http://localhost:5000');
    const result = await client.fetchActionLog('sim-1');

    expect(result).toEqual([]);
    expect(dump).toHaveBeenCalledTimes(1);
    expect(text).not.toHaveBeenCalled();
  });

  it('rejects oversized action log files by content-length and drains the response', async () => {
    const dump = vi.fn().mockResolvedValue(undefined);
    const text = vi.fn();
    mocks.request.mockResolvedValue({
      statusCode: 200,
      headers: { 'content-length': String(20 * 1024 * 1024) },
      body: { text, dump },
    });

    const client = new MirofishDataClient(adapter, 'http://localhost:5000');
    const result = await client.fetchActionLog('sim-1');

    expect(result).toEqual([]);
    expect(dump).toHaveBeenCalledTimes(1);
    expect(text).not.toHaveBeenCalled();
  });
});
