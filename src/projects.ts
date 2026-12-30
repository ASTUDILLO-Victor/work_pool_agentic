// Project registry: the profile the harness needs to work on a repository. Since workers run with no
// settings source, the project context reaches the agent from here, not from the repository's CLAUDE.md.
import type { CodeHostProfile } from './codehost/types.ts';
import type { Queryable } from './db/pool.ts';
import { emit, SYSTEM, tx, type Actor } from './events.ts';
import type { KnowledgeProfile } from './knowledge/types.ts';
import type { Effort } from './provider/types.ts';
import type { Environment, EvidenceSettings, SuiteProfile, VerificationLevel } from './qa/adapters.ts';
import type { TestDataSettings } from './qa/test-data.ts';
import type { Check, Risk } from './queue.ts';
import type { QueueSettings } from './queue-classes.ts';
import type { RetentionSettings } from './retention.ts';
import type { TrackerProfile } from './tracker/types.ts';
import type { Upstream } from './upstream.ts';

export interface AgentSettings {
  effort: Effort;
  budgetUsd: number;
  timeoutMinutes: number;
}

export interface QaProfile {
  suite: SuiteProfile;
  environment: Omit<Environment, 'url'>;
  /** Lowest verification level that lets QA judge a change, per risk (QA.txt v1.1 section 5). Default MACHINE_VERIFIED. */
  minimumLevel?: Partial<Record<Risk, VerificationLevel>>;
  /** The agent that classifies the cause of each failed QA test (WP-ADR-034). Default DEFAULT_LEAD_SETTINGS. */
  lead?: AgentSettings;
  /** How a run prepares, removes and verifies its test data (WP-ADR-055). Without it, a run only gets the name of its data space. */
  testData?: TestDataSettings;
  /** What a run keeps of what it saw: screenshots, videos, traces, and how much of it (WP-ADR-057). */
  evidence?: EvidenceSettings;
  /**
   * What marks a smoke test: a text in its name, or one of its tags (WP-ADR-056). A failure an open
   * ticket explains is excused only when the smoke passed. Default: the rest of the run is the smoke.
   */
  smoke?: string[];
}

/** Classifying failures reads a diff, a few tests and logs; it writes and runs nothing. */
export const DEFAULT_LEAD_SETTINGS: AgentSettings = { effort: 'medium', budgetUsd: 1, timeoutMinutes: 10 };

/** A command the harness runs in every fresh worktree before an agent works there, such as `npm ci`. */
export interface SetupCommand extends Check {
  /** Secret names passed to this command only, as environment variables (WP-ADR-021). */
  secrets?: string[];
  timeoutMinutes?: number;
}

export interface ProjectProfile {
  repo: string;
  defaultBranch: string;
  /**
   * Set when the repository belongs to a team (WP-ADR-032): the default branch mirrors this upstream
   * and nothing approved is merged into it locally.
   */
  upstream?: Upstream;
  /** Stack, conventions and rules; appended to the system prompt of every run. */
  context: string;
  /** Repository files appended to that context, such as the CLAUDE.md of the service. */
  contextFiles?: string[];
  setup?: SetupCommand[];
  /** testFiles: globs of the test files whose assertions an agent may never reduce (WP-ADR-022). */
  dev: AgentSettings & { checks: Check[]; scopeAllow: string[]; scopeDeny: string[]; risk: Risk; maxDiffLines?: number; testFiles?: string[] };
  review: AgentSettings;
  /** The agent that turns a request into an OpenSpec change (WP-ADR-028). Default DEFAULT_SPEC_SETTINGS. */
  spec?: AgentSettings;
  qa?: QaProfile;
  /** Where the team registers product bugs (WP-ADR-031). Without one, a finding stays in the harness only. */
  tracker?: TrackerProfile;
  /** How the project writes its tickets (WP-ADR-046): the template of their text. Default: the one shipped with the harness. */
  tickets?: TicketSettings;
  /** Its queue classes and how many of its items may be in hand at once (WP-ADR-049). Default: the classes of the harness, no limit. */
  queue?: QueueSettings;
  /** What the team wrote down about the project (WP-ADR-050). Without one, agents work from the code and the context alone. */
  knowledge?: KnowledgeProfile;
  /** Where the team keeps its merge requests and pipelines (WP-ADR-052). Without one, QA is asked for by branch. */
  codeHost?: CodeHostProfile;
  /** How long the evidence and the logs of its items are kept on disk (WP-ADR-058). Default: 90 and 180 days. */
  retention?: RetentionSettings;
}

export interface TicketSettings {
  /** The template file: a full path, or one under the harness repository. */
  template: string;
}

/** Writing a specification is read-heavy and worth thinking about; it runs no code. */
export const DEFAULT_SPEC_SETTINGS: AgentSettings = { effort: 'high', budgetUsd: 3, timeoutMinutes: 20 };

export interface Project {
  id: string;
  profile: ProjectProfile;
}

export async function upsertProject(db: Queryable, id: string, profile: ProjectProfile, now: Date, actor: Actor = SYSTEM): Promise<void> {
  await tx(db, async (client) => {
    await client.query(
      `INSERT INTO projects (id, profile, created_at, updated_at) VALUES ($1, $2, $3, $3)
       ON CONFLICT (id) DO UPDATE SET profile = EXCLUDED.profile, updated_at = EXCLUDED.updated_at`,
      [id, profile, now],
    );
    emit(client, { type: 'project.registered', actor, occurredAt: now, projectId: id, payload: { repo: profile.repo, qa: Boolean(profile.qa) } });
  });
}

export async function getProject(db: Queryable, id: string): Promise<Project | null> {
  const { rows } = await db.query<{ id: string; profile: ProjectProfile }>('SELECT id, profile FROM projects WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function requireProject(db: Queryable, id: string): Promise<Project> {
  const project = await getProject(db, id);
  if (!project) throw new Error(`Project ${id} is not registered.`);
  return project;
}
