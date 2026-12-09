// Prompts the harness sends. They state the task and its limits; the project context goes in the
// system prompt (see projects.ts), and the result format in the JSON schema.
import type { WorkItem } from '../queue.ts';
import { commandLine } from './context.ts';
import { reopenedOf } from './followups.ts';

const ENVELOPE_RULE =
  'When you finish, return the result envelope defined by the JSON schema. ' +
  'In limits, state what you did not check or could not do; never leave it empty.';

const MAX_DIFF_CHARS = 60_000;

/** Tests that already fail on the base branch: not part of the task, and never to be edited (MV3 CONSTITUCION). */
function baselineLines(item: WorkItem): string[] {
  const known = (item.envelope.checks ?? []).flatMap((check) => (check.kind === 'jest-baseline' ? (check.baseline ?? []) : []));
  if (known.length === 0) return [];
  return [
    'These tests already fail on the base branch. They are not part of this task: do not fix, edit, skip or delete them. ' +
      'The harness only fails the change on NEW failures.',
    ...known.map((test) => `- ${test}`),
  ];
}

function reopenedLines(item: WorkItem, forReviewer: boolean): string[] {
  const reopened = reopenedOf(item);
  if (reopened.length === 0) return [];
  return [
    'These test files failed on the base branch and were reopened for this task by a person. Their tests must pass now. ' +
      'Only setup that the code outgrew (mocks, fixtures, payloads) may be brought up to date; no assertion may be removed, loosened or made trivial. ' +
      'The harness compares the assertions of every existing test file with the base and fails the change if any file has fewer, or more skipped or focused tests.',
    ...reopened.map((file) => `- ${file}`),
    ...(forReviewer ? ['Check those files line by line against the base: any assertion that now checks less than before is a finding.'] : []),
  ];
}

/** How a check that accepts paths can be run on part of the tests. */
function pathCommandLines(pathCommands: string[]): string[] {
  if (pathCommands.length === 0) return [];
  return [`${pathCommands.map((c) => `\`${c}\``).join(', ')} may also be followed by relative paths of test files or folders, separated by spaces, to run only those tests. No other option may be added.`];
}

function contractLines(item: WorkItem): string[] {
  const contract = Array.isArray(item.envelope.contract) ? (item.envelope.contract as string[]) : [];
  if (contract.length === 0) return [];
  return [
    'Product contract: the QA suite of this project, kept in another repository, failed on an earlier version of this change. ' +
      'The change must make these pass. Do not change unit tests or code to match the failing behavior; ' +
      'if the goal itself contradicts the contract, set status to "blocked" and explain it in limits, so a person decides.',
    ...contract.map((line) => `- ${line.split('\n')[0]}`),
  ];
}

export function devPrompt(item: WorkItem): string {
  const scope = item.envelope.scope;
  const checks = (item.envelope.checks ?? []).map(commandLine);
  const pathCommands = (item.envelope.checks ?? []).filter((check) => check.acceptsPaths).map(commandLine);
  const findings = Array.isArray(item.envelope.prior_findings) ? (item.envelope.prior_findings as string[]) : [];
  return [
    'You are working in the repository in your current directory, on a branch created for this task.',
    `Goal: ${item.envelope.goal}`,
    `Scope: change only files matching ${scope.allow.join(', ')}.${scope.deny?.length ? ` Never change ${scope.deny.join(', ')}.` : ''}`,
    `Verification: after you finish, the harness runs ${checks.map((c) => `\`${c}\``).join(', ')} itself, and the change only counts if every one passes. ` +
      'You may run them yourself, exactly as written and one at a time.',
    ...pathCommandLines(pathCommands),
    ...(findings.length > 0
      ? ['A previous attempt was rejected. Address each of these findings, quoted as they were reported:', ...findings.map((f) => `- ${f}`)]
      : []),
    ...contractLines(item),
    ...reopenedLines(item, false),
    ...baselineLines(item),
    'Do not commit, push or change git state: the harness commits for you. Change nothing the goal does not need.',
    ENVELOPE_RULE,
  ].join('\n');
}

export function reviewPrompt(item: WorkItem, diff: string, checksPassed: string[], pathCommands: string[] = []): string {
  const truncated = diff.length > MAX_DIFF_CHARS;
  return [
    'You are an independent reviewer. You did not write this change; you see only its result.',
    `Goal of the change: ${item.envelope.goal}`,
    `Allowed scope: ${item.envelope.scope.allow.join(', ')}.`,
    `The harness already ran these checks on the reviewed commit and they passed: ${checksPassed.map((c) => `\`${c}\``).join(', ') || 'none'}.`,
    ...contractLines(item),
    ...reopenedLines(item, true),
    ...baselineLines(item),
    'Your working directory is the repository at the reviewed commit; read any file you need. Do not modify files.',
    ...(checksPassed.length > 0
      ? [`You may run ${checksPassed.map((c) => `\`${c}\``).join(', ')} yourself, exactly as written and one at a time. No other command is allowed.`, ...pathCommandLines(pathCommands)]
      : []),
    `The diff from the base to the reviewed commit${truncated ? ` (truncated to ${MAX_DIFF_CHARS} characters)` : ''}:`,
    '```diff',
    truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
    '```',
    'Judge three things: (1) the change does what the goal asks; (2) it changes nothing the goal does not need; ' +
      '(3) it has no defects, missing cases or missing tests that the goal implies.',
    'Set validation to "pass" only if all three hold. Otherwise set it to "fail" and add one finding per problem, ' +
      'with its location and what must change.',
    ENVELOPE_RULE,
  ].join('\n');
}
