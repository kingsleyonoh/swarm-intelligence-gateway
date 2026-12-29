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

function makeStreamBody(
  chunks: Array<Buffer | string>,
  hooks?: {
    onChunkRead?: (index: number) => void;
    destroy?: ReturnType<typeof vi.fn>;
    dump?: ReturnType<typeof vi.fn>;
    text?: ReturnType<typeof vi.fn>;
  },
) {
  return {
    destroy: hooks?.destroy ?? vi.fn(),
    dump: hooks?.dump ?? vi.fn().mockResolvedValue(undefined),
    text: hooks?.text ?? vi.fn(),
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < chunks.length; i++) {
        hooks?.onChunkRead?.(i);
        yield chunks[i];
      }
    },
  };
}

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
      body: makeStreamBody(['']),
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

  it('aborts streaming when omitted content-length body exceeds 10 MiB', async () => {
    const sixMiB = Buffer.alloc(6 * 1024 * 1024, 'a');
    const destroy = vi.fn();
    const text = vi.fn();
    const chunksRead: number[] = [];

    mocks.request.mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: makeStreamBody([sixMiB, sixMiB, sixMiB], {
        onChunkRead: (i) => chunksRead.push(i),
        destroy,
        text,
      }),
    });

    const client = new MirofishDataClient(adapter, 'http://localhost:5000');
    const result = await client.fetchActionLog('sim-1');

    expect(result).toEqual([]);
    expect(chunksRead).toEqual([0, 1]);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(text).not.toHaveBeenCalled();
  });

  it('streams and parses valid multi-chunk action logs when content-length is omitted', async () => {
    const line1 = JSON.stringify({ agent_id: 1, round: 1, action_type: 'CREATE_POST', content: 'hi' });
    const line2 = JSON.stringify({ agent_id: 2, round: 1, action_type: 'LIKE_POST', content: '' });
    mocks.request.mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: makeStreamBody([Buffer.from(`${line1}\n`), Buffer.from(`${line2}\n`)]),
    });

    const client = new MirofishDataClient(adapter, 'http://localhost:5000');
    const result = await client.fetchActionLog('sim-1');

    expect(result).toHaveLength(2);
    expect(result[0].agent_id).toBe(1);
    expect(result[1].agent_id).toBe(2);
  });
});
