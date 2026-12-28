import type { GuardPolicy } from '../guard/policy.ts';
import type { ResultEnvelope } from './envelope.ts';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * How the agent is isolated from the configuration of the machine and of the repository:
 * - harness-only: no settings source at all (neither user nor project); only what the harness
 *   passes with --settings, which is how the guard hook is loaded (WP-ADR-014). Hooks committed
 *   in the repository under work do not run.
 * - project-settings: project settings only. The repository's own hooks DO run.
 * - safe-mode: every customization off, including hooks passed with --settings (no guard).
 */
export type Isolation = 'harness-only' | 'project-settings' | 'safe-mode';

/** The guard rules of one run; the provider adds the log path. */
export type RunGuard = Omit<GuardPolicy, 'version' | 'logPath'>;

export interface GuardSummary {
  decisions: number;
  denied: Array<{ tool: string | null; rule: string; reason: string; target?: string }>;
}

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
  /** Text appended to the system prompt: the project profile the harness provides. */
  appendSystemPrompt?: string;
  /** When present, every tool call goes through the policy guard. */
  guard?: RunGuard;
  /** Variables the harness adds for this run's commands, such as a tool's telemetry opt-out. Never secrets. */
  env?: Record<string, string>;
}

/** guard_unavailable: the guard hook never decided on any tool call, so nothing the agent did was checked. */
export type RunStatus = 'ok' | 'error' | 'timeout' | 'budget_exceeded' | 'usage_limit' | 'no_json' | 'guard_unavailable';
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
  /** What the policy guard decided, when the run had one. */
  guard: GuardSummary | null;
  rawPath: string;
}

export interface Provider {
  readonly name: string;
  run(request: RunRequest): Promise<RunOutcome>;
}
