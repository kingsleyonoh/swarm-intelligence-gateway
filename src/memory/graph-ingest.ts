import { createChildLogger } from '../shared/logger.js';

import { upsertEdge, upsertNode } from './graph-store.js';
import type { MirofishGraphData } from '../mirofish/types.js';

const log = createChildLogger({ module: 'graph-ingest' });
const INGEST_CONCURRENCY = 8;

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx]);
    }
  });

  await Promise.all(workers);
  return results;
}

export interface GraphIngestResult {
  nodes: number;
  edges: number;
}

/**
 * Mirrors MiroFish graph output into the gateway-owned PostgreSQL graph
 * with bounded concurrency to protect the database pool and CPU.
 */
export async function storeMirofishGraph(
  tenantId: string,
  simulationId: string,
  graph: MirofishGraphData,
): Promise<GraphIngestResult> {
  const nodeIds = new Map<string, string>();
  const nodeResults = await runWithConcurrency(
    graph.nodes,
    INGEST_CONCURRENCY,
    async (node) => {
      if (!node.uuid || !node.name) return false;
      const id = await upsertNode({
        tenantId,
        simulationId,
        entityId: node.uuid,
        entityType: node.labels?.[0] ?? 'Entity',
        name: node.name,
        properties: {
          summary: node.summary ?? '',
          attributes: node.attributes ?? {},
          sourceGraphId: graph.graphId,
        },
      });
      nodeIds.set(node.uuid, id);
      return true;
    },
  );

  const edgeResults = await runWithConcurrency(
    graph.edges,
    INGEST_CONCURRENCY,
    async (edge) => {
      const sourceNodeId = nodeIds.get(edge.source_node_uuid);
      const targetNodeId = nodeIds.get(edge.target_node_uuid);
      if (!sourceNodeId || !targetNodeId || !edge.name) return false;
      await upsertEdge({
        tenantId,
        simulationId,
        sourceNodeId,
        targetNodeId,
        edgeType: edge.fact_type ?? edge.name,
        properties: {
          fact: edge.fact ?? '',
          attributes: edge.attributes ?? {},
          sourceGraphId: graph.graphId,
        },
      });
      return true;
    },
  );

  const result = {
    nodes: nodeResults.filter(Boolean).length,
    edges: edgeResults.filter(Boolean).length,
  };
  log.info({ tenantId, simulationId, ...result }, 'Mirrored MiroFish graph into PostgreSQL');
  return result;
}
