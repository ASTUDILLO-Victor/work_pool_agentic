// Runs Claude Code without a user interface (`claude -p`) and turns its JSON output into a RunOutcome.
// Ported from C:\QA-Workstation\herramientas\k0lmenIA\scripts\evaluar_agentes.py (comando_claude, correr_claude)
// and AmbienteErpIA\.claude\tooling\probar-permisos.mjs (prompt on stdin, permission_denials, usage limits).
import fs from 'node:fs';
import path from 'node:path';
import { envFilePath, readEnvFile, REPO_ROOT } from '../config.ts';
import type { GuardPolicy } from '../guard/policy.ts';
import { runProcess, type ProcessResult } from '../process.ts';
import { configuredSecretNames, withoutSecretVariables } from '../secrets.ts';
import { envelopeProblems, RESULT_SCHEMA_JSON, type ResultEnvelope } from './envelope.ts';
import type { EnvelopeSource, GuardSummary, PermissionDenial, Provider, RunOutcome, RunRequest, RunStatus, TokenUsage } from './types.ts';

const USAGE_LIMIT = /session limit|usage limit|rate limit|resets \d|limit reached/i;
const GUARD_HOOK = path.join(REPO_ROOT, 'src', 'guard', 'hook.ts');
const forward = (p: string) => p.replace(/\\/g, '/');

/**
 * Settings passed with --settings: only the guard hook, on every tool (WP-ADR-045).
 *
 * The hook is spawned directly, with no shell (`args` present: the exec form): the Node that runs the
 * harness, and the script as its one argument. A shell is one more process to start for every tool
 * call, and on Windows Claude Code has to find Git Bash or fall back to PowerShell; on a busy
 * machine that alone outlasted the limit and no call was ever decided.
 *
 * `onFailure: "block"`: by default a PreToolUse hook that times out or fails does not block the
 * call, which goes on through the normal permission flow, unguarded. The guard fails closed, so
 * Claude Code must too.
 */
export function guardSettings(hook = GUARD_HOOK, timeoutSeconds = guardTimeoutSeconds()): Record<string, unknown> {
  return {
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: process.execPath, args: [forward(hook)], timeout: timeoutSeconds, onFailure: 'block' }] }],
    },
  };
}

export const DEFAULT_GUARD_TIMEOUT_SECONDS = 60;

/**
 * How long one guard decision may take. The hook is a new process for every tool call, and on a
 * slow or busy machine starting a shell and Node alone takes seconds: a tight limit fails whole runs
 * that did nothing wrong. A longer one costs no safety, because a call the guard did not decide on is
 * never allowed. HARNESS_GUARD_TIMEOUT_SECONDS changes it.
 */
export function guardTimeoutSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.HARNESS_GUARD_TIMEOUT_SECONDS ?? readEnvFile(envFilePath(env))?.HARNESS_GUARD_TIMEOUT_SECONDS);
  return Number.isFinite(configured) && configured >= 5 && configured <= 600 ? Math.round(configured) : DEFAULT_GUARD_TIMEOUT_SECONDS;
}

export function buildArgs(request: RunRequest, schemaJson = RESULT_SCHEMA_JSON, settingsPath?: string): string[] {
  const args = [
    '-p',
    '--output-format', 'json',
    '--model', request.model,
    '--effort', request.effort,
    '--max-budget-usd', String(request.maxBudgetUsd),
    // Edits inside the working directory are accepted; anything that would ask for permission is denied.
    '--permission-mode', 'acceptEdits',
    '--permission-prompts', 'none',
    '--no-session-persistence',
    '--json-schema', schemaJson,
  ];
  if (request.allowedTools.length > 0) args.push('--allowedTools', request.allowedTools.join(','));
  if (request.isolation === 'safe-mode') args.push('--safe-mode');
  else args.push('--setting-sources', request.isolation === 'harness-only' ? '' : 'project', '--strict-mcp-config', '--disable-slash-commands');
  if (settingsPath) args.push('--settings', settingsPath);
  if (request.appendSystemPrompt) args.push('--append-system-prompt', request.appendSystemPrompt);
  return args;
}

export function readGuardLog(logPath: string): GuardSummary {
  if (!fs.existsSync(logPath)) return { decisions: 0, denied: [] };
  const entries = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { tool: string | null; decision: string; rule: string; reason: string; target?: string });
  return {
    decisions: entries.length,
    denied: entries.filter((e) => e.decision === 'deny').map(({ tool, rule, reason, target }) => ({ tool, rule, reason, ...(target ? { target } : {}) })),
  };
}

/**
 * The agent must not inherit the variables of a Claude Code session this process may run in, nor any
 * credential or harness setting (WP-ADR-021).
 */
const NOT_FOR_AGENTS = /^CLAUDECODE$|^CLAUDE_CODE_|^CLAUDE_EFFORT$|^CLAUDE_PID$|^HARNESS_|^NPM_TOKEN$|^NODE_AUTH_TOKEN$|^npm_config_|^REDMINE_|^NPMRC$/i;

export function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  // Whatever a project named as a secret (a tracker token, the token of a knowledge base) is not the agent's either.
  for (const [key, value] of Object.entries(withoutSecretVariables(env, configuredSecretNames(env)))) {
    if (NOT_FOR_AGENTS.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

const asNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface ParsedOutput {
  json: Record<string, unknown> | null;
  subtype: string | null;
  isError: boolean;
  resultText: string | null;
  costUsd: number | null;
  numTurns: number | null;
  providerDurationMs: number | null;
  usage: TokenUsage;
  modelIds: string[];
  permissionDenials: PermissionDenial[];
  envelope: unknown;
  envelopeSource: EnvelopeSource;
  details: Record<string, unknown>;
}

/** Facts that explain the numbers: whether the cost is a list price, how long the cache lives, why the run stopped. */
function detailsOf(json: Record<string, unknown>): Record<string, unknown> {
  const usage = isRecord(json.usage) ? json.usage : {};
  const cacheCreation = isRecord(usage.cache_creation) ? usage.cache_creation : {};
  const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  const firstModel = isRecord(json.modelUsage) ? Object.values(json.modelUsage).find(isRecord) : undefined;
  return {
    terminalReason: json.terminal_reason ?? null,
    stopReason: json.stop_reason ?? null,
    costBasis: firstModel?.costBasis ?? null,
    cacheWrite1hTokens: asNumber(cacheCreation.ephemeral_1h_input_tokens),
    cacheWrite5mTokens: asNumber(cacheCreation.ephemeral_5m_input_tokens),
    thinkingTokens: asNumber(outputDetails.thinking_tokens),
    apiDurationMs: asNumber(json.duration_api_ms),
    apiErrorStatus: json.api_error_status ?? null,
  };
}

function extractEnvelope(json: Record<string, unknown>, resultText: string | null): { envelope: unknown; source: EnvelopeSource } {
  if (isRecord(json.structured_output)) return { envelope: json.structured_output, source: 'structured_output' };
  if (resultText) {
    try {
      return { envelope: JSON.parse(resultText), source: 'result_json' };
    } catch {
      const start = resultText.indexOf('{');
      const end = resultText.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          return { envelope: JSON.parse(resultText.slice(start, end + 1)), source: 'result_embedded' };
        } catch {
          // No usable JSON in the text.
        }
      }
    }
  }
  return { envelope: null, source: 'none' };
}

export function parseOutput(stdout: string): ParsedOutput {
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    json = isRecord(parsed) ? parsed : null;
  } catch {
    json = null;
  }
  const empty: TokenUsage = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null };
  if (!json) {
    return { json: null, subtype: null, isError: true, resultText: null, costUsd: null, numTurns: null, providerDurationMs: null, usage: empty, modelIds: [], permissionDenials: [], envelope: null, envelopeSource: 'none', details: {} };
  }

  const resultText = typeof json.result === 'string' ? json.result : null;
  const usage = isRecord(json.usage)
    ? {
        inputTokens: asNumber(json.usage.input_tokens),
        outputTokens: asNumber(json.usage.output_tokens),
        cacheReadTokens: asNumber(json.usage.cache_read_input_tokens),
        cacheCreationTokens: asNumber(json.usage.cache_creation_input_tokens),
      }
    : empty;
  const permissionDenials = Array.isArray(json.permission_denials)
    ? json.permission_denials.filter(isRecord).map((denial) => {
        const input = isRecord(denial.tool_input) ? denial.tool_input : {};
        return { tool: String(denial.tool_name ?? 'unknown'), input: String(input.file_path ?? input.command ?? input.path ?? '') };
      })
    : [];
  const { envelope, source } = extractEnvelope(json, resultText);
  return {
    json,
    subtype: typeof json.subtype === 'string' ? json.subtype : null,
    isError: json.is_error === true,
    resultText,
    costUsd: asNumber(json.total_cost_usd),
    numTurns: asNumber(json.num_turns),
    providerDurationMs: asNumber(json.duration_ms),
    usage,
    modelIds: isRecord(json.modelUsage) ? Object.keys(json.modelUsage) : [],
    permissionDenials,
    envelope,
    envelopeSource: source,
    details: detailsOf(json),
  };
}

export function classify(parsed: ParsedOutput, result: Pick<ProcessResult, 'timedOut' | 'stderr'>): RunStatus {
  if (result.timedOut) return 'timeout';
  const text = `${parsed.resultText ?? ''}\n${result.stderr}`;
  if (!parsed.json) return USAGE_LIMIT.test(text) ? 'usage_limit' : 'no_json';
  if (parsed.subtype && /budget/i.test(parsed.subtype)) return 'budget_exceeded';
  if (parsed.isError && USAGE_LIMIT.test(text)) return 'usage_limit';
  if (parsed.isError || (parsed.subtype !== null && parsed.subtype !== 'success')) return 'error';
  return 'ok';
}

function shortError(status: RunStatus, parsed: ParsedOutput, result: ProcessResult): string | null {
  if (status === 'ok') return null;
  const errors = Array.isArray(parsed.json?.errors) ? parsed.json.errors.map(String).join('; ') : '';
  const text = errors || parsed.resultText || result.stderr || result.stdout;
  return `${status}${parsed.subtype ? ` (${parsed.subtype})` : ''}: ${text.trim().slice(-400)}`;
}

export class ClaudeHeadlessProvider implements Provider {
  readonly name = 'claude-headless';
  readonly executable: string;

  constructor(executable = 'claude') {
    this.executable = executable;
  }

  async run(request: RunRequest): Promise<RunOutcome> {
    fs.mkdirSync(request.rawDir, { recursive: true });
    const base = path.join(request.rawDir, request.runId.replace(/[^\w.-]/g, '_'));
    const env = { ...childEnvironment(), ...request.env };

    let settingsPath: string | undefined;
    let guardLog: string | undefined;
    if (request.guard) {
      if (request.isolation === 'safe-mode') throw new Error('safe-mode ignores hooks from --settings: a guarded run needs harness-only isolation.');
      guardLog = `${base}.guard.jsonl`;
      const policy: GuardPolicy = { version: 1, ...request.guard, logPath: guardLog };
      const policyPath = `${base}.guard-policy.json`;
      settingsPath = `${base}.settings.json`;
      fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2));
      fs.writeFileSync(settingsPath, JSON.stringify(guardSettings(), null, 2));
      fs.rmSync(guardLog, { force: true });
      env.HARNESS_GUARD_POLICY = policyPath;
    }

    const args = buildArgs(request, RESULT_SCHEMA_JSON, settingsPath);
    // The schema is long and identical for every run: it is recorded once in the schema file, not here.
    fs.writeFileSync(`${base}.request.json`, JSON.stringify({ args: args.map((a) => (a === RESULT_SCHEMA_JSON ? '<result-schema.json>' : a)), cwd: request.cwd, prompt: request.prompt }, null, 2));

    const result = await runProcess(this.executable, args, { cwd: request.cwd, input: request.prompt, timeoutMs: request.timeoutMs, env });
    fs.writeFileSync(`${base}.stdout.json`, result.stdout);
    if (result.stderr) fs.writeFileSync(`${base}.stderr.txt`, result.stderr);

    const parsed = parseOutput(result.stdout);
    let status = classify(parsed, result);
    let errorText = shortError(status, parsed, result);
    const guard = guardLog ? readGuardLog(guardLog) : null;
    // The structured result itself goes through the hook, so a guarded run that finished with no
    // decision at all means the hook never ran: nothing the agent did was checked. That is this
    // machine failing (a hook that timed out, a shell that did not start), not the change: the
    // run is not trusted, and it is tried again later instead of sending the work back (WP-ADR-037).
    if (guard && guard.decisions === 0 && status === 'ok') {
      status = 'guard_unavailable';
      errorText = `guard_unavailable: the guard hook never ran (limit ${guardTimeoutSeconds()} s per call), so the run cannot be trusted`;
    }
    const problems = parsed.envelopeSource === 'none' ? ['no envelope in the output'] : envelopeProblems(parsed.envelope);
    return {
      status,
      guard,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      providerDurationMs: parsed.providerDurationMs,
      subtype: parsed.subtype,
      numTurns: parsed.numTurns,
      costUsd: parsed.costUsd,
      usage: parsed.usage,
      modelIds: parsed.modelIds,
      permissionDenials: parsed.permissionDenials,
      envelope: problems.length === 0 ? (parsed.envelope as ResultEnvelope) : null,
      envelopeSource: parsed.envelopeSource,
      envelopeProblems: problems,
      errorText,
      details: parsed.details,
      rawPath: `${base}.stdout.json`,
    };
  }
}
