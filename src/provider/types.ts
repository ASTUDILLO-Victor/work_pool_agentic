import type { ResultEnvelope } from './envelope.ts';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * How the agent is isolated from the personal configuration of the machine:
 * - project-settings: only project settings, no MCP servers from elsewhere, no slash commands.
 * - safe-mode: every customization off (CLAUDE.md, skills, plugins, hooks, MCP, output styles).
 */
export type Isolation = 'project-settings' | 'safe-mode';

export interface RunRequest {
  runId: string;
  cwd: string;
  prompt: string;
  model: string;
  effort: Effort;
  allowedTools: string[];
  maxBudgetUsd: number;
  timeoutMs: number;
  isolation: Isolation;
  /** Directory where the raw output of the run is kept. */
  rawDir: string;
}

export type RunStatus = 'ok' | 'error' | 'timeout' | 'budget_exceeded' | 'usage_limit' | 'no_json';
export type EnvelopeSource = 'structured_output' | 'result_json' | 'result_embedded' | 'none';

export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
}

export interface PermissionDenial {
  tool: string;
  input: string;
}

export interface RunOutcome {
  status: RunStatus;
  exitCode: number | null;
  durationMs: number;
  providerDurationMs: number | null;
  subtype: string | null;
  numTurns: number | null;
  costUsd: number | null;
  usage: TokenUsage;
  modelIds: string[];
  permissionDenials: PermissionDenial[];
  envelope: ResultEnvelope | null;
  envelopeSource: EnvelopeSource;
  envelopeProblems: string[];
  /** Short error text for the run record; the full output is in rawPath. */
  errorText: string | null;
  /** Provider-specific facts worth keeping with the run (cost basis, cache lifetimes, stop reasons). */
  details: Record<string, unknown>;
  rawPath: string;
}

export interface Provider {
  readonly name: string;
  run(request: RunRequest): Promise<RunOutcome>;
}
