/**
 * MiroFish Data Storage Helpers.
 *
 * Persists agent action logs and profiles fetched from MiroFish
 * into the gateway's PostgreSQL database. Used by the orchestrator
 * after simulation phases complete.
 */

import crypto from 'node:crypto';

import { sql } from 'drizzle-orm';
import { agentEpisodes, agentProfiles, predictions } from '../db/schema/tables.js';
import { db } from '../shared/db.js';
import { invalidatePattern } from '../shared/cache.js';
import { generateEmbedding } from '../shared/embeddings.js';
import { createChildLogger } from '../shared/logger.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';

import type { ParsedPrediction } from './prediction-parser.js';
import type { ActionLogEntry, MirofishAgentProfile } from './types.js';

const log = createChildLogger({ module: 'data-store' });

const INSERT_CHUNK_SIZE = 250;
const EMBEDDING_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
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

/**
 * Store MiroFish action logs as agent episodes in the database.
 *
 * Filters out system events (e.g. round_start, simulation_start) that
 * lack an agent_id or action_type. Embeddings are computed with bounded
 * concurrency and rows are bulk-inserted in chunks to avoid N+1 DB calls
 * and PostgreSQL bind-parameter limits.
 */
export async function storeActionLogs(
  simulationId: string,
  tenantId: string,
  actions: ActionLogEntry[],
): Promise<void> {
  const agentActions = actions.filter(
    (a) => a.agent_id != null && a.action_type,
  );

  if (agentActions.length === 0) return;

  for (let offset = 0; offset < agentActions.length; offset += INSERT_CHUNK_SIZE) {
    const chunk = agentActions.slice(offset, offset + INSERT_CHUNK_SIZE);
    const rows = await mapWithConcurrency(chunk, EMBEDDING_CONCURRENCY, async (action) => {
      const content = (action.action_args?.content ?? action.content ?? action.action_type).trim()
        || action.action_type;
      const sourceKey = crypto.createHash('sha256').update(JSON.stringify({
        agentId: action.agent_id,
        round: action.round ?? 0,
        platform: action.platform ?? 'twitter',
        actionType: action.action_type,
        content: action.action_args?.content ?? action.content ?? action.action_type,
        timestamp: action.timestamp ?? '',
      })).digest('hex');
      const embedding = await generateEmbedding(content);

      return {
        tenantId,
        simulationId,
        agentId: action.agent_id,
        roundNumber: action.round ?? 0,
        actionType: action.action_type,
        content,
        embedding,
        sourceKey,
        metadata: {
          ...(action.metadata ?? {}),
          ...(action.agent_name ? { agent_name: action.agent_name } : {}),
          platform: action.platform ?? 'twitter',
        },
      };
    });

    await db
      .insert(agentEpisodes)
      .values(rows)
      .onConflictDoNothing({ target: [agentEpisodes.simulationId, agentEpisodes.sourceKey] });
  }
}

/**
 * Store MiroFish agent profiles in the database in bounded chunks.
 *
 * Profiles are generated during the prepare phase and contain
 * per-agent persona, profession, and demographic information.
 */
export async function storeProfiles(
  simulationId: string,
  tenantId: string,
  profiles: MirofishAgentProfile[],
): Promise<void> {
  if (profiles.length === 0) return;

  for (let offset = 0; offset < profiles.length; offset += INSERT_CHUNK_SIZE) {
    const rows = profiles.slice(offset, offset + INSERT_CHUNK_SIZE).map((profile) => ({
      tenantId,
      simulationId,
      agentId: profile.user_id,
      username: profile.username,
      name: profile.name,
      bio: profile.bio ?? '',
      persona: profile.persona ?? '',
      entityClass: profile.profession ?? '',
      stance: inferStance(profile),
      influenceWeight: '0.5',
    }));

    await db
      .insert(agentProfiles)
      .values(rows)
      .onConflictDoUpdate({
        target: [agentProfiles.simulationId, agentProfiles.agentId],
        set: {
          username: sql`excluded.username`,
          name: sql`excluded.name`,
          bio: sql`excluded.bio`,
          persona: sql`excluded.persona`,
          entityClass: sql`excluded.entity_class`,
          stance: sql`excluded.stance`,
          influenceWeight: sql`excluded.influence_weight`,
        },
      });
  }
}

function inferStance(profile: MirofishAgentProfile): string | null {
  if (profile.stance?.trim()) return profile.stance.trim();
  const text = `${profile.bio ?? ''} ${profile.persona ?? ''}`.toLowerCase();
  if (/de[- ]?escalat|reconciliat|peaceful|diplomatic/.test(text)) return 'de_escalate';
  if (/escalat|aggress|hawkish|militant|confront/.test(text)) return 'escalate';
  return null;
}

/**
 * Insert parsed predictions into the `predictions` table, scoped to the
 * owning tenant and simulation, in bounded chunks.
 *
 * After a successful insert, the tenant's prediction cache is invalidated
 * so subsequent queries see the new rows. Cache invalidation failures are
 * logged but do NOT break the pipeline (5-minute TTL is the safety net).
 */
export async function insertPredictions(
  simulationId: string,
  tenantId: string,
  parsed: ParsedPrediction[],
): Promise<void> {
  if (parsed.length === 0) return;

  for (let offset = 0; offset < parsed.length; offset += INSERT_CHUNK_SIZE) {
    const rows = parsed.slice(offset, offset + INSERT_CHUNK_SIZE).map((p) => ({
      tenantId,
      simulationId,
      theater: p.theater,
      predictionType: p.predictionType,
      summary: p.summary,
      confidence: p.confidence.toFixed(4),
      timeHorizon: p.timeHorizon,
      supportingFactions: p.supportingFactions,
      dissentingFactions: p.dissentingFactions,
    }));

    await db.insert(predictions).values(rows);
  }
  log.info({ simulationId, count: parsed.length }, 'Persisted predictions');

  try {
    const deleted = await invalidatePattern(`predictions:*:${tenantId}:*`);
    log.debug({ tenantId, deleted }, 'Prediction cache invalidated');
  } catch (err) {
    log.warn(
      { tenantId, error: sanitizeErrorMessage(err) },
      'Failed to invalidate prediction cache — will expire naturally',
    );
  }
}
