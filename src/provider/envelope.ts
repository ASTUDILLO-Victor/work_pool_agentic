// The result envelope an agent returns (WORK-POOL-AGENT.md section 3.3). The model fills only
// these fields; ids, usage and artifact hashes are filled by the harness, never by the model.
import fs from 'node:fs';

export interface ResultEnvelope {
  status: 'complete' | 'partial' | 'blocked';
  confidence: 'high' | 'medium' | 'low';
  validation: 'pass' | 'fail' | 'not_verifiable';
  summary: string;
  deliverables: Array<{ kind: string; path: string }>;
  findings: Array<{ severity: 'info' | 'low' | 'medium' | 'high' | 'critical'; location: string; description: string }>;
  limits: string[];
}

/** Minified JSON schema, as passed to the provider. */
export const RESULT_SCHEMA_JSON = JSON.stringify(
  JSON.parse(fs.readFileSync(new URL('./result-schema.json', import.meta.url), 'utf8')),
);

const ENUMS = {
  status: ['complete', 'partial', 'blocked'],
  confidence: ['high', 'medium', 'low'],
  validation: ['pass', 'fail', 'not_verifiable'],
  severity: ['info', 'low', 'medium', 'high', 'critical'],
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';

/** Returns the problems found; an empty list means the envelope is valid. */
export function envelopeProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['the envelope is not a JSON object'];
  const problems: string[] = [];
  for (const key of ['status', 'confidence', 'validation'] as const) {
    if (!(ENUMS[key] as readonly unknown[]).includes(value[key])) problems.push(`${key} must be one of ${ENUMS[key].join(', ')}`);
  }
  if (!isText(value.summary)) problems.push('summary must be a string');

  if (!Array.isArray(value.deliverables)) problems.push('deliverables must be an array');
  else value.deliverables.forEach((item, i) => {
    if (!isRecord(item) || !isText(item.kind) || !isText(item.path)) problems.push(`deliverables[${i}] needs kind and path`);
  });

  if (!Array.isArray(value.findings)) problems.push('findings must be an array');
  else value.findings.forEach((item, i) => {
    if (!isRecord(item) || !(ENUMS.severity as readonly unknown[]).includes(item.severity) || !isText(item.location) || !isText(item.description)) {
      problems.push(`findings[${i}] needs severity, location and description`);
    }
  });

  // An empty list of limits is an agent that did not declare what it left uncovered (section 3.3).
  if (!Array.isArray(value.limits) || value.limits.length === 0) problems.push('limits must list at least one limit');
  else if (value.limits.some((limit) => !isText(limit) || limit.trim() === '')) problems.push('every limit must be a non-empty string');

  const known = new Set(['status', 'confidence', 'validation', 'summary', 'deliverables', 'findings', 'limits']);
  for (const key of Object.keys(value)) if (!known.has(key)) problems.push(`unexpected field ${key}`);
  return problems;
}
