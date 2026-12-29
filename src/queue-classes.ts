/**
 * Queue classes (QA.txt 14.1; WP-ADR-049). A class is the name a team gives to a kind of work, and
 * it decides the order in the queue: a worker always takes the highest priority first, and within
 * it the oldest. A project may rename, re-rank or add classes in its profile.
 */
export type Priority = 'P0' | 'P1' | 'P2' | 'P3';

export const PRIORITIES: readonly Priority[] = ['P0', 'P1', 'P2', 'P3'];

/** The classes of QA.txt 14.1, for a project that declares none. */
export const DEFAULT_QUEUE_CLASSES: Readonly<Record<string, Priority>> = {
  hotfix: 'P0',
  'merge-request': 'P1',
  smoke: 'P1',
  regression: 'P2',
  performance: 'P2',
  nightly: 'P3',
  maintenance: 'P3',
};

/** What work is queued as when nobody says: the validation of a change. */
export const DEFAULT_QUEUE_CLASS = 'merge-request';

export interface QueueSettings {
  /** Classes of this project, by name. They are added to the default ones, and may re-rank them. */
  classes?: Record<string, Priority>;
  /** The class of work queued without one. Default: merge-request. */
  defaultClass?: string;
  /** How many items of this project workers may have in hand at once. Default: no limit of its own. */
  maxConcurrent?: number;
}

export interface QueueClass {
  name: string;
  priority: Priority;
}

export const QUEUE_CLASS_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** The classes a project works with, the most urgent first. */
export function queueClassesOf(settings: QueueSettings | undefined): QueueClass[] {
  const merged = { ...DEFAULT_QUEUE_CLASSES, ...(settings?.classes ?? {}) };
  return Object.entries(merged)
    .map(([name, priority]) => ({ name, priority }))
    .sort((a, b) => a.priority.localeCompare(b.priority) || a.name.localeCompare(b.name));
}

export class UnknownQueueClassError extends Error {
  override name = 'UnknownQueueClassError';
}

/** The class to queue under: the one asked for, or the project's default. An unknown name is refused, with the list. */
export function resolveQueueClass(settings: QueueSettings | undefined, asked?: string): QueueClass {
  const classes = queueClassesOf(settings);
  const name = asked?.trim() || settings?.defaultClass || DEFAULT_QUEUE_CLASS;
  const found = classes.find((entry) => entry.name === name);
  if (!found) throw new UnknownQueueClassError(`"${name}" is not a queue class of this project. Its classes: ${classes.map((entry) => `${entry.name} (${entry.priority})`).join(', ')}.`);
  return found;
}

/** What is wrong with the `queue` block of a profile, in words. */
export function queueSettingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['queue is an object: { classes, defaultClass, maxConcurrent }'];
  const queue = raw as Record<string, unknown>;
  const problems: string[] = [];
  if (queue.classes !== undefined) {
    if (typeof queue.classes !== 'object' || queue.classes === null || Array.isArray(queue.classes)) problems.push('queue.classes maps a class name to its priority (P0 to P3)');
    else {
      for (const [name, priority] of Object.entries(queue.classes)) {
        if (!QUEUE_CLASS_NAME.test(name)) problems.push(`queue.classes: "${name}" is not a class name (lowercase letters, digits, dots, dashes or underscores, up to 40)`);
        if (!PRIORITIES.includes(priority as Priority)) problems.push(`queue.classes.${name} is one of ${PRIORITIES.join(', ')}`);
      }
    }
  }
  if (queue.defaultClass !== undefined) {
    const known = { ...DEFAULT_QUEUE_CLASSES, ...(typeof queue.classes === 'object' && queue.classes !== null ? (queue.classes as Record<string, unknown>) : {}) };
    if (typeof queue.defaultClass !== 'string' || !(queue.defaultClass in known)) problems.push(`queue.defaultClass is one of the project's classes: ${Object.keys(known).join(', ')}`);
  }
  if (queue.maxConcurrent !== undefined && !(Number.isInteger(queue.maxConcurrent) && (queue.maxConcurrent as number) >= 1)) problems.push('queue.maxConcurrent is a whole number, 1 or more: how many items of the project may be in hand at once');
  return problems;
}
