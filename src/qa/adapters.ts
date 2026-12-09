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
}

export type VerificationLevel = 'MACHINE_VERIFIED' | 'ARTIFACT_VERIFIED' | 'OPERATOR_ATTESTED' | 'UNVERIFIED';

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
