// The draft of a knowledge base entry (WP-ADR-050): a folder with one file a person reads and may
// edit. For a folder of files it is the entry itself (entry.md); for an MCP server, the call that
// registers it (call.json). The approval is bound to the hash of that file and of where it goes, so
// the base receives exactly what was approved. The text comes from a template of the project, filled
// only with what the harness verified.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.ts';
import { canonicalJson } from '../events.ts';
import { renderTemplate, templateProblems } from '../tracker/template.ts';
import { argumentTexts, renderArguments } from './mcp.ts';
import { KnowledgeError, type KnowledgeDraft, type KnowledgeProfile, type KnowledgeTarget } from './types.ts';

export const ENTRY_FILE = 'entry.md';
export const CALL_FILE = 'call.json';
const DRAFT_HASH_VERSION = 1;
const MAX_TITLE_CHARS = 200;
const MAX_SUMMARY_CHARS = 4000;
const MAX_REQUEST_CHARS = 2000;
const MAX_COMMITS = 30;
const MAX_FILES = 50;
const MAX_LIMITS = 10;

/** The template an entry gets when the project declares none: English Markdown. */
export const DEFAULT_ENTRY_TEMPLATE = path.join(REPO_ROOT, 'templates', 'knowledge', 'change.en.md');

const sha256Of = (data: string): string => crypto.createHash('sha256').update(data).digest('hex');
/** An editor that rewrites line endings or adds a final blank line does not change the text. */
const normalizeText = (text: string): string => text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the harness knows about an approved change. Nothing here is an agent's opinion except `summary` and `limits`, which say so. */
export interface ChangeFacts {
  project: string;
  /** The goal of the change. */
  title: string;
  /** The approval that closed it, and who decided. */
  approval: string;
  decidedBy: string;
  at: Date;
  /** Where the team keeps the code, without credentials; empty when the repository has no remote. */
  repository: string;
  branch: string;
  /** The branch it is meant for, when it is delivered to a team. */
  target: string | null;
  base: string;
  commit: string;
  commits: Array<{ sha: string; subject: string }>;
  files: string[];
  /** What the person asked for, when the change came from a specification. */
  request: string | null;
  spec: string | null;
  scenarios: string[];
  /** The account of the agent that wrote the change, and what it said it did not cover. */
  summary: string | null;
  limits: string[];
  /** The commands the harness ran on the change, all passing. */
  checks: string[];
  review: { item: string; verdict: string } | null;
  qa: { item: string; verdict: string; level: string | null; total: number | null; passed: number | null; failed: number | null } | null;
}

/** What an entry template, or the arguments of a record tool, can use. The README lists the names. */
export function entryData(facts: ChangeFacts): Record<string, unknown> {
  const commits = facts.commits.slice(0, MAX_COMMITS);
  const files = facts.files.slice(0, MAX_FILES);
  const summary = facts.summary ? clip(normalizeText(facts.summary), MAX_SUMMARY_CHARS) : '';
  const request = facts.request ? clip(normalizeText(facts.request), MAX_REQUEST_CHARS) : '';
  const limits = facts.limits.slice(0, MAX_LIMITS).map(oneLine).filter(Boolean);
  return {
    project: facts.project,
    title: clip(oneLine(facts.title), MAX_TITLE_CHARS),
    approval: facts.approval,
    decidedBy: facts.decidedBy,
    date: facts.at.toISOString().slice(0, 10),
    repository: facts.repository,
    hasRepository: facts.repository !== '',
    branch: facts.branch,
    target: facts.target ?? '',
    base: facts.base.slice(0, 12),
    baseFull: facts.base,
    commit: facts.commit.slice(0, 12),
    commitFull: facts.commit,
    commits: commits.map((entry) => ({ sha: entry.sha.slice(0, 12), full: entry.sha, subject: oneLine(entry.subject) })),
    commitShas: commits.map((entry) => entry.sha),
    commitCount: facts.commits.length,
    files: files.map((file) => ({ path: file })),
    filePaths: files,
    fileCount: facts.files.length,
    moreFiles: facts.files.length - files.length,
    request,
    hasRequest: request !== '',
    spec: facts.spec ?? '',
    scenarios: facts.scenarios.map((name) => ({ name: oneLine(name) })),
    hasScenarios: facts.scenarios.length > 0,
    summary,
    hasSummary: summary !== '',
    limits: limits.map((text) => ({ text })),
    hasLimits: limits.length > 0,
    checks: facts.checks.map((command) => ({ command })),
    hasChecks: facts.checks.length > 0,
    review: facts.review ?? { item: '', verdict: '' },
    hasReview: facts.review !== null,
    qa: facts.qa ? { ...facts.qa, level: facts.qa.level ?? '', total: facts.qa.total ?? '', passed: facts.qa.passed ?? '', failed: facts.qa.failed ?? '' } : { item: '', verdict: '', level: '', total: '', passed: '', failed: '' },
    hasQa: facts.qa !== null,
  };
}

/** Data of the shape entryData gives, with nothing empty: what a template is checked against. */
export const SAMPLE_ENTRY_DATA: Record<string, unknown> = {
  ...entryData({
    project: 'project',
    title: 'Title of the change',
    approval: 'WI-00000000-000000',
    decidedBy: 'person',
    at: new Date(0),
    repository: 'https://example.invalid/team/app.git',
    branch: 'wp/WI-00000000-000000',
    target: 'main',
    base: '0'.repeat(40),
    commit: '1'.repeat(40),
    commits: [{ sha: '1'.repeat(40), subject: 'A commit' }],
    files: Array.from({ length: MAX_FILES + 1 }, (_, index) => `src/file-${index}.ts`),
    request: 'What was asked',
    spec: 'a-change',
    scenarios: ['A scenario'],
    summary: 'What was done',
    limits: ['A limit'],
    checks: ['npm test'],
    review: { item: 'WI-00000000-000001', verdict: 'PASSED' },
    qa: { item: 'WI-00000000-000002', verdict: 'PASSED', level: 'MACHINE_VERIFIED', total: 7, passed: 7, failed: 0 },
  }),
  body: 'The text of the entry',
};

/** The template a project declared, or the default one. */
export function readEntryTemplate(file: string | undefined): string {
  const source = file === undefined ? DEFAULT_ENTRY_TEMPLATE : path.isAbsolute(file) ? file : path.join(REPO_ROOT, file);
  if (!fs.existsSync(source)) throw new KnowledgeError(`The template of knowledge base entries ${source} does not exist.`);
  return fs.readFileSync(source, 'utf8').replace(/^﻿/, '');
}

/** Why a text template cannot produce an entry. Empty when it can. */
export function entryTemplateProblems(template: string): string[] {
  const problems = templateProblems(template, SAMPLE_ENTRY_DATA);
  if (problems.length > 0) return problems;
  return renderTemplate(template, SAMPLE_ENTRY_DATA).trim() ? [] : ['what it renders is empty'];
}

/** Why the tool calls of an MCP profile cannot be filled in. Empty when they can. */
export function toolCallProblems(profile: Extract<KnowledgeProfile, { kind: 'mcp' }>): string[] {
  const problems: string[] = [];
  const searchTexts = argumentTexts(profile.search.arguments);
  if (!searchTexts.some((text) => /\{\{\s*query\s*\}\}/.test(text))) problems.push('knowledge.search.arguments must use {{query}}: it is what the harness searches for');
  for (const text of searchTexts) problems.push(...templateProblems(text, { query: 'words', limit: 5 }).map((problem) => `knowledge.search.arguments: ${problem}`));
  for (const text of argumentTexts(profile.record?.arguments ?? {})) problems.push(...templateProblems(text, SAMPLE_ENTRY_DATA).map((problem) => `knowledge.record.arguments: ${problem}`));
  return [...new Set(problems)];
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isCount = (value: unknown): boolean => value === undefined || (Number.isInteger(value) && (value as number) > 0);
const isToolCall = (value: unknown): boolean => isRecord(value) && isText(value.tool) && isRecord(value.arguments);

/** Everything wrong with the knowledge block of a profile, in words a person can act on. Empty when it can be used. */
export function knowledgeProfileProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['knowledge is an object: { kind: "files", dir } or { kind: "mcp", url, search }'];
  const problems: string[] = [];
  if (value.context !== undefined && !(isRecord(value.context) && isCount(value.context.maxEntries) && isCount(value.context.maxChars))) problems.push('knowledge.context takes maxEntries and maxChars, both positive whole numbers');
  if (value.kind === 'files') {
    if (!isText(value.dir)) problems.push('knowledge.dir is required: the folder of the knowledge base');
    if (value.recordDir !== undefined && !isText(value.recordDir)) problems.push('knowledge.recordDir is the folder where approved entries are written');
    if (value.template !== undefined && !isText(value.template)) problems.push('knowledge.template is the file with the text of an entry');
  } else if (value.kind === 'mcp') {
    if (!isText(value.url)) problems.push('knowledge.url is required: the MCP endpoint of the knowledge base');
    else if (!/^https:\/\//i.test(value.url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(value.url)) problems.push('knowledge.url must be https (plain http only for a loopback address)');
    if (value.tokenSecret !== undefined && !(typeof value.tokenSecret === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value.tokenSecret))) problems.push('knowledge.tokenSecret is the name of a secret: capital letters, digits and underscores');
    if (!isToolCall(value.search)) problems.push('knowledge.search is required: { tool, arguments }, with {{query}} somewhere in the arguments');
    if (value.record !== undefined && !isToolCall(value.record)) problems.push('knowledge.record is { tool, arguments }: the tool that registers an entry');
    else if (isRecord(value.record) && value.record.template !== undefined && !isText(value.record.template)) problems.push('knowledge.record.template is the file with the text {{body}} carries');
    if (problems.length === 0) problems.push(...toolCallProblems(value as unknown as Extract<KnowledgeProfile, { kind: 'mcp' }>));
  } else {
    problems.push('knowledge.kind is files (a folder of text files) or mcp (a server that speaks the Model Context Protocol)');
  }
  return problems;
}

/** A file name a person recognizes: the date, the title in plain letters, and the approval that closed the change. */
export function entryFilename(facts: Pick<ChangeFacts, 'at' | 'title' | 'approval'>): string {
  const slug = facts.title.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return `${facts.at.toISOString().slice(0, 10)}-${slug || 'change'}-${facts.approval.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
}

/** The draft of an approved change for the base of a profile. Null when the profile only reads. */
export function draftFromFacts(profile: KnowledgeProfile, facts: ChangeFacts): KnowledgeDraft | null {
  const data = entryData(facts);
  if (profile.kind === 'files') {
    if (!profile.recordDir) return null;
    return { kind: 'files', filename: entryFilename(facts), text: `${normalizeText(renderTemplate(readEntryTemplate(profile.template), data))}\n` };
  }
  if (!profile.record) return null;
  const body = normalizeText(renderTemplate(readEntryTemplate(profile.record.template), data));
  return { kind: 'mcp', tool: profile.record.tool, arguments: renderArguments(profile.record.arguments, { ...data, body }) as Record<string, unknown> };
}

/** One hash over the draft and where it goes: what an approval is bound to. */
export function draftHash(draft: KnowledgeDraft, target: KnowledgeTarget): string {
  const content = draft.kind === 'files' ? { filename: draft.filename, text: normalizeText(draft.text) } : { tool: draft.tool, arguments: draft.arguments };
  return sha256Of(canonicalJson({ version: DRAFT_HASH_VERSION, target, draft: content }));
}

export interface DraftFolder {
  dir: string;
  /** The file the person reads. */
  file: string;
  draft: KnowledgeDraft;
  hash: string;
}

export const draftFileOf = (dir: string, kind: KnowledgeTarget['kind']): string => path.join(dir, kind === 'files' ? ENTRY_FILE : CALL_FILE);

export function writeDraftFolder(dir: string, draft: KnowledgeDraft, target: KnowledgeTarget): DraftFolder {
  fs.mkdirSync(dir, { recursive: true });
  const file = draftFileOf(dir, target.kind);
  fs.writeFileSync(file, draft.kind === 'files' ? draft.text : `${JSON.stringify({ tool: draft.tool, arguments: draft.arguments }, null, 2)}\n`);
  return readDraftFolder(dir, target, draft.kind === 'files' ? draft.filename : undefined);
}

/**
 * Reads the folder as it is now. `filename` is the name the entry takes in a folder of files: it is
 * fixed when the draft is proposed, not something the draft itself says.
 */
export function readDraftFolder(dir: string, target: KnowledgeTarget, filename?: string): DraftFolder {
  const file = draftFileOf(dir, target.kind);
  if (!fs.existsSync(file)) throw new KnowledgeError(`There is no draft at ${file}.`);
  const text = fs.readFileSync(file, 'utf8');
  let draft: KnowledgeDraft;
  if (target.kind === 'files') {
    if (!filename) throw new KnowledgeError('The draft does not say the file name of its entry.');
    if (!normalizeText(text)) throw new KnowledgeError(`The draft ${file} is empty.`);
    draft = { kind: 'files', filename, text: `${normalizeText(text)}\n` };
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.replace(/^﻿/, ''));
    } catch (error) {
      throw new KnowledgeError(`The draft ${file} is not valid JSON: ${(error as Error).message}`);
    }
    if (!isRecord(parsed) || typeof parsed.tool !== 'string' || !isRecord(parsed.arguments)) throw new KnowledgeError(`The draft ${file} must be { "tool": "...", "arguments": { ... } }.`);
    if (parsed.tool !== target.tool) throw new KnowledgeError(`The draft ${file} calls ${parsed.tool}; the project records with ${target.tool ?? 'no tool'}.`);
    draft = { kind: 'mcp', tool: parsed.tool, arguments: parsed.arguments };
  }
  return { dir, file, draft, hash: draftHash(draft, target) };
}

/** The draft as a person reads it on a screen. */
export const draftText = (draft: KnowledgeDraft): string => (draft.kind === 'files' ? draft.text : JSON.stringify(draft.arguments, null, 2));
