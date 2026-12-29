// Prompts the harness sends. They state the task and its limits; the project context goes in the
// system prompt (see projects.ts), and the result format in the JSON schema.
import { knowledgeLines, type Consulted } from '../knowledge/prompt.ts';
import type { WorkItem } from '../queue.ts';
import { PLAN_FILE } from '../spec/plan.ts';
import { commandLine } from './context.ts';
import { reopenedOf, specTaskOf } from './followups.ts';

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

/** The approved specification a dev item implements and the scenarios it must satisfy (WP-ADR-028). */
function specLines(item: WorkItem, forReviewer: boolean): string[] {
  const task = specTaskOf(item);
  if (!task) return [];
  return [
    `This change implements ${task.tasks.length > 1 ? 'tasks' : 'task'} ${task.tasks.join(', ')} of the OpenSpec change "${task.change}" ` +
      `(item ${task.index + 1} of ${task.total}), approved by a person. Its specification is in openspec/changes/${task.change}/: ` +
      'read proposal.md, design.md if present, and tasks.md for the intent.' +
      (forReviewer ? '' : ' Never edit files under openspec/; later items implement the other tasks.'),
    'Acceptance scenarios this change must satisfy, quoted from the specification:',
    ...task.scenarios.map((scenario) => scenario.text),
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

export function devPrompt(item: WorkItem, knowledge: Consulted | null = null): string {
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
    ...specLines(item, false),
    ...contractLines(item),
    ...reopenedLines(item, false),
    ...baselineLines(item),
    ...knowledgeLines(knowledge),
    'Do not commit, push or change git state: the harness commits for you. Change nothing the goal does not need.',
    ENVELOPE_RULE,
  ].join('\n');
}

export function reviewPrompt(item: WorkItem, diff: string, checksPassed: string[], pathCommands: string[] = [], knowledge: Consulted | null = null): string {
  const truncated = diff.length > MAX_DIFF_CHARS;
  return [
    'You are an independent reviewer. You did not write this change; you see only its result.',
    `Goal of the change: ${item.envelope.goal}`,
    `Allowed scope: ${item.envelope.scope.allow.join(', ')}.`,
    `The harness already ran these checks on the reviewed commit and they passed: ${checksPassed.map((c) => `\`${c}\``).join(', ') || 'none'}.`,
    ...specLines(item, true),
    ...contractLines(item),
    ...reopenedLines(item, true),
    ...baselineLines(item),
    ...knowledgeLines(knowledge),
    'Your working directory is the repository at the reviewed commit; read any file you need. Do not modify files.',
    ...(checksPassed.length > 0
      ? [`You may run ${checksPassed.map((c) => `\`${c}\``).join(', ')} yourself, exactly as written and one at a time. No other command is allowed.`, ...pathCommandLines(pathCommands)]
      : []),
    `The diff from the base to the reviewed commit${truncated ? ` (truncated to ${MAX_DIFF_CHARS} characters)` : ''}:`,
    '```diff',
    truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
    '```',
    'Judge three things: (1) the change does what the goal asks; (2) it changes nothing the goal does not need; ' +
      '(3) it has no defects, missing cases or missing tests that the goal implies.' +
      (specTaskOf(item) ? ' Also (4): every acceptance scenario above holds and is covered by a test; a scenario that does not is a finding.' : ''),
    `Set validation to "pass" only if all ${specTaskOf(item) ? 'four' : 'three'} hold. Otherwise set it to "fail" and add one finding per problem, ` +
      'with its location and what must change.',
    ENVELOPE_RULE,
  ].join('\n');
}

export interface SpecPromptContext {
  change: string;
  validateCommand: string;
  scopeAllow: string[];
  scopeDeny: string[];
  maxDiffLines?: number;
  /** What the project's knowledge base returned for the request (WP-ADR-050). */
  knowledge?: Consulted | null;
}

/** The spec agent turns a one-line request into an OpenSpec change and a plan of dev items (WP-ADR-028). */
export function specPrompt(item: WorkItem, context: SpecPromptContext): string {
  const { change } = context;
  const dir = `openspec/changes/${change}`;
  const notes = Array.isArray(item.envelope.revision_notes) ? (item.envelope.revision_notes as string[]) : [];
  const findings = Array.isArray(item.envelope.prior_findings) ? (item.envelope.prior_findings as string[]) : [];
  const previousPlan = item.envelope.previous_plan;
  return [
    'You write a specification, not code. A person asked for this change to the repository in your current directory:',
    `Request: ${String(item.envelope.request ?? item.envelope.goal)}`,
    `Write it as the OpenSpec change "${change}" in ${dir}/ (the folder and its .openspec.yaml already exist), with the spec-driven schema:`,
    '- proposal.md: "## Why", "## What Changes", "## Capabilities" (with "### New Capabilities" or "### Modified Capabilities", one "- `<capability>`: <what it covers>" line each) and "## Impact".',
    '- specs/<capability>/spec.md for each capability: "## ADDED Requirements" (or MODIFIED or REMOVED), each "### Requirement: <name>" stated in one sentence with SHALL, ' +
      'followed by at least one "#### Scenario: <name>" with "- **WHEN** ...", "- **THEN** ..." and "- **AND** ..." lines that use concrete values: real inputs and the exact expected result, never placeholders.',
    '- design.md only when there is a decision worth recording.',
    '- tasks.md: "## 1. <group>" headings and "- [ ] 1.1 <task>" lines.',
    'Read the code before writing: every requirement describes what the code must do, grounded in the files that exist. Scenario names must be unique across the change. ' +
      'Write the specification in the language of the request; keep the OpenSpec keywords (SHALL, WHEN, THEN, AND) in English.',
    ...knowledgeLines(context.knowledge),
    `Then write ${PLAN_FILE} in the repository root: how the change splits into dev items, in this exact JSON shape:`,
    '{ "items": [ { "tasks": ["1.1", "1.2"], "goal": "<one line>", "allow": ["<file>", "<folder>/**"], "risk": "R1", "scenarios": ["<scenario name>"] } ] }',
    'Rules for the plan:',
    `- Items run one after another; a person reviews, tests and approves each one before the next starts. Each item is a change a reviewer can judge on its own${context.maxDiffLines ? ` (the project rejects changes over ${context.maxDiffLines} lines added or removed)` : ''}. At most 6 items; one is fine for a small change.`,
    '- Every task of tasks.md goes in exactly one item, and every scenario in at least one item; tests go in the item that changes the code they test.',
    `- "allow" lists only what that item must change: files, or folders written as <folder>/**. Everything must fall inside ${context.scopeAllow.join(', ')}${context.scopeDeny.length ? ` and never inside ${context.scopeDeny.join(', ')}` : ''}.`,
    '- "risk": R0 changes no behavior; R1 is a local, reversible change in one module; R2 crosses modules or touches a contract or shared configuration; ' +
      'R3 touches authentication, permissions, secrets, personal or payment data, an irreversible migration or production. The harness raises an item to R3 when its text mentions those; it never lowers one.',
    ...(previousPlan ? ['The plan of the previous version, for reference:', JSON.stringify(previousPlan)] : []),
    ...(notes.length > 0 ? ['A person reviewed the previous version of this specification and asked for these changes:', ...notes.map((n) => `- ${n}`)] : []),
    ...(findings.length > 0 ? ['The harness rejected the previous attempt. Address each finding, quoted as reported:', ...findings.map((f) => `- ${f}`)] : []),
    `Validation: the harness runs \`${context.validateCommand}\` itself and rejects the specification unless it passes. Run it yourself, exactly as written, until it does.`,
    `You may write only inside ${dir}/ and ${PLAN_FILE}. Do not change code, run any other command or change git state.`,
    'If the request is ambiguous or contradicts the code, set status to "blocked" and state in limits what a person must decide.',
    ENVELOPE_RULE,
  ].join('\n');
}
