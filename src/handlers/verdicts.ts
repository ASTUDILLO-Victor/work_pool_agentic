// Verdicts are computed by code from verifiable facts (WORK-POOL-AGENT.md section 7.1). What the
// agent declares is one input, never the deciding one.
import type { ResultEnvelope } from '../provider/envelope.ts';
import type { RunStatus } from '../provider/types.ts';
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
}

export interface DevJudgement {
  verdict: Verdict;
  status: 'completed' | 'failed' | 'blocked';
  reasons: string[];
}

const INFRA_STATUSES: RunStatus[] = ['timeout', 'usage_limit'];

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
