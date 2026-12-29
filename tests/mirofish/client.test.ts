import { describe, it, expect, vi, beforeEach } from 'vitest';

import type {
  OntologyGenerateResponse,
  BuildResponse,
  SimulationStartResponse,
  TaskStatusResponse,
  SimulationStatusResponse,
  SimulationReportResponse,
} from '../../src/mirofish/types.js';

/**
 * Mock undici request function.
 *
 * MiroFish is an EXTERNAL self-hosted service — mocking HTTP is correct
 * per coding standards. We mock the undici `request` function.
 */
const mocks = vi.hoisted(() => {
  const request = vi.fn();
  return { request };
});

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    request: mocks.request,
  };
});

// Mock logger to prevent output during tests
vi.mock('../../src/shared/logger.js', () => {
  const noop = vi.fn();
  const childLogger = { info: noop, warn: noop, error: noop, debug: noop };
  return {
    logger: { ...childLogger, child: vi.fn().mockReturnValue(childLogger) },
    createChildLogger: vi.fn().mockReturnValue(childLogger),
  };
});

// Import after mocks are set up
const { MirofishClient } = await import('../../src/mirofish/client.js');

// ── Helpers ───────────────────────────────────────────────────────────

/** Create a mock undici response with a JSON body. */
function mockResponse(statusCode: number, body: unknown) {
  return {
    statusCode,
    body: {
      json: vi.fn().mockResolvedValue(body),
      text: vi.fn().mockResolvedValue(JSON.stringify(body)),
    },
  };
}

/** Create a connection error that simulates ECONNREFUSED. */
function connectionError(): Error {
  const err = new Error('connect ECONNREFUSED 127.0.0.1:5000');
  (err as NodeJS.ErrnoException).code = 'ECONNREFUSED';
  return err;
}

/** Create a timeout error. */
function timeoutError(): Error {
  const err = new Error('connect ETIMEDOUT');
  (err as NodeJS.ErrnoException).code = 'ETIMEDOUT';
  return err;
}

describe('MirofishClient', () => {
  let client: InstanceType<typeof MirofishClient>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Use minimal delays for fast test execution
    client = new MirofishClient('http://localhost:5000', {
      maxRetries: 3,
      retryBaseDelayMs: 1,
      ontologyPollIntervalMs: 1,
      simulationPollIntervalMs: 1,
    });
  });

  // ── generateOntology ───────────────────────────────────────────────

  describe('generateOntology', () => {
    it('should send POST to /api/graph/ontology/generate with multipart form data', async () => {
      const responseBody: OntologyGenerateResponse = { project_id: 'proj-123', task_id: 'task-123' };
      mocks.request.mockResolvedValue(mockResponse(200, responseBody));

      const result = await client.generateOntology(
        '# Seed Document\nContent here',
        'Analyze escalation dynamics',
        'test-project',
      );

      expect(result).toEqual({ project_id: 'proj-123', task_id: 'task-123' });
      expect(mocks.request).toHaveBeenCalledTimes(1);

      const callArgs = mocks.request.mock.calls[0];
      expect(callArgs[0]).toBe('http://localhost:5000/api/graph/ontology/generate');
      expect(callArgs[1].method).toBe('POST');
      expect(callArgs[1].headers).toEqual(
        expect.objectContaining({ 'accept-language': 'en' }),
      );
    });

    it('should send graph-provider constraints as additional context', async () => {
      mocks.request.mockResolvedValue(mockResponse(200, { project_id: 'proj-constraints' }));

      await client.generateOntology(
        'seed doc',
        'requirement',
        'project',
        'Keep every edge source_targets list at ten items or fewer.',
      );

      const form = mocks.request.mock.calls[0][1].body as FormData;
      expect(form.get('additional_context')).toBe(
        'Keep every edge source_targets list at ten items or fewer.',
      );
    });

    it('should retry on connection error and succeed on third attempt', async () => {
      const responseBody: OntologyGenerateResponse = { project_id: 'proj-456', task_id: 'task-456' };
      mocks.request
        .mockRejectedValueOnce(connectionError())
        .mockRejectedValueOnce(connectionError())
        .mockResolvedValueOnce(mockResponse(200, responseBody));

      const result = await client.generateOntology(
        'seed doc',
        'requirement',
        'project',
      );

      expect(result).toEqual({ project_id: 'proj-456', task_id: 'task-456' });
      expect(mocks.request).toHaveBeenCalledTimes(3);
    });

    it('should throw after exhausting all retries on connection error', async () => {
      mocks.request
        .mockRejectedValueOnce(connectionError())
        .mockRejectedValueOnce(connectionError())
        .mockRejectedValueOnce(connectionError());

      await expect(
        client.generateOntology('seed', 'req', 'proj'),
      ).rejects.toThrow('connect ECONNREFUSED');
    });

    it('should retry on timeout error', async () => {
      const responseBody: OntologyGenerateResponse = { project_id: 'proj-789', task_id: 'task-789' };
      mocks.request
        .mockRejectedValueOnce(timeoutError())
        .mockResolvedValueOnce(mockResponse(200, responseBody));

      const result = await client.generateOntology('seed', 'req', 'proj');

      expect(result).toEqual({ project_id: 'proj-789', task_id: 'task-789' });
      expect(mocks.request).toHaveBeenCalledTimes(2);
    });

    it('should throw on MiroFish 500 without retrying', async () => {
      mocks.request.mockResolvedValue(
        mockResponse(500, { error: 'Internal server error' }),
      );

      await expect(
        client.generateOntology('seed', 'req', 'proj'),
      ).rejects.toThrow(/MiroFish API error.*500/);
    });
  });

  // ── buildGraph ─────────────────────────────────────────────────────

  describe('buildGraph', () => {
    it('should send POST to /api/graph/build with project_id', async () => {
      const responseBody: BuildResponse = { status: 'ok' };
      mocks.request.mockResolvedValue(mockResponse(200, responseBody));

      const result = await client.buildGraph('proj-123');

      expect(result).toEqual({ status: 'ok' });
      expect(mocks.request).toHaveBeenCalledWith(
        'http://localhost:5000/api/graph/build',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'content-type': 'application/json',
          }),
          body: JSON.stringify({ project_id: 'proj-123' }),
        }),
      );
    });

    it('should retry on connection error', async () => {
      const responseBody: BuildResponse = { status: 'ok' };
      mocks.request
        .mockRejectedValueOnce(connectionError())
        .mockResolvedValueOnce(mockResponse(200, responseBody));

      const result = await client.buildGraph('proj-123');

      expect(result).toEqual({ status: 'ok' });
      expect(mocks.request).toHaveBeenCalledTimes(2);
    });
  });

  // ── startSimulation ────────────────────────────────────────────────

  describe('startSimulation', () => {
    it('should send POST to /api/simulation/start with config', async () => {
      const responseBody: SimulationStartResponse = { success: true };
      mocks.request.mockResolvedValue(mockResponse(200, responseBody));

      const result = await client.startSimulation('sim-001', {
        agentCount: 4096,
        roundCount: 5,
        llmProvider: 'deepseek',
      });

      expect(result).toEqual({ success: true });

      const callArgs = mocks.request.mock.calls[0];
      expect(callArgs[0]).toBe('http://localhost:5000/api/simulation/start');
      const parsedBody = JSON.parse(callArgs[1].body);
      expect(parsedBody).toEqual({
        simulation_id: 'sim-001',
        agent_count: 4096,
        round_count: 5,
      });
    });
  });

  // ── pollTask ─────────────────────────────────────────────

  describe('pollTask', () => {
    it('should poll until status is complete', async () => {
      const pending: TaskStatusResponse = { status: 'pending' };
      const processing: TaskStatusResponse = { status: 'processing' };
      const complete: TaskStatusResponse = { status: 'complete' };

      mocks.request
        .mockResolvedValueOnce(mockResponse(200, pending))
        .mockResolvedValueOnce(mockResponse(200, processing))
        .mockResolvedValueOnce(mockResponse(200, complete));

      await client.pollTask('task-123', 'Test', 60_000);

      expect(mocks.request).toHaveBeenCalledTimes(3);
    });

    it('returns the completed task payload for downstream identifiers', async () => {
      mocks.request.mockResolvedValue(mockResponse(200, {
        data: { status: 'completed', result: { graph_id: 'graph-123' } },
      }));

      const result = await client.pollTask('task-123', 'Graph build', 60_000);

      expect(result).toMatchObject({
        status: 'completed',
        result: { graph_id: 'graph-123' },
      });
    });

    it('should throw on error status', async () => {
      const errorResp: TaskStatusResponse = {
        status: 'error',
        error: 'Graph build failed',
      };
      mocks.request.mockResolvedValue(mockResponse(200, errorResp));

      await expect(
        client.pollTask('task-123', 'Test', 60_000),
      ).rejects.toThrow(/Graph build failed/);
    });

    it('should throw on timeout when task never completes', async () => {
      const pending: TaskStatusResponse = { status: 'processing' };
      mocks.request.mockResolvedValue(mockResponse(200, pending));

      await expect(
        client.pollTask('task-123', 'Test', 100),
      ).rejects.toThrow(/timed out/i);
    });
  });

  // ── pollSimulationStatus ───────────────────────────────────────────

  describe('pollSimulationStatus', () => {
    it('should poll until status is complete', async () => {
      const running: SimulationStatusResponse = { status: 'running', progress: 0.5 };
      const complete: SimulationStatusResponse = { status: 'complete' };

      mocks.request
        .mockResolvedValueOnce(mockResponse(200, running))
        .mockResolvedValueOnce(mockResponse(200, complete));

      await client.pollSimulationStatus('sim-001', 60_000);

      expect(mocks.request).toHaveBeenCalledTimes(2);
    });

    it('should throw on error status from simulation', async () => {
      const errorResp: SimulationStatusResponse = {
        status: 'error',
        error: 'Simulation crashed',
      };
      mocks.request.mockResolvedValue(mockResponse(200, errorResp));

      await expect(
        client.pollSimulationStatus('sim-001', 60_000),
      ).rejects.toThrow(/Simulation crashed/);
    });

    it('should throw on timeout when simulation never completes', async () => {
      const running: SimulationStatusResponse = { status: 'running' };
      mocks.request.mockResolvedValue(mockResponse(200, running));

      await expect(
        client.pollSimulationStatus('sim-001', 100),
      ).rejects.toThrow(/timed out/i);
    });
  });

  // ── getReport ──────────────────────────────────────────────────────

  describe('getReport', () => {
    it('should send GET to /api/report/by-simulation/:simulationId', async () => {
      const responseBody: SimulationReportResponse = {
        report: '## Simulation Report\nPredictions here.',
      };
      mocks.request.mockResolvedValue(mockResponse(200, responseBody));

      const result = await client.getReport('sim-001');

      expect(result).toEqual({
        report: '## Simulation Report\nPredictions here.',
      });
      expect(mocks.request).toHaveBeenCalledWith(
        'http://localhost:5000/api/report/by-simulation/sim-001',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('should retry on connection error for getReport', async () => {
      const responseBody: SimulationReportResponse = { report: 'Report text' };
      mocks.request
        .mockRejectedValueOnce(connectionError())
        .mockResolvedValueOnce(mockResponse(200, responseBody));

      const result = await client.getReport('sim-001');

      expect(result).toEqual({ report: 'Report text' });
      expect(mocks.request).toHaveBeenCalledTimes(2);
    });

    it('should encode simulationId in URL paths', async () => {
      mocks.request.mockResolvedValue(mockResponse(200, { report: 'ok' }));

      await client.getReport('../admin/secret');

      expect(mocks.request.mock.calls[0][0]).toBe(
        'http://localhost:5000/api/report/by-simulation/..%2Fadmin%2Fsecret',
      );
    });
  });

  // ── Security & timeout hardening ───────────────────────────────────

  describe('security and timeout guards', () => {
    it('should apply timeout options on every request', async () => {
      mocks.request.mockResolvedValue(mockResponse(200, { report: 'ok' }));

      await client.getReport('sim-001');

      expect(mocks.request).toHaveBeenCalledWith(
        'http://localhost:5000/api/report/by-simulation/sim-001',
        expect.objectContaining({
          headersTimeout: 30_000,
          bodyTimeout: 30_000,
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('should forward custom timeoutMs option to requestWithRetry', async () => {
      const customClient = new MirofishClient('http://localhost:5000', {
        maxRetries: 1,
        retryBaseDelayMs: 1,
        timeoutMs: 4321,
      });
      mocks.request.mockResolvedValue(mockResponse(200, { report: 'ok' }));

      await customClient.getReport('sim-001');

      expect(mocks.request).toHaveBeenCalledWith(
        'http://localhost:5000/api/report/by-simulation/sim-001',
        expect.objectContaining({
          headersTimeout: 4321,
          bodyTimeout: 4321,
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('should reject 3xx redirect responses instead of following them', async () => {
      mocks.request.mockResolvedValue({
        statusCode: 302,
        body: { dump: vi.fn().mockResolvedValue(undefined), text: vi.fn(), json: vi.fn() },
      });

      await expect(client.getReport('sim-001')).rejects.toThrow(/redirect rejected/i);
    });

    it('should sanitize secrets and truncate upstream error bodies', async () => {
      const leakyBody = `Authorization: Bearer super-secret-token-12345 ${'x'.repeat(500)}`;
      mocks.request.mockResolvedValue({
        statusCode: 502,
        body: { text: vi.fn().mockResolvedValue(leakyBody), json: vi.fn() },
      });

      await expect(client.getReport('sim-001')).rejects.toSatisfy((error: unknown) => {
        const msg = (error as Error).message;
        return !msg.includes('super-secret-token-12345')
          && msg.includes('[REDACTED]')
          && msg.includes('[truncated]');
      });
    });
  });
});
