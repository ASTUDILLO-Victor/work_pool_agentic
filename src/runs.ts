// Run records. A run is only recorded while its work lease is still held: the write is fenced.
import type { Queryable } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import { StaleFencingTokenError } from './leases.ts';
import type { RunOutcome, RunRequest } from './provider/types.ts';

export interface RunContext {
  runId: string;
  workItemId: string;
  leaseId: number;
  fencingToken: number;
  provider: string;
  startedAt: Date;
  finishedAt: Date;
  notes: Record<string, unknown>;
}

export async function nextRunId(db: Queryable, workItemId: string): Promise<string> {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM runs WHERE work_item_id = $1', [workItemId]);
  return `${workItemId}#${String((rows[0]?.n ?? 0) + 1).padStart(2, '0')}`;
}

export async function recordRun(db: Queryable, context: RunContext, request: RunRequest, outcome: RunOutcome, actor?: Actor): Promise<void> {
  await tx(db, async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO runs (run_id, work_item_id, lease_id, fencing_token, provider, model_alias, model_ids, effort, variant, status,
                         exit_code, started_at, finished_at, duration_ms, provider_duration_ms, num_turns, cost_usd,
                         input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, permission_denials,
                         envelope, envelope_source, envelope_errors, raw_path, notes)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27
       WHERE EXISTS (SELECT 1 FROM leases WHERE lease_id = $3 AND fencing_token = $4 AND status = 'active')`,
      [
        context.runId,
        context.workItemId,
        context.leaseId,
        context.fencingToken,
        context.provider,
        request.model,
        outcome.modelIds,
        request.effort,
        request.isolation,
        outcome.status,
        outcome.exitCode,
        context.startedAt,
        context.finishedAt,
        outcome.durationMs,
        outcome.providerDurationMs,
        outcome.numTurns,
        outcome.costUsd,
        outcome.usage.inputTokens,
        outcome.usage.outputTokens,
        outcome.usage.cacheReadTokens,
        outcome.usage.cacheCreationTokens,
        JSON.stringify(outcome.permissionDenials),
        outcome.envelope === null ? null : JSON.stringify(outcome.envelope),
        outcome.envelopeSource,
        outcome.envelopeProblems,
        outcome.rawPath,
        JSON.stringify({ ...context.notes, ...outcome.details, subtype: outcome.subtype, error: outcome.errorText, guard: outcome.guard }),
      ],
    );
    if (!rowCount) throw new StaleFencingTokenError(`work:${context.workItemId}`, context.fencingToken);
    emit(client, {
      type: 'run.recorded',
      actor: actor ?? { kind: 'agent', id: `${context.provider}:${request.model}` },
      occurredAt: context.finishedAt,
      workItemId: context.workItemId,
      runId: context.runId,
      leaseId: context.leaseId,
      payload: {
        status: outcome.status,
        modelIds: outcome.modelIds,
        effort: request.effort,
        isolation: request.isolation,
        costUsd: outcome.costUsd,
        numTurns: outcome.numTurns,
        permissionDenials: outcome.permissionDenials.length,
        guardDecisions: outcome.guard?.decisions ?? null,
        guardDenials: outcome.guard?.denied.length ?? null,
        envelopeValid: outcome.envelope !== null,
        rawPath: outcome.rawPath,
      },
    });
    for (const denial of outcome.guard?.denied ?? []) {
      emit(client, { type: 'guard.denied', actor: { kind: 'system', id: 'guard' }, occurredAt: context.finishedAt, workItemId: context.workItemId, runId: context.runId, payload: denial });
    }
  });
}
