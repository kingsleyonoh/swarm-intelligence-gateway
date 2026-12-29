/** Drives the full MiroFish graph, simulation, and reporting pipeline. */

import { eq, and } from 'drizzle-orm';

import { SIMULATION_STATUS } from '../config/constants.js';
import { env } from '../config/env.js';
import { scenarios, simulations } from '../db/schema/tables.js';
import { ConflictError, NotFoundError } from '../shared/errors.js';
import { db } from '../shared/db.js';
import { createChildLogger } from '../shared/logger.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';
import { generateSeedDocument } from '../transformer/seed-document.js';
import { storeMirofishGraph } from '../memory/graph-ingest.js';

import { MirofishClient } from './client.js';
import { insertPredictions, storeActionLogs, storeProfiles } from './data-store.js';
import { parsePredictions } from './prediction-parser.js';
import {
  failSimulation,
  GRAPH_TIMEOUT_MS,
  publishSimulationEvent,
  SIMULATION_TIMEOUT_MS,
  toSimPackage,
  updateSimulationStatus,
} from './orchestrator-utils.js';

import type { MirofishConfig } from './types.js';

const log = createChildLogger({ module: 'orchestrator' });

// ── Orchestrator Parameters ─────────────────────────────────────────

export interface RunSimulationParams {
  /** If provided, use this existing simulation record instead of creating a new one. */
  simulationId?: string;
  scenarioId: string;
  tenantId: string;
  agentCount?: number;
  roundCount?: number;
  llmProvider?: string;
}

// ── Public API ──────────────────────────────────────────────────────

/**
 * Run the full MiroFish simulation pipeline for a scenario.
 *
 * @returns The simulation ID created for this run.
 * @throws NotFoundError if the scenario does not exist.
 * @throws ConflictError if a simulation already exists for this scenario.
 */
export async function runSimulation(
  params: RunSimulationParams,
): Promise<string> {
  const { scenarioId, tenantId } = params;
  const agentCount = params.agentCount ?? env.DEFAULT_AGENT_COUNT;
  const roundCount = params.roundCount ?? env.DEFAULT_ROUND_COUNT;
  const llmProvider = params.llmProvider ?? 'deepseek';

  log.info({ scenarioId, tenantId, agentCount, roundCount }, 'Starting simulation pipeline');

  // ── Step 1: Load scenario ─────────────────────────────────────────

  const [scenario] = await db
    .select()
    .from(scenarios)
    .where(and(eq(scenarios.id, scenarioId), eq(scenarios.tenantId, tenantId)));

  if (!scenario) {
    throw new NotFoundError(`Scenario not found: ${scenarioId}`);
  }

  // ── Step 2: Use existing simulation or create new one ─────────────

  let simulationId: string;

  if (params.simulationId) {
    // Simulation already created by the API route — just update status
    simulationId = params.simulationId;
    const [ownedSimulation] = await db
      .select({ id: simulations.id })
      .from(simulations)
      .where(and(eq(simulations.id, simulationId), eq(simulations.tenantId, tenantId), eq(simulations.scenarioId, scenarioId)));
    if (!ownedSimulation) {
      throw new NotFoundError(`Simulation not found: ${simulationId}`);
    }
    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.QUEUED, {
      startedAt: new Date(),
    });
    log.info({ simulationId, scenarioId }, 'Using existing simulation record');
  } else {
    // No pre-created record — check for duplicates and create
    const [existingSim] = await db
      .select()
      .from(simulations)
      .where(
        and(
          eq(simulations.scenarioId, scenarioId),
          eq(simulations.tenantId, tenantId),
        ),
      );

    if (existingSim) {
      throw new ConflictError(
        `Simulation already exists for scenario ${scenarioId}: ${existingSim.id}`,
      );
    }

    // Validate before inserting so direct runs never leave orphaned queued rows.
    if (!env.MIROFISH_API_URL) {
      throw new Error('MIROFISH_API_URL is required to run simulations');
    }

    const [simulation] = await db
      .insert(simulations)
      .values({
        tenantId,
        scenarioId,
        status: SIMULATION_STATUS.QUEUED,
        agentCount,
        roundCount,
        llmProvider,
        startedAt: new Date(),
      })
      .returning({ id: simulations.id });

    simulationId = simulation.id;
    log.info({ simulationId, scenarioId }, 'Simulation record created');
  }

  try {
    // Checked inside try so worker-provided simulationId rows transition to failed.
    if (!env.MIROFISH_API_URL) {
      throw new Error('MIROFISH_API_URL is required to run simulations');
    }

    const mirofishClient = new MirofishClient(env.MIROFISH_API_URL);

    const config: MirofishConfig = { agentCount, roundCount, llmProvider };

    // ── Step 4: Graph Build Phase ─────────────────────────────────────

    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.GRAPH_BUILDING);

    const simPackage = toSimPackage(scenario);
    const seedDoc = generateSeedDocument(simPackage);
    const seedMarkdown = seedDoc.markdown;

    // Store seed document
    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.GRAPH_BUILDING, {
      seedDocument: seedMarkdown,
    });

    // Append English language instruction to ensure MiroFish outputs in English
    const simRequirement = scenario.simulationRequirement +
      '\n\nIMPORTANT: Generate ALL output in English, including agent profiles, simulation posts, and the final report.';

    const ontologyResult = await mirofishClient.generateOntology(
      seedMarkdown,
      simRequirement,
      `sim-${simulationId}`,
      'Keep every edge source_targets list at ten items or fewer. Include only the most relevant entity-type pairs; do not enumerate every possible combination. This is required by the graph provider API.',
    );

    const mirofishProjectId = ontologyResult.data.project_id;

    // Store MiroFish project ID
    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.GRAPH_BUILDING, {
      mirofishProjectId,
    });

    // Ontology generation is synchronous — go straight to graph build.
    // Graph build is ASYNC — returns a task_id we need to poll.
    const buildResult = await mirofishClient.buildGraph(mirofishProjectId);
    const buildTaskId = buildResult.data?.task_id;

    let graphId = mirofishProjectId;
    if (buildTaskId) {
      const buildStatus = await mirofishClient.pollTask(buildTaskId, 'Graph build', GRAPH_TIMEOUT_MS);
      const resultGraphId = buildStatus?.result?.graph_id;
      if (typeof resultGraphId === 'string' && resultGraphId.length > 0) graphId = resultGraphId;
    }

    const graphData = await mirofishClient.fetchGraphData(graphId);
    await storeMirofishGraph(tenantId, simulationId, graphData);

    log.info({ simulationId, mirofishProjectId }, 'Graph build phase complete');

    // ── Step 5: Simulation Phase ────────────────────────────────────

    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.SIMULATING);

    // MiroFish requires create → prepare → start (three-step)
    const createResult = await mirofishClient.createSimulation(mirofishProjectId);
    const mirofishSimId = createResult.data.simulation_id;

    // Save MiroFish sim ID for later data fetching
    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.SIMULATING, {
      mirofishSimId,
    });

    log.info({ simulationId, mirofishSimId }, 'Preparing simulation (profiles + config)');
    await mirofishClient.prepareSimulation(mirofishSimId);
    await mirofishClient.pollPrepareStatus(mirofishSimId, GRAPH_TIMEOUT_MS);

    // Fetch and store agent profiles generated during prepare
    try {
      const profiles = await mirofishClient.fetchProfiles(mirofishSimId);
      if (profiles.length > 0) {
        await storeProfiles(simulationId, tenantId, profiles);
        log.info({ simulationId, count: profiles.length }, 'Stored agent profiles');
      }
    } catch (err) {
      log.warn({ simulationId, err }, 'Failed to fetch profiles — continuing without');
    }

    log.info({ simulationId, mirofishSimId }, 'Starting simulation');
    await mirofishClient.startSimulation(mirofishSimId, config);

    await mirofishClient.pollSimulationStatus(mirofishSimId, SIMULATION_TIMEOUT_MS);

    // Fetch and store action logs from the completed simulation
    try {
      const actions = await mirofishClient.fetchActionLog(mirofishSimId);
      if (actions.length > 0) {
        await storeActionLogs(simulationId, tenantId, actions);
        log.info({ simulationId, count: actions.length }, 'Stored agent action logs');
      }
    } catch (err) {
      log.warn({ simulationId, err }, 'Failed to fetch action logs — continuing without');
    }

    log.info({ simulationId, mirofishSimId }, 'Simulation phase complete');

    // ── Step 6: Report Phase ────────────────────────────────────────

    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.REPORTING);

    // Report generation is async in MiroFish — trigger, poll (by task_id), then fetch
    log.info({ simulationId, mirofishSimId }, 'Generating report');
    const reportResult = await mirofishClient.generateReport(mirofishSimId);
    const reportData = (reportResult.data ?? reportResult) as Record<string, unknown>;
    const reportTaskId = reportData.task_id as string;

    if (reportTaskId) {
      await mirofishClient.pollReportStatus(reportTaskId, GRAPH_TIMEOUT_MS);
    }

    const { report } = await mirofishClient.getReport(mirofishSimId);

    // Parse predictions from the report text
    const extractedPredictions = parsePredictions(report);

    // Persist parsed predictions — tenant-scoped via simulation
    if (extractedPredictions.length > 0) {
      await insertPredictions(simulationId, tenantId, extractedPredictions);
    }

    // Store report and mark complete
    await updateSimulationStatus(simulationId, tenantId, SIMULATION_STATUS.COMPLETED, {
      report,
      completedAt: new Date(),
    });

    await publishSimulationEvent('simulation.completed', tenantId, {
      simulationId,
      scenarioId,
      title: scenario.title,
      predictionCount: extractedPredictions.length,
      highConfidencePredictionCount: extractedPredictions.filter((prediction) => prediction.confidence > 0.7).length,
    });

    log.info(
      { simulationId, predictionCount: extractedPredictions.length },
      'Simulation pipeline completed successfully',
    );

    return simulationId;
  } catch (err) {
    const errorMessage = sanitizeErrorMessage(err, 1000);
    log.error({ simulationId, tenantId, error: errorMessage }, 'Simulation pipeline failed');

    try {
      await failSimulation(simulationId, tenantId, errorMessage);
    } catch (failErr) {
      log.error(
        {
          simulationId,
          tenantId,
          originalError: errorMessage,
          failUpdateError: sanitizeErrorMessage(failErr),
        },
        'Failed to persist failed simulation status — original error preserved',
      );
    }

    await publishSimulationEvent('simulation.failed', tenantId, {
      simulationId,
      scenarioId,
      error: errorMessage,
    });

    throw err;
  }
}
