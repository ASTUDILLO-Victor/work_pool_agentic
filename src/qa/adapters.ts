// Contracts of the QA adapters. The QA handler only knows these; Docker Compose, node:test and
// k0lmena are the implementations so far, a manual deployment comes later behind the same contracts.

export interface Environment {
  resourceId: string;
  url: string;
  composeFile: string;
  port: number;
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
  /** Harness files copied into the build checkout: destination in the checkout -> source under the harness repo. */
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

export interface SuiteResult {
  exitCode: number | null;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  failures: FailedTest[];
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
    };

export type SuiteKind = SuiteProfile['kind'];

export interface SuiteAdapter {
  readonly name: string;
  run(suite: SuiteProfile, appUrl: string, workDir: string): Promise<SuiteResult>;
}

export interface QaAdapters {
  deploy: DeployAdapter;
  /** One adapter per suite kind this worker can run. */
  suites: Partial<Record<SuiteKind, SuiteAdapter>>;
}
