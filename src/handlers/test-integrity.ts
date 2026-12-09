// A floor the code enforces under the reviewer's judgement (WP-ADR-022, Murano CONSTITUCION: never
// weaken a test): an existing test file may gain assertions, never lose them, and may not gain skipped
// or focused tests. It counts; it cannot tell an emptied assertion from a real one, the reviewer can.
import fs from 'node:fs';
import path from 'node:path';
import { fileAt } from '../git.ts';
import { matchesAny } from '../glob.ts';

const ASSERTIONS = /\bexpect\s*\(/g;
const SKIPPED_OR_FOCUSED = /\.(?:skip|only)\s*\(|\bx(?:it|describe|test)\s*\(/g;

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/** Why the new version weakens the old one, or null when it does not. `after` null = deleted. */
export function assertionWeakening(file: string, before: string, after: string | null): string | null {
  if (after === null) return `${file}: an existing test file was deleted`;
  const reasons: string[] = [];
  const [expectsBefore, expectsAfter] = [count(before, ASSERTIONS), count(after, ASSERTIONS)];
  if (expectsAfter < expectsBefore) reasons.push(`assertions went from ${expectsBefore} to ${expectsAfter}`);
  const [skippedBefore, skippedAfter] = [count(before, SKIPPED_OR_FOCUSED), count(after, SKIPPED_OR_FOCUSED)];
  if (skippedAfter > skippedBefore) reasons.push(`skipped or focused tests went from ${skippedBefore} to ${skippedAfter}`);
  return reasons.length > 0 ? `${file}: ${reasons.join('; ')}` : null;
}

/** Changed test files that existed at the base commit and lost assertions. New files are not compared. */
export function weakenedTestFiles(root: string, baseSha: string, changed: string[], testGlobs: string[]): string[] {
  if (testGlobs.length === 0) return [];
  const problems: string[] = [];
  for (const file of changed.filter((f) => matchesAny(f, testGlobs))) {
    const before = fileAt(root, baseSha, file);
    if (before === null) continue;
    const absolute = path.join(root, file);
    const problem = assertionWeakening(file, before, fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : null);
    if (problem) problems.push(problem);
  }
  return problems;
}
