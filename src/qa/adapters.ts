// Contracts of the QA adapters. The QA handler only knows these; Docker Compose, node:test and
// k0lmena are the implementations so far. A manual deployment has no deploy() at all: a person
// deploys, and the harness requests, holds, checks and records it (src/qa/deploy-manual.ts).
import type { Risk } from '../queue.ts';

/**
 * A person deploys this environment (QA.txt v1.1 section 2, mode human_out_of_band; WP-ADR-033).
 * In the steps, ${COMMIT}, ${BRANCH}, ${REPO} and ${URL} become the values of each request.
 */
export interface ManualDeployment {
  /** The runbook the operator follows, one step per entry. */
  steps: string[];
  /** A deployment request nobody claims within this time is cancelled. Default 24 hours. */
  requestHours?: number;
  /** How long a claim holds the environment before it is flagged overdue. Default 120 minutes. */
  deployMinutes?: number;
}

export interface Environment {
  resourceId: string;
  url: string;
  /** Docker Compose deployment only. */
  composeFile?: string;
  /** Docker Compose deployment only: the host port the stack publishes. */
  port?: number;
  /** Set when a person deploys instead of the harness. */
  manual?: ManualDeployment;
  readyPath: string;
  versionPath: string;
  readyTimeoutSeconds: number;
  /**
   * How the deployed commit is proven. version-endpoint: the application reports it (MACHINE_VERIFIED).
   * image-label: the running container's image carries the commit label set by the harness build
   * (ARTIFACT_VERIFIED), for services without a version endpoint.
   */
  verification?: 'version-endpoint' | 'image-label';
  /** Compose service that runs the application (image-label verification). Default "app". */
  service?: string;
  /** Build files copied into the build checkout: destination in the checkout -> source, a full path or one under the harness repo. */
  overlay?: Record<string, string>;
  /** Secret names the build needs, passed to docker compose as environment variables (WP-ADR-021). */
  buildSecrets?: string[];
  /** Limit for build plus start. Default 10 minutes. */
  deployTimeoutMinutes?: number;
  /**
   * Recreate every container and its anonymous volumes on each deployment, so an environment with
   * state (a database) starts from its seed every time instead of from the previous run (WP-ADR-030).
   */
  recreate?: boolean;
}

export type VerificationLevel = 'MACHINE_VERIFIED' | 'ARTIFACT_VERIFIED' | 'OPERATOR_ATTESTED' | 'UNVERIFIED';

const LEVEL_RANK: Record<VerificationLevel, number> = { UNVERIFIED: 0, OPERATOR_ATTESTED: 1, ARTIFACT_VERIFIED: 2, MACHINE_VERIFIED: 3 };

export function levelAtLeast(level: VerificationLevel, minimum: VerificationLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[minimum];
}

/**
 * Lowest level that lets QA judge a change of this risk. Default MACHINE_VERIFIED. An R3 change needs
 * the exact identity of what runs, so an operator's word is never enough for it, whatever the profile
 * says (QA.txt v1.1 section 2.3).
 */
export function minimumLevelFor(minimums: Partial<Record<Risk, VerificationLevel>> | undefined, risk: Risk): VerificationLevel {
  const configured = minimums?.[risk] ?? 'MACHINE_VERIFIED';
  return risk === 'R3' && !levelAtLeast(configured, 'ARTIFACT_VERIFIED') ? 'ARTIFACT_VERIFIED' : configured;
}

export interface DeployResult {
  ok: boolean;
  durationMs: number;
  outputTail: string;
}

export interface Verification {
  ready: boolean;
  level: VerificationLevel;
  reportedCommit: string | null;
  version: unknown;
}

export interface DeployAdapter {
  readonly name: string;
  /** Puts exactly `commit` of `repo` on the environment. */
  deploy(environment: Environment, repo: string, commit: string, workDir: string): Promise<DeployResult>;
  /** Waits until ready, then compares the commit the application reports with the expected one. */
  verify(environment: Environment, commit: string): Promise<Verification>;
  healthy(environment: Environment): Promise<boolean>;
  logs(environment: Environment): Promise<string>;
}

export interface FailedTest {
  name: string;
  message: string;
}

/** A report the suite produced, kept in the evidence package as it came. */
export interface SuiteReport {
  name: string;
  kind: string;
  content: string;
}

/** Everything wrong with the smoke marks of a QA profile (WP-ADR-056). */
export function smokeProblems(value: unknown): string[] {
  return Array.isArray(value) && value.length > 0 && value.every((mark) => typeof mark === 'string' && mark.trim() !== '')
    ? []
    : ['qa.smoke is a list of texts: a test is a smoke test when its name contains one of them, or one of its tags is one of them'];
}

/** How one test of a run ended, by its last attempt. */
export interface TestOutcome {
  name: string;
  outcome: 'passed' | 'failed' | 'blocked' | 'skipped';
  /** It passed only on a retry. */
  flaky?: boolean;
  /** The tags of the scenario, where the runner has them (Cucumber). */
  tags?: string[];
}

export interface SuiteResult {
  exitCode: number | null;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  failures: FailedTest[];
  /** Every test of the run, where the runner reports them one by one: what tells the smoke tests apart (WP-ADR-056). */
  tests?: TestOutcome[];
  /** Tests that could not run as written (undefined, ambiguous or pending steps): a defect of the suite, not of the product. */
  blocked?: FailedTest[];
  /** Tests that passed only on a retry (WORK-POOL-AGENT.md section 7.4). */
  flaky?: string[];
  reports: SuiteReport[];
  output: string;
  durationMs: number;
  /** The suite could not be prepared (its dependencies did not install, for example): nothing was tested. */
  setupError?: string;
}

/** A suite repository pinned at a commit: never its latest version. */
export type SuiteProfile =
  | { kind: 'node-test'; repo: string; ref: string }
  | {
      kind: 'k0lmena';
      repo: string;
      ref: string;
      /** Where k0lmena lives in the suite repository. Default "herramientas/k0lmena", as `k0lmenia init` leaves it. */
      dir?: string;
      /** Cucumber profile of the suite's cucumber.js, such as "api" or "web". */
      profile: string;
      /** Cucumber tag expression; @bloqueado scenarios stay out whatever it says. */
      tags?: string;
      /** Browser of the web profile. Default "chromium": an empty value would run three. */
      browser?: string;
      /**
       * How many times a failed scenario runs again. One that then passes is flaky, and caps the verdict
       * at PASSED_WITH_WARNINGS (section 7.4). Default: what the suite's own cucumber.js says.
       */
      retries?: number;
    };

export type SuiteKind = SuiteProfile['kind'];

export interface SuiteRunOptions {
  /** Variables of this run for the tests, such as the name of its data space (WP-ADR-055). */
  env?: Record<string, string>;
}

export interface SuiteAdapter {
  readonly name: string;
  run(suite: SuiteProfile, appUrl: string, workDir: string, options?: SuiteRunOptions): Promise<SuiteResult>;
}

export interface QaAdapters {
  deploy: DeployAdapter;
  /** One adapter per suite kind this worker can run. */
  suites: Partial<Record<SuiteKind, SuiteAdapter>>;
}
