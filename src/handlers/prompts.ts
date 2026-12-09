// Prompts the harness sends. They state the task and its limits; the project context goes in the
// system prompt (see projects.ts), and the result format in the JSON schema.
import type { WorkItem } from '../queue.ts';
import { commandLine } from './context.ts';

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
  const findings = Array.isArray(item.envelope.prior_findings) ? (item.envelope.prior_findings as string[]) : [];
  return [
    'You are working in the repository in your current directory, on a branch created for this task.',
    `Goal: ${item.envelope.goal}`,
    `Scope: change only files matching ${scope.allow.join(', ')}.${scope.deny?.length ? ` Never change ${scope.deny.join(', ')}.` : ''}`,
    `Verification: after you finish, the harness runs ${checks.map((c) => `\`${c}\``).join(', ')} itself, and the change only counts if every one passes. ` +
      'You may run them yourself, exactly as written and one at a time.',
    ...(findings.length > 0
      ? ['A previous attempt was rejected. Address each of these findings, quoted as they were reported:', ...findings.map((f) => `- ${f}`)]
      : []),
    ...contractLines(item),
    ...baselineLines(item),
    'Do not commit, push or change git state: the harness commits for you. Change nothing the goal does not need.',
    ENVELOPE_RULE,
  ].join('\n');
}

export function reviewPrompt(item: WorkItem, diff: string, checksPassed: string[]): string {
  const truncated = diff.length > MAX_DIFF_CHARS;
  return [
    'You are an independent reviewer. You did not write this change; you see only its result.',
    `Goal of the change: ${item.envelope.goal}`,
    `Allowed scope: ${item.envelope.scope.allow.join(', ')}.`,
    `The harness already ran these checks on the reviewed commit and they passed: ${checksPassed.map((c) => `\`${c}\``).join(', ') || 'none'}.`,
    ...contractLines(item),
    ...baselineLines(item),
    'Your working directory is the repository at the reviewed commit; read any file you need. Do not modify files.',
    ...(checksPassed.length > 0
      ? [`You may run ${checksPassed.map((c) => `\`${c}\``).join(', ')} yourself, exactly as written and one at a time. No other command is allowed.`]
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
