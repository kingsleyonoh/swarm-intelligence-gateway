import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  upsertNode: vi.fn(),
  upsertEdge: vi.fn(),
}));

vi.mock('../../src/memory/graph-store.js', () => ({
  upsertNode: mocks.upsertNode,
  upsertEdge: mocks.upsertEdge,
}));

vi.mock('../../src/shared/logger.js', () => {
  const noop = vi.fn();
  const child = { info: noop, warn: noop, error: noop, debug: noop };
  return {
    logger: { ...child, child: vi.fn().mockReturnValue(child) },
    createChildLogger: vi.fn().mockReturnValue(child),
  };
});

const { storeMirofishGraph } = await import('../../src/memory/graph-ingest.js');

describe('storeMirofishGraph bounded concurrency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('limits concurrent node and edge upserts to at most 8', async () => {
    let activeNodes = 0;
    let maxActiveNodes = 0;
    let activeEdges = 0;
    let maxActiveEdges = 0;

    mocks.upsertNode.mockImplementation(async ({ entityId }: { entityId: string }) => {
      activeNodes++;
      maxActiveNodes = Math.max(maxActiveNodes, activeNodes);
      await new Promise((resolve) => setTimeout(resolve, 2));
      activeNodes--;
      return `db-${entityId}`;
    });

    mocks.upsertEdge.mockImplementation(async () => {
      activeEdges++;
      maxActiveEdges = Math.max(maxActiveEdges, activeEdges);
      await new Promise((resolve) => setTimeout(resolve, 2));
      activeEdges--;
      return 'edge-id';
    });

    const nodes = Array.from({ length: 24 }, (_, i) => ({
      uuid: `n-${i}`,
      name: `Node ${i}`,
    }));
    const edges = Array.from({ length: 20 }, (_, i) => ({
      uuid: `e-${i}`,
      name: `REL_${i}`,
      source_node_uuid: `n-${i}`,
      target_node_uuid: `n-${(i + 1) % 24}`,
    }));

    const result = await storeMirofishGraph('tenant-1', 'sim-1', {
      graphId: 'g-1',
      nodes,
      edges,
    });

    expect(result).toEqual({ nodes: 24, edges: 20 });
    expect(maxActiveNodes).toBeLessThanOrEqual(8);
    expect(maxActiveEdges).toBeLessThanOrEqual(8);
  });
});
