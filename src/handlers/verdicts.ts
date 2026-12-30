// Verdicts are computed by code from verifiable facts (WORK-POOL-AGENT.md section 7.1). What the
// agent declares is one input, never the deciding one.
import type { ResultEnvelope } from '../provider/envelope.ts';
import type { RunStatus } from '../provider/types.ts';
import { levelAtLeast, type SuiteResult, type VerificationLevel } from '../qa/adapters.ts';
import type { Verdict } from '../queue.ts';

export interface CheckResult {
  command: string;
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  outputTail: string;
}

export interface DevEvidence {
  runStatus: RunStatus;
  envelope: ResultEnvelope | null;
  checks: CheckResult[];
  changed: string[];
  outOfScope: string[];
  /** Lines added plus removed; checked against the team's limit when the project sets one. */
  diffLines?: number;
  maxDiffLines?: number;
  /** Existing test files that lost assertions or gained skipped tests (see test-integrity.ts). */
  weakenedTests?: string[];
}

export interface DevJudgement {
  verdict: Verdict;
  status: 'completed' | 'failed' | 'blocked';
  reasons: string[];
}

// The machine or the provider failed, not the change: these are tried again later, never sent back as rework.
const INFRA_STATUSES: RunStatus[] = ['timeout', 'usage_limit', 'guard_unavailable'];

/**
 * WP-ADR-016. PASSED needs every fact: the run finished, the harness ran the checks and they pass,
 * the change stays in scope and the agent did not say it could not verify its work. An agent that
 * could not verify gets PASSED_WITH_WARNINGS at most, even when the harness checks pass.
 */
export function deriveDevVerdict(evidence: DevEvidence): DevJudgement {
  if (INFRA_STATUSES.includes(evidence.runStatus)) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: [`the agent run ended with ${evidence.runStatus}`] };
  if (evidence.runStatus !== 'ok') return { verdict: 'FAILED', status: 'failed', reasons: [`the agent run ended with ${evidence.runStatus}`] };
  if (!evidence.envelope) return { verdict: 'FAILED', status: 'failed', reasons: ['the agent returned no valid result envelope'] };
  if (evidence.envelope.status === 'blocked') return { verdict: 'BLOCKED', status: 'blocked', reasons: ['the agent declared itself blocked', ...evidence.envelope.limits] };

  const reasons: string[] = [];
  if (evidence.changed.length === 0) reasons.push('the agent changed no file');
  if (evidence.outOfScope.length > 0) reasons.push(`files changed outside the scope: ${evidence.outOfScope.join(', ')}`);
  if (evidence.maxDiffLines !== undefined && (evidence.diffLines ?? 0) > evidence.maxDiffLines) {
    reasons.push(`the change has ${evidence.diffLines} lines added or removed, over the project limit of ${evidence.maxDiffLines}`);
  }
  for (const weakened of evidence.weakenedTests ?? []) reasons.push(`a test was weakened: ${weakened}`);
  for (const check of evidence.checks.filter((c) => !c.passed)) {
    reasons.push(`check "${check.command}" ${check.timedOut ? 'timed out' : `exited with ${check.exitCode}`}`);
  }
  if (evidence.envelope.validation === 'fail') reasons.push('the agent reported that its own validation failed');
  if (reasons.length > 0) return { verdict: 'FAILED', status: 'failed', reasons };

  if (evidence.envelope.validation === 'not_verifiable' || evidence.envelope.status === 'partial') {
    return { verdict: 'PASSED_WITH_WARNINGS', status: 'completed', reasons: [`the agent reported ${evidence.envelope.status}/${evidence.envelope.validation}; only the harness checks back the change`] };
  }
  return { verdict: 'PASSED', status: 'completed', reasons: [] };
}

/** The review agent judges; its run status and envelope map to a verdict. */
export function deriveReviewVerdict(runStatus: RunStatus, envelope: ResultEnvelope | null): DevJudgement {
  if (INFRA_STATUSES.includes(runStatus)) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: [`the review run ended with ${runStatus}`] };
  if (runStatus !== 'ok' || !envelope) return { verdict: 'NEEDS_REVIEW', status: 'failed', reasons: ['the review run produced no usable result'] };
  if (envelope.validation === 'pass' && envelope.status === 'complete') return { verdict: 'PASSED', status: 'completed', reasons: [] };
  if (envelope.validation === 'fail') {
    return { verdict: 'FAILED', status: 'completed', reasons: envelope.findings.map((f) => `[${f.severity}] ${f.location}: ${f.description}`) };
  }
  return { verdict: 'NEEDS_REVIEW', status: 'completed', reasons: [`the reviewer reported ${envelope.status}/${envelope.validation}`, ...envelope.limits] };
}

export const isPassing = (verdict: Verdict | null): boolean => verdict === 'PASSED' || verdict === 'PASSED_WITH_WARNINGS';

export interface SpecEvidence {
  runStatus: RunStatus;
  envelope: ResultEnvelope | null;
  /** Files the agent wrote outside the change folder and the plan, or harness files it altered. */
  outOfScope: string[];
  missingFiles: string[];
  validation: { passed: boolean; issues: string[] };
  planProblems: string[];
}

/**
 * WP-ADR-028. A spec passes when the harness verified it: the change has its files, OpenSpec validates
 * it strictly, the agent wrote nothing else, and the plan covers every task and scenario within scope.
 */
export function deriveSpecVerdict(evidence: SpecEvidence): DevJudgement {
  if (INFRA_STATUSES.includes(evidence.runStatus)) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: [`the agent run ended with ${evidence.runStatus}`] };
  if (evidence.runStatus !== 'ok') return { verdict: 'FAILED', status: 'failed', reasons: [`the agent run ended with ${evidence.runStatus}`] };
  if (!evidence.envelope) return { verdict: 'FAILED', status: 'failed', reasons: ['the agent returned no valid result envelope'] };
  if (evidence.envelope.status === 'blocked') return { verdict: 'BLOCKED', status: 'blocked', reasons: ['the agent declared itself blocked', ...evidence.envelope.limits] };

  const reasons: string[] = [];
  if (evidence.outOfScope.length > 0) reasons.push(`files written outside the change and the plan: ${evidence.outOfScope.join(', ')}`);
  for (const file of evidence.missingFiles) reasons.push(`the change lacks ${file}`);
  if (!evidence.validation.passed) reasons.push(`openspec validate --strict failed: ${evidence.validation.issues.join(' | ') || 'no detail'}`);
  for (const problem of evidence.planProblems) reasons.push(`plan: ${problem}`);
  if (evidence.envelope.validation === 'fail') reasons.push('the agent reported that its own validation failed');
  if (reasons.length > 0) return { verdict: 'FAILED', status: 'failed', reasons };

  if (evidence.envelope.validation === 'not_verifiable' || evidence.envelope.status === 'partial') {
    return { verdict: 'PASSED_WITH_WARNINGS', status: 'completed', reasons: [`the agent reported ${evidence.envelope.status}/${evidence.envelope.validation}`] };
  }
  return { verdict: 'PASSED', status: 'completed', reasons: [] };
}

export interface QaEvidence {
  deployOk: boolean;
  ready: boolean;
  level: VerificationLevel;
  /** Lowest level that lets QA judge the change, by the item's risk. Default MACHINE_VERIFIED. */
  minimumLevel?: VerificationLevel;
  suite: Pick<SuiteResult, 'exitCode' | 'total' | 'failed' | 'failures' | 'blocked' | 'flaky' | 'setupError'> | null;
  healthyAfter: boolean | null;
  /** Why the project's own command could not prepare the test data of the run, so no test ran (WP-ADR-055). */
  dataError?: string | null;
  /** Failed tests an open ticket explains, with the smoke of the run passed (section 7.4, WP-ADR-056): they do not fail the change. */
  excused?: Array<{ test: string; issue: string; url: string }>;
}

export const excusedTestLine = (excused: { test: string; issue: string; url: string }): string =>
  `QA test "${excused.test}" failed as its open ticket ${excused.issue} says${excused.url ? ` (${excused.url})` : ''}: an expected failure, not counted against the change`;

/** A failed QA test as the verdict, the contract and the Lead quote it. */
export const failedTestLine = (failure: { name: string; message: string }): string => `QA test "${failure.name}" failed: ${failure.message}`;
export const blockedTestLine = (test: { name: string; message: string }): string => `QA test "${test.name}" cannot run as written: ${test.message}`;

/**
 * The decision matrix of section 7.3. The order matters: a product failure can only be claimed when
 * the right version was deployed and the environment stayed healthy through the tests. A test the
 * suite cannot run as written blocks QA instead of failing it: no rework of the code can fix the
 * suite. A test that passed only on a retry caps the verdict at PASSED_WITH_WARNINGS (section 7.4), and
 * so do a failure an open ticket explains (same section) and a version only the operator attests
 * (QA.txt v1.1 section 2.3). Test data that could not be
 * prepared is a data cause, which blocks; unless the environment stopped answering, which explains it.
 */
export function deriveQaVerdict(evidence: QaEvidence): DevJudgement {
  if (!evidence.deployOk) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: ['the deployment of the candidate failed'] };
  if (!evidence.ready) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: ['the environment never became ready'] };
  const minimum = evidence.minimumLevel ?? 'MACHINE_VERIFIED';
  if (!levelAtLeast(evidence.level, minimum)) {
    return { verdict: 'BLOCKED', status: 'blocked', reasons: [`the deployed version could only be verified as ${evidence.level}, and this change needs ${minimum}`] };
  }
  if (evidence.dataError) {
    if (evidence.healthyAfter === false) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: [`the environment was not healthy when the test data was prepared, so no test ran: ${evidence.dataError}`] };
    return { verdict: 'BLOCKED', status: 'blocked', reasons: [`the test data of the run could not be prepared, so no test ran: ${evidence.dataError}`] };
  }
  if (!evidence.suite) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: ['the suite did not run'] };
  if (evidence.suite.setupError) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: [`the suite could not be prepared: ${evidence.suite.setupError}`] };
  if (evidence.healthyAfter === false) return { verdict: 'INFRA_FAILURE', status: 'failed', reasons: ['the environment was not healthy after the tests, so failures cannot be blamed on the product'] };
  if (evidence.suite.total === 0) return { verdict: 'BLOCKED', status: 'blocked', reasons: ['the suite ran no test'] };
  const blocked = (evidence.suite.blocked ?? []).map(blockedTestLine);
  // An expected failure is left out of what fails the change; it comes back below as a warning.
  const excused = (evidence.excused ?? []).filter((entry) => evidence.suite!.failures.some((failure) => failure.name === entry.test));
  const excusedNames = new Set(excused.map((entry) => entry.test));
  const failures = evidence.suite.failures.filter((failure) => !excusedNames.has(failure.name));
  const failed = evidence.suite.failed - (evidence.suite.failures.length - failures.length);
  if (failed > 0) {
    return { verdict: 'FAILED', status: 'completed', reasons: [...failures.map(failedTestLine), ...blocked] };
  }
  if (blocked.length > 0) return { verdict: 'BLOCKED', status: 'blocked', reasons: blocked };
  // A runner that reports a failed test exits with an error: that is explained when every failure is an expected one.
  // One that did not finish (no exit code) is never explained.
  if (evidence.suite.exitCode !== 0 && (excused.length === 0 || evidence.suite.exitCode === null)) {
    return { verdict: 'FAILED', status: 'completed', reasons: [`the suite exited with ${evidence.suite.exitCode}`] };
  }
  const warnings = [...excused.map(excusedTestLine), ...(evidence.suite.flaky ?? []).map((name) => `QA test passed only on a retry, so it is flaky: ${name}`)];
  // Exploratory QA with a warning (QA.txt v1.1 section 2.3): the tests passed, but on a version only the operator vouches for.
  if (evidence.level === 'OPERATOR_ATTESTED') warnings.push('the deployed version rests on the operator\'s word: the environment does not report its commit');
  if (warnings.length > 0) return { verdict: 'PASSED_WITH_WARNINGS', status: 'completed', reasons: warnings };
  return { verdict: 'PASSED', status: 'completed', reasons: [] };
}
