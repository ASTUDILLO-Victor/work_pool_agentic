// Contracts of the QA adapters. The QA handler only knows these; Docker Compose and node:test are
// the first implementations, a manual deployment or k0lmena come later behind the same contracts.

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

export interface SuiteResult {
  exitCode: number | null;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  failures: FailedTest[];
  junitXml: string;
  output: string;
  durationMs: number;
}

export interface SuiteAdapter {
  readonly name: string;
  run(suite: { repo: string; ref: string }, appUrl: string, workDir: string): Promise<SuiteResult>;
}

export interface QaAdapters {
  deploy: DeployAdapter;
  suite: SuiteAdapter;
}
