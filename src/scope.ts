// Reopening a test file that already fails on the base branch, for one item (WP-ADR-022). Such files
// are closed to writes by default (Murano CONSTITUCION: never edit a failing test to make it pass).
// A person may reopen one explicitly; then its tests stop being exempt and must pass.
import { matchesAny } from './glob.ts';
import type { ProjectProfile } from './projects.ts';
import type { Check } from './queue.ts';

export class ReopenError extends Error {}

export interface ReopenedScope {
  scope: { allow: string[]; deny: string[] };
  checks: Check[];
  reopened: string[];
}

const failuresOf = (check: Check, file: string): string[] => (check.baseline ?? []).filter((failure) => failure.startsWith(`${file} > `));

/** The checks with the baseline failures of these test files removed: their tests must pass. */
export function withoutBaselineOf(checks: Check[], files: string[]): Check[] {
  if (files.length === 0) return checks;
  return checks.map((check) =>
    check.kind === 'jest-baseline' ? { ...check, baseline: (check.baseline ?? []).filter((failure) => !files.some((file) => failure.startsWith(`${file} > `))) } : check,
  );
}

/**
 * Only files with failing tests in the profile's baseline can be reopened, and only their exact entry in
 * the deny list is lifted: a forbidden zone that also covers the file keeps it closed.
 */
export function reopenFiles(dev: ProjectProfile['dev'], allow: string[], files: string[]): ReopenedScope {
  // Case is kept: baseline ids and deny entries are compared as written.
  const reopened = [...new Set(files.map((file) => file.trim().replace(/\\/g, '/').replace(/^\.\//, '')))];
  const jestChecks = dev.checks.filter((check) => check.kind === 'jest-baseline');
  for (const file of reopened) {
    if (!jestChecks.some((check) => failuresOf(check, file).length > 0)) {
      throw new ReopenError(`${file} has no failing test in the project's baseline; only those files can be reopened.`);
    }
  }
  const deny = dev.scopeDeny.filter((pattern) => !reopened.includes(pattern));
  for (const file of reopened) {
    if (matchesAny(file, deny)) throw new ReopenError(`${file} is inside a forbidden zone (${deny.filter((p) => matchesAny(file, [p])).join(', ')}) and cannot be reopened.`);
  }
  const extraAllow = reopened.filter((file) => !matchesAny(file, allow));
  return { scope: { allow: [...allow, ...extraAllow], deny }, checks: withoutBaselineOf(dev.checks, reopened), reopened };
}
