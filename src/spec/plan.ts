// The plan a spec agent writes next to its OpenSpec change (WP-ADR-028): the dev items that implement
// the change, each with its tasks, goal, scope, risk and acceptance scenarios. The harness checks it
// here, by code, before a person sees it; it never enters the repository.
import { matchesAny } from '../glob.ts';
import { RISKS, type Risk } from '../queue.ts';
import type { Scenario, Task } from './openspec.ts';

export const PLAN_FILE = 'harness-plan.json';
export const MAX_PLAN_ITEMS = 6;
const MAX_GOAL_CHARS = 200;
const MAX_ALLOW_PATTERNS = 20;
const MAX_CHANGE_NAME = 50;
const ITEM_FIELDS = new Set(['tasks', 'goal', 'allow', 'risk', 'scenarios']);

export interface PlanItem {
  tasks: string[];
  goal: string;
  allow: string[];
  risk: Risk;
  scenarios: string[];
}

export interface SpecPlan {
  items: PlanItem[];
}

export interface PlanContext {
  tasks: Task[];
  scenarios: Scenario[];
  /** The project's dev scope: every pattern of the plan falls inside it and outside its closed zones. */
  scopeAllow: string[];
  scopeDeny: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(isText);

const plain = (text: string): string => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Why a scope pattern of the plan cannot be used, or null when it can. */
export function scopeProblem(pattern: string, scopeAllow: string[], scopeDeny: string[]): string | null {
  const forward = pattern.replace(/\\/g, '/');
  if (forward.startsWith('/') || /^[a-zA-Z]:/.test(forward)) return `"${pattern}" is an absolute path; write it relative to the repository`;
  if (forward.split('/').includes('..')) return `"${pattern}" leaves the repository`;
  const wildcard = forward.search(/[*?[{]/);
  const fixed = wildcard < 0 ? forward : forward.slice(0, wildcard);
  const folder = fixed.slice(0, fixed.lastIndexOf('/') + 1);
  if (wildcard >= 0 && folder === '') return `"${pattern}" is too broad: name a folder or a file`;
  // A file stands for itself; a pattern, for any file in the folder before its first wildcard.
  const probe = wildcard < 0 ? forward : `${folder}__any__`;
  if (!matchesAny(probe, scopeAllow)) return `"${pattern}" is outside the project scope (${scopeAllow.join(', ')})`;
  if (matchesAny(probe, scopeDeny)) return `"${pattern}" is in a closed zone (${scopeDeny.join(', ')})`;
  return null;
}

/** Checks the plan against the change it belongs to. The plan comes back only when nothing is wrong. */
export function checkPlan(raw: unknown, context: PlanContext): { plan: SpecPlan | null; problems: string[] } {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return { plan: null, problems: [`${PLAN_FILE} must be a JSON object with an "items" list`] };
  const problems: string[] = [];
  for (const key of Object.keys(raw)) if (key !== 'items') problems.push(`unexpected field "${key}" in ${PLAN_FILE}`);
  if (raw.items.length === 0) problems.push('the plan has no item');
  if (raw.items.length > MAX_PLAN_ITEMS) problems.push(`the plan has ${raw.items.length} items; at most ${MAX_PLAN_ITEMS}`);
  if (context.tasks.length === 0) problems.push('tasks.md has no task line such as "- [ ] 1.1 <task>"');
  if (context.scenarios.length === 0) problems.push('the specification has no "#### Scenario:"');

  const names = context.scenarios.map((s) => s.name);
  for (const name of new Set(names)) {
    const count = names.filter((n) => n === name).length;
    if (count > 1) problems.push(`the scenario name "${name}" appears ${count} times; scenario names must be unique`);
  }
  const taskIds = new Set(context.tasks.map((t) => t.id));
  const taskOwner = new Map<string, number>();
  const covered = new Set<string>();
  const items: PlanItem[] = [];

  raw.items.forEach((entry, index) => {
    const label = `item ${index + 1}`;
    if (!isRecord(entry)) {
      problems.push(`${label} is not an object`);
      return;
    }
    for (const key of Object.keys(entry)) if (!ITEM_FIELDS.has(key)) problems.push(`${label} has an unexpected field "${key}"`);

    if (!isTextList(entry.tasks)) problems.push(`${label} needs "tasks", a list of task numbers of tasks.md`);
    else for (const task of entry.tasks) {
      if (!taskIds.has(task)) problems.push(`${label} names task ${task}, which tasks.md does not have`);
      else if (taskOwner.has(task)) problems.push(`task ${task} is in item ${taskOwner.get(task)! + 1} and in ${label}`);
      else taskOwner.set(task, index);
    }

    if (!isText(entry.goal)) problems.push(`${label} needs a "goal"`);
    else if (/[\r\n]/.test(entry.goal) || entry.goal.length > MAX_GOAL_CHARS) problems.push(`${label}: the goal must be one line of at most ${MAX_GOAL_CHARS} characters`);

    if (!isTextList(entry.allow)) problems.push(`${label} needs "allow", the files or folders it may change`);
    else if (entry.allow.length > MAX_ALLOW_PATTERNS) problems.push(`${label} lists ${entry.allow.length} scope patterns; at most ${MAX_ALLOW_PATTERNS}`);
    else for (const pattern of entry.allow) {
      const problem = scopeProblem(pattern, context.scopeAllow, context.scopeDeny);
      if (problem) problems.push(`${label}: ${problem}`);
    }

    if (!RISKS.includes(entry.risk as Risk)) problems.push(`${label}: risk must be R0, R1, R2 or R3`);

    if (!isTextList(entry.scenarios)) problems.push(`${label} needs "scenarios", the names of the scenarios it must satisfy`);
    else for (const scenario of entry.scenarios) {
      if (!names.includes(scenario)) problems.push(`${label} names the scenario "${scenario}", which the specification does not have`);
      else covered.add(scenario);
    }

    if (isTextList(entry.tasks) && isText(entry.goal) && isTextList(entry.allow) && isTextList(entry.scenarios)) {
      items.push({ tasks: entry.tasks, goal: entry.goal.trim(), allow: entry.allow.map((p) => p.replace(/\\/g, '/')), risk: entry.risk as Risk, scenarios: entry.scenarios });
    }
  });

  for (const task of context.tasks) if (!taskOwner.has(task.id)) problems.push(`task ${task.id} of tasks.md is in no item`);
  for (const name of new Set(names)) if (!covered.has(name)) problems.push(`the scenario "${name}" is in no item`);
  return problems.length > 0 ? { plan: null, problems } : { plan: { items }, problems: [] };
}

/**
 * Words that make a change R3 (section 3.4): data migration or schema, authentication and permissions,
 * secrets, new dependencies, publishing, production, deleting. Accents and case do not matter.
 */
const R3_TERMS = [
  'migracion', 'migrat', 'esquema de base', 'esquema de la base', 'database schema', 'db schema', 'alter table', 'drop table',
  'autenticacion', 'authenticat', 'autorizacion', 'authoriz', 'permiso', 'permission',
  'secret', 'token', 'credencial', 'credential', 'contrasena', 'password',
  'dependencia nueva', 'nueva dependencia', 'new dependenc', 'publicar', 'publish', 'produccion', 'production',
  'borrar', 'delete data', 'eliminar datos', 'truncate',
];

export function riskTerms(text: string): string[] {
  const normalized = plain(text);
  return R3_TERMS.filter((term) => new RegExp(`\\b${term.replace(/ /g, '\\s+')}`).test(normalized));
}

/** Raises to R3 every item whose goal or tasks mention an R3 term; the harness never lowers a risk. */
export function raiseRisks(plan: SpecPlan, tasks: Task[]): { plan: SpecPlan; raised: string[] } {
  const text = new Map(tasks.map((t) => [t.id, t.text]));
  const raised: string[] = [];
  const items = plan.items.map((item, index) => {
    const terms = riskTerms([item.goal, ...item.tasks.map((id) => text.get(id) ?? '')].join('\n'));
    if (terms.length === 0 || item.risk === 'R3') return item;
    raised.push(`item ${index + 1} raised from ${item.risk} to R3: it mentions ${terms.map((t) => `"${t}"`).join(', ')}`);
    return { ...item, risk: 'R3' as Risk };
  });
  return { plan: { items }, raised };
}

const CHANGE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isChangeName(name: string): boolean {
  return CHANGE_NAME.test(name) && name.length <= MAX_CHANGE_NAME;
}

const NAME_STOPWORDS = new Set([
  'a', 'al', 'con', 'de', 'del', 'el', 'en', 'es', 'la', 'las', 'lo', 'los', 'no', 'o', 'para', 'por', 'que', 'se', 'si', 'su', 'un', 'una', 'y',
  'an', 'and', 'for', 'in', 'is', 'it', 'not', 'of', 'on', 'or', 'the', 'to', 'with',
]);
const MAX_NAME_WORDS = 5;

/**
 * A kebab-case change name from the request's first meaningful words: file paths and small words are
 * left out, and a word appears once. "-2", "-3"... when the name is taken.
 */
export function changeNameFrom(request: string, taken: (name: string) => boolean): string {
  const tokens = plain(request).split(/\s+/).filter((token) => !/[/\\]|\.\w/.test(token));
  const words = [...new Set(tokens.join(' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !NAME_STOPWORDS.has(w)))].slice(0, MAX_NAME_WORDS);
  let base = '';
  for (const word of words) {
    const next = base ? `${base}-${word}` : word;
    if (next.length > MAX_CHANGE_NAME) break;
    base = next;
  }
  if (!base) base = words[0]?.slice(0, MAX_CHANGE_NAME) || 'change';
  let name = base;
  for (let n = 2; taken(name); n++) {
    const suffix = `-${n}`;
    name = `${base.slice(0, MAX_CHANGE_NAME - suffix.length).replace(/-+$/, '')}${suffix}`;
  }
  return name;
}
