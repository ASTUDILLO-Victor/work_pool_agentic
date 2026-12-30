// The test data of a QA run (QA.txt section 7; WP-ADR-055). Every run gets a data space: a name of
// its own, handed to the suite and to the project's data commands, under which the run creates
// whatever it needs. A project may declare three commands: one prepares the data, one removes it
// and one verifies that nothing is left. They live in the suite repository and run from a checkout
// of its pinned commit, like the suite itself.
//
// The harness never guesses what a run left behind. It records what the project's verification
// said: an environment whose verification failed is not offered again until a person recovers it,
// and one without a verification is recorded as such.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Queryable } from '../db/pool.ts';
import { emit, tx, type Actor } from '../events.ts';
import { addWorktree, removeWorktree } from '../git.ts';
import { checkEnvironment, commandLine, resolveCommand } from '../handlers/context.ts';
import { runProcess } from '../process.ts';
import { redact, resolveSecrets } from '../secrets.ts';

export interface DataCommand {
  command: string;
  /** ${NAMESPACE}, ${ITEM} and ${URL} become the values of each run. */
  args: string[];
  /** Default 10 minutes. */
  timeoutMinutes?: number;
}

export interface TestDataSettings {
  /** How the name of every data space starts. Default "qa". */
  prefix?: string;
  /** Before the suite: creates what the tests need, under the name of the space. */
  prepare?: DataCommand;
  /** After the suite, while the candidate still runs: removes what the run created. */
  cleanup?: DataCommand;
  /** After the cleanup: exits 0 only when nothing of the space is left. */
  verify?: DataCommand;
  /** Secret names handed to these commands only, as environment variables (WP-ADR-021). */
  secrets?: string[];
}

export const DEFAULT_NAMESPACE_PREFIX = 'qa';
export const NAMESPACE_STATUSES = ['open', 'clean', 'dirty', 'unverified', 'written_off'] as const;
export type NamespaceStatus = (typeof NAMESPACE_STATUSES)[number];
export type DataStep = 'prepare' | 'cleanup' | 'verify';
const DATA_STEPS: DataStep[] = ['prepare', 'cleanup', 'verify'];
const DEFAULT_STEP_MINUTES = 10;
const NO_VERIFICATION = 'the project declares no verification of its test data';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Everything wrong with the testData block of a QA profile, in words a person can act on. */
export function testDataProblems(value: unknown): string[] {
  if (!isObject(value)) return ['qa.testData is an object: { prefix?, prepare?, cleanup?, verify?, secrets? }'];
  const problems: string[] = [];
  // The name ends up in user names, e-mail addresses and identifiers of the application: letters and digits only.
  if (value.prefix !== undefined && !(typeof value.prefix === 'string' && /^[a-z][a-z0-9]{0,11}$/.test(value.prefix))) problems.push('qa.testData.prefix starts with a lowercase letter and has up to 12 lowercase letters and digits');
  for (const step of DATA_STEPS) {
    const command = value[step];
    if (command === undefined) continue;
    const valid = isObject(command) && typeof command.command === 'string' && command.command.trim() !== '' && Array.isArray(command.args) && command.args.every((arg) => typeof arg === 'string');
    if (!valid) problems.push(`qa.testData.${step} needs a command and a list of args`);
    else if (command.timeoutMinutes !== undefined && !(typeof command.timeoutMinutes === 'number' && Number.isFinite(command.timeoutMinutes) && command.timeoutMinutes > 0)) problems.push(`qa.testData.${step}.timeoutMinutes is a positive number`);
  }
  if (value.cleanup !== undefined && value.verify === undefined) problems.push('qa.testData.cleanup needs qa.testData.verify: a cleanup nobody checked does not show the environment is clean');
  if (value.secrets !== undefined && !(Array.isArray(value.secrets) && value.secrets.every((name) => typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name)))) problems.push('qa.testData.secrets is a list of secret names');
  return problems;
}

/** A name no other run has: a claim of an item is one run, and its fencing token is never issued twice. */
export function namespaceName(prefix: string, resourceId: string, itemId: string, fencingToken: number): string {
  const digest = crypto.createHash('sha256').update(`${resourceId}\n${itemId}\n${fencingToken}`).digest('hex').slice(0, 10);
  return `${prefix}_${digest}`;
}

export interface DataNamespace {
  id: string;
  workItemId: string;
  projectId: string;
  resourceId: string;
  attempt: number;
  status: NamespaceStatus;
  createdAt: Date;
  closedAt: Date | null;
  details: Record<string, unknown>;
}

interface NamespaceRow {
  id: string;
  work_item_id: string;
  project_id: string;
  resource_id: string;
  attempt: number;
  status: NamespaceStatus;
  created_at: Date;
  closed_at: Date | null;
  details: Record<string, unknown>;
}

const toNamespace = (row: NamespaceRow): DataNamespace => ({
  id: row.id,
  workItemId: row.work_item_id,
  projectId: row.project_id,
  resourceId: row.resource_id,
  attempt: row.attempt,
  status: row.status,
  createdAt: row.created_at,
  closedAt: row.closed_at,
  details: row.details,
});

export class TestDataError extends Error {
  override name = 'TestDataError';
}

/** Data spaces of an environment nobody showed to be empty: a run still holds them, or their verification failed. */
export async function pendingNamespaces(db: Queryable, resourceId: string): Promise<DataNamespace[]> {
  const { rows } = await db.query<NamespaceRow>("SELECT * FROM qa_test_data_namespaces WHERE resource_id = $1 AND status IN ('open', 'dirty') ORDER BY created_at, id", [resourceId]);
  return rows.map(toNamespace);
}

export async function listNamespaces(db: Queryable, filter: { resourceId?: string; workItemId?: string; status?: NamespaceStatus; limit?: number } = {}): Promise<DataNamespace[]> {
  const { rows } = await db.query<NamespaceRow>(
    `SELECT * FROM qa_test_data_namespaces
     WHERE ($1::text IS NULL OR resource_id = $1) AND ($2::text IS NULL OR work_item_id = $2) AND ($3::text IS NULL OR status = $3)
     ORDER BY created_at DESC, id LIMIT $4`,
    [filter.resourceId ?? null, filter.workItemId ?? null, filter.status ?? null, filter.limit ?? 50],
  );
  return rows.map(toNamespace);
}

/**
 * Opens the data space of a run. Refused while the environment holds a space nobody showed to be
 * empty (QA.txt 7.2, "check existing test data"): the new run would inherit that data.
 */
export async function openNamespace(db: Queryable, space: { id: string; workItemId: string; projectId: string; resourceId: string; attempt: number }, now: Date, actor: Actor): Promise<DataNamespace> {
  return tx(db, async (client) => {
    const left = await pendingNamespaces(client, space.resourceId);
    if (left.length > 0) throw new TestDataError(`${space.resourceId} still holds test data nobody showed to be removed (${left.map((entry) => `${entry.id} of ${entry.workItemId}`).join(', ')}): recover the environment first.`);
    const { rows } = await client.query<NamespaceRow>(
      `INSERT INTO qa_test_data_namespaces (id, work_item_id, project_id, resource_id, attempt, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'open', $6) RETURNING *`,
      [space.id, space.workItemId, space.projectId, space.resourceId, space.attempt, now],
    );
    emit(client, { type: 'test_data.namespace_opened', actor, occurredAt: now, projectId: space.projectId, workItemId: space.workItemId, resourceId: space.resourceId, payload: { namespace: space.id, attempt: space.attempt } });
    return toNamespace(rows[0]!);
  });
}

export async function closeNamespace(db: Queryable, id: string, status: Exclude<NamespaceStatus, 'open'>, details: Record<string, unknown>, now: Date, actor: Actor): Promise<DataNamespace> {
  return tx(db, async (client) => {
    const { rows } = await client.query<NamespaceRow>('UPDATE qa_test_data_namespaces SET status = $2, closed_at = $3, details = details || $4::jsonb WHERE id = $1 RETURNING *', [id, status, now, JSON.stringify(details)]);
    if (!rows[0]) throw new TestDataError(`The data space ${id} does not exist.`);
    const closed = toNamespace(rows[0]);
    emit(client, { type: 'test_data.namespace_closed', actor, occurredAt: now, projectId: closed.projectId, workItemId: closed.workItemId, resourceId: closed.resourceId, payload: { namespace: id, status, reason: typeof details.reason === 'string' ? details.reason : null } });
    return closed;
  });
}

export interface DataStepResult {
  step: DataStep;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  ok: boolean;
  durationMs: number;
  outputTail: string;
}

const describeFailure = (result: DataStepResult): string => `"${result.command}" ${result.timedOut ? 'timed out' : result.exitCode === null ? 'could not run' : `exited with ${result.exitCode}`}`;

/** What the suite and the project's data commands learn about the run. */
export function namespaceEnvironment(namespace: Pick<DataNamespace, 'id' | 'workItemId' | 'resourceId'>): Record<string, string> {
  return { QA_NAMESPACE: namespace.id, QA_WORK_ITEM: namespace.workItemId, QA_ENVIRONMENT: namespace.resourceId };
}

interface DataWorkspace {
  settings: TestDataSettings;
  /** The suite repository and its pinned commit: the data commands run from a checkout of it. */
  suite: { repo: string; ref: string };
  appUrl: string;
  /** Where that checkout goes; removed when the last command ends. */
  workDir: string;
}

async function runStep(workspace: DataWorkspace, namespace: DataNamespace, step: DataStep, command: DataCommand): Promise<DataStepResult> {
  const values: Record<string, string> = { NAMESPACE: namespace.id, ITEM: namespace.workItemId, URL: workspace.appUrl };
  const args = command.args.map((arg) => arg.replace(/\$\{(NAMESPACE|ITEM|URL)\}/g, (_, name: string) => values[name]!));
  const line = commandLine({ command: command.command, args: command.args });
  const failed = (message: string): DataStepResult => ({ step, command: line, exitCode: null, timedOut: false, ok: false, durationMs: 0, outputTail: message });
  let secrets: Record<string, string>;
  try {
    secrets = resolveSecrets(workspace.settings.secrets ?? []);
  } catch (error) {
    return failed((error as Error).message);
  }
  try {
    if (!fs.existsSync(workspace.workDir)) addWorktree(workspace.suite.repo, workspace.workDir, { from: workspace.suite.ref });
  } catch (error) {
    return failed(`the suite could not be checked out at ${workspace.suite.ref.slice(0, 12)}: ${(error as Error).message}`.slice(0, 1000));
  }
  try {
    const { file, args: finalArgs } = resolveCommand(command.command, args);
    const result = await runProcess(file, finalArgs, {
      cwd: workspace.workDir,
      timeoutMs: (command.timeoutMinutes ?? DEFAULT_STEP_MINUTES) * 60_000,
      env: { ...checkEnvironment(), ...secrets, ...namespaceEnvironment(namespace), APP_URL: workspace.appUrl, QA_DATA_STEP: step },
    });
    return {
      step,
      command: line,
      exitCode: result.timedOut ? null : result.exitCode,
      timedOut: result.timedOut,
      ok: result.exitCode === 0 && !result.timedOut,
      durationMs: result.durationMs,
      outputTail: redact(`${result.stdout}\n${result.stderr}`.trim().slice(-2000), secrets),
    };
  } catch (error) {
    // The command itself could not be started: a program that is not installed, for example.
    return failed(redact((error as Error).message, secrets));
  }
}

function discard(workspace: DataWorkspace): void {
  // No command ran, so nothing was checked out: the usual case of a project that declares none.
  if (!fs.existsSync(workspace.workDir)) return;
  try {
    removeWorktree(workspace.suite.repo, workspace.workDir);
  } catch {
    // The suite repository is gone or locked: nothing to give back.
  }
}

interface Settlement {
  status: Exclude<NamespaceStatus, 'open'>;
  reason: string | null;
  steps: DataStepResult[];
}

/** Removes what a space holds and asks the project's verification what is left: its answer is the status. */
async function cleanAndVerify(workspace: DataWorkspace, namespace: DataNamespace): Promise<Settlement> {
  const { cleanup, verify } = workspace.settings;
  const steps: DataStepResult[] = [];
  try {
    const cleaned = cleanup ? await runStep(workspace, namespace, 'cleanup', cleanup) : null;
    if (cleaned) steps.push(cleaned);
    if (!verify) return { status: 'unverified', reason: NO_VERIFICATION, steps };
    const verified = await runStep(workspace, namespace, 'verify', verify);
    steps.push(verified);
    if (verified.ok) return { status: 'clean', reason: null, steps };
    const reason = `the verification ${describeFailure(verified)}${cleaned && !cleaned.ok ? `, after the cleanup ${describeFailure(cleaned)}` : ''}`;
    return { status: 'dirty', reason, steps };
  } finally {
    discard(workspace);
  }
}

/** The data space of one QA run, from the moment its environment is ready until its data is settled. */
export class TestDataSession {
  readonly namespace: DataNamespace;
  readonly settings: TestDataSettings;
  /** For the suite: the name of the space and whose it is. */
  readonly env: Record<string, string>;
  readonly steps: DataStepResult[] = [];
  status: NamespaceStatus = 'open';
  reason: string | null = null;
  private readonly workspace: DataWorkspace;
  private readonly db: Queryable;
  private readonly actor: Actor;
  private readonly now: () => Date;

  constructor(db: Queryable, namespace: DataNamespace, workspace: DataWorkspace, actor: Actor, now: () => Date) {
    this.db = db;
    this.namespace = namespace;
    this.workspace = workspace;
    this.settings = workspace.settings;
    this.env = namespaceEnvironment(namespace);
    this.actor = actor;
    this.now = now;
  }

  /** Runs the project's prepare command. Returns why the data could not be prepared, or null. */
  async prepare(): Promise<string | null> {
    if (!this.settings.prepare) return null;
    const result = await runStep(this.workspace, this.namespace, 'prepare', this.settings.prepare);
    this.steps.push(result);
    return result.ok ? null : `${describeFailure(result)}${result.outputTail ? `: ${result.outputTail.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(0, 400)}` : ''}`;
  }

  /** After the tests: cleanup, verification, and the record of what the verification said. */
  async settle(): Promise<NamespaceStatus> {
    if (this.status !== 'open') return this.status;
    const settled = await cleanAndVerify(this.workspace, this.namespace);
    this.steps.push(...settled.steps);
    return this.close(settled.status, settled.reason);
  }

  /** The run stopped before its data could be settled: nobody can say the space is empty. */
  async abandon(why: string): Promise<NamespaceStatus> {
    if (this.status !== 'open') return this.status;
    discard(this.workspace);
    return this.settings.verify ? this.close('dirty', `the run stopped before its test data was verified: ${why}`.slice(0, 500)) : this.close('unverified', NO_VERIFICATION);
  }

  get dirty(): boolean {
    return this.status === 'dirty';
  }

  /** test-data.json of the evidence package. */
  report(): Record<string, unknown> {
    return { namespace: this.namespace.id, environment: this.namespace.resourceId, status: this.status, reason: this.reason, steps: this.steps };
  }

  private async close(status: Exclude<NamespaceStatus, 'open'>, reason: string | null): Promise<NamespaceStatus> {
    this.status = status;
    this.reason = reason;
    await closeNamespace(this.db, this.namespace.id, status, { reason, steps: this.steps.map(({ outputTail: _, ...step }) => step) }, this.now(), this.actor);
    return status;
  }
}

export interface SessionRequest {
  settings: TestDataSettings | undefined;
  suite: { repo: string; ref: string };
  appUrl: string;
  workDir: string;
  item: { id: string; projectId: string; attempts: number };
  resourceId: string;
  fencingToken: number;
}

export async function openTestData(db: Queryable, request: SessionRequest, actor: Actor, now: () => Date): Promise<TestDataSession> {
  const settings = request.settings ?? {};
  const id = namespaceName(settings.prefix ?? DEFAULT_NAMESPACE_PREFIX, request.resourceId, request.item.id, request.fencingToken);
  const namespace = await openNamespace(db, { id, workItemId: request.item.id, projectId: request.item.projectId, resourceId: request.resourceId, attempt: request.item.attempts }, now(), actor);
  return new TestDataSession(db, namespace, { settings, suite: request.suite, appUrl: request.appUrl, workDir: request.workDir }, actor, now);
}

/**
 * A person recovers the environment (WP-ADR-036): the spaces nobody showed to be empty are cleaned
 * and verified again, against the environment as it is now. Returns what still stands in the way.
 */
export async function settlePending(db: Queryable, request: { settings: TestDataSettings | undefined; suite: { repo: string; ref: string }; appUrl: string; workDir: string; resourceId: string }, actor: Actor, now: () => Date): Promise<string[]> {
  const settings = request.settings ?? {};
  const reasons: string[] = [];
  for (const namespace of await pendingNamespaces(db, request.resourceId)) {
    if (!settings.verify) {
      // Nothing can prove it either way. A run that was only interrupted is recorded as it would have ended.
      if (namespace.status === 'open') await closeNamespace(db, namespace.id, 'unverified', { reason: NO_VERIFICATION }, now(), actor);
      else reasons.push(`the test data of ${namespace.id} (QA ${namespace.workItemId}) cannot be verified: the project declares no verification now`);
      continue;
    }
    const settled = await cleanAndVerify({ settings, suite: request.suite, appUrl: request.appUrl, workDir: path.join(request.workDir, namespace.id) }, namespace);
    const steps = settled.steps.map(({ outputTail: _, ...step }) => step);
    await closeNamespace(db, namespace.id, settled.status, { reason: settled.reason, recovery: { by: actor.id, steps } }, now(), actor);
    if (settled.status === 'dirty') reasons.push(`the test data of ${namespace.id} (QA ${namespace.workItemId}) is still there: ${settled.reason}`);
  }
  return reasons;
}

/** A person releases the environment on their word: the spaces nobody showed to be empty are theirs to answer for. */
export async function writeOffPending(db: Queryable, resourceId: string, person: string, note: string, now: Date, actor: Actor): Promise<string[]> {
  const written: string[] = [];
  for (const namespace of await pendingNamespaces(db, resourceId)) {
    await closeNamespace(db, namespace.id, 'written_off', { reason: `released by ${person} without verification: ${note}` }, now, actor);
    written.push(namespace.id);
  }
  return written;
}
