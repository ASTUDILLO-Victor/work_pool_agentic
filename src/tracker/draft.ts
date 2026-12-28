// The draft of a ticket (WP-ADR-031): a folder with draft.md and its attachments. The person reads
// and may edit it; the approval is bound to the hash of its text and of every attachment, so what the
// tracker receives is exactly what was approved. Its text comes from a template of the project
// (WP-ADR-046): the language, the sections and the markup are the project's, not the harness's.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.ts';
import { canonicalJson } from '../events.ts';
import { renderTemplate, templateProblems } from './template.ts';
import { DRAFT_PRIORITIES, type DraftPriority, type TicketAttachment, type TicketDraft } from './types.ts';

export const DRAFT_FILE = 'draft.md';
export const ATTACHMENTS_DIR = 'attachments';
/** Redmine keeps subjects up to 255 characters. */
export const MAX_SUBJECT_CHARS = 255;
export const MAX_ATTACHMENTS = 5;
/** The default upload limit of Redmine. */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const DRAFT_HASH_VERSION = 1;

export class DraftError extends Error {
  override name = 'DraftError';
}

const sha256Of = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex');
/** An editor that rewrites line endings or adds a final blank line does not change the text. */
const normalizeText = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export function renderDraft(draft: TicketDraft): string {
  return `Subject: ${oneLine(draft.subject)}\nPriority: ${draft.priority}\n\n${normalizeText(draft.description)}\n`;
}

/** Reads draft.md: "Subject:" and "Priority:" lines, a blank line, then the description. */
export function parseDraft(text: string): TicketDraft {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const blank = normalized.indexOf('\n\n');
  const head = (blank === -1 ? normalized : normalized.slice(0, blank)).split('\n');
  const description = normalizeText(blank === -1 ? '' : normalized.slice(blank + 2));
  const field = (name: string): string | undefined => {
    const line = head.find((entry) => entry.toLowerCase().startsWith(`${name.toLowerCase()}:`));
    return line === undefined ? undefined : line.slice(name.length + 1).trim();
  };
  const subject = field('Subject');
  const priority = field('Priority') ?? 'normal';
  const problems: string[] = [];
  if (!subject) problems.push('the first lines need "Subject: <text>"');
  else if (subject.length > MAX_SUBJECT_CHARS) problems.push(`the subject has ${subject.length} characters; the tracker keeps ${MAX_SUBJECT_CHARS}`);
  if (!DRAFT_PRIORITIES.includes(priority as DraftPriority)) problems.push(`"Priority:" is one of ${DRAFT_PRIORITIES.join(', ')}`);
  if (!description) problems.push('the description, after a blank line, is empty');
  if (problems.length > 0) throw new DraftError(`The draft cannot be read: ${problems.join('; ')}.`);
  return { subject: subject!, priority: priority as DraftPriority, description };
}

export interface AttachmentEntry {
  filename: string;
  path: string;
  sha256: string;
  sizeBytes: number;
}

/** One hash over the text and every attachment: what an approval is bound to. */
export function draftHash(draft: TicketDraft, attachments: Array<Pick<AttachmentEntry, 'filename' | 'sha256'>>): string {
  const files = attachments.map(({ filename, sha256 }) => ({ filename, sha256 })).sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
  return sha256Of(canonicalJson({ version: DRAFT_HASH_VERSION, subject: oneLine(draft.subject), priority: draft.priority, description: normalizeText(draft.description), attachments: files }));
}

export interface TicketFolder {
  dir: string;
  draft: TicketDraft;
  attachments: AttachmentEntry[];
  hash: string;
}

export function writeTicketFolder(dir: string, draft: TicketDraft, attachments: TicketAttachment[] = []): TicketFolder {
  fs.mkdirSync(path.join(dir, ATTACHMENTS_DIR), { recursive: true });
  fs.writeFileSync(path.join(dir, DRAFT_FILE), renderDraft(draft));
  for (const attachment of attachments) fs.writeFileSync(path.join(dir, ATTACHMENTS_DIR, path.basename(attachment.filename)), attachment.content);
  return readTicketFolder(dir);
}

/** Reads the folder as it is now. Refuses what the tracker would refuse, before anything is sent. */
export function readTicketFolder(dir: string): TicketFolder {
  const file = path.join(dir, DRAFT_FILE);
  if (!fs.existsSync(file)) throw new DraftError(`There is no draft at ${file}.`);
  const draft = parseDraft(fs.readFileSync(file, 'utf8'));
  const folder = path.join(dir, ATTACHMENTS_DIR);
  const names = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort() : [];
  if (names.length > MAX_ATTACHMENTS) throw new DraftError(`The draft has ${names.length} attachments; at most ${MAX_ATTACHMENTS} are sent.`);
  const attachments = names.map((filename): AttachmentEntry => {
    const target = path.join(folder, filename);
    const sizeBytes = fs.statSync(target).size;
    if (sizeBytes > MAX_ATTACHMENT_BYTES) throw new DraftError(`The attachment ${filename} has ${sizeBytes} bytes; the limit is ${MAX_ATTACHMENT_BYTES}.`);
    return { filename, path: target, sha256: sha256Of(fs.readFileSync(target)), sizeBytes };
  });
  return { dir, draft, attachments, hash: draftHash(draft, attachments) };
}

/** A failed QA test whose cause is the product. */
export interface QaProductFailure {
  test: string;
  /** The suite's own failure message. */
  message: string;
  /** The QA Lead's evidence for the cause; null when no agent classified it. */
  leadReason: string | null;
}

/** What the harness knows about the product failures of one QA run. */
export interface QaFindingFacts {
  /** Starts the subject: the module, as the team's template asks. */
  module: string;
  failures: QaProductFailure[];
  qaItem: string;
  commit: string;
  branch: string;
  /** Verification level of the deployed version. */
  level: string;
  resourceId: string;
  suiteKind: string;
  suiteRef: string;
  evidenceManifestSha256: string | null;
  /** Attachment file names, listed in the Evidence section. */
  attachments: string[];
  at: Date;
}

const MAX_MESSAGE_CHARS = 4_000;
/** Failures listed in one draft; a run with more names how many it left out. */
export const MAX_TESTS_PER_DRAFT = 20;

/** The template a project gets when it declares none: English, with Textile headings (Redmine and Jira read them). */
export const DEFAULT_TICKET_TEMPLATE = path.join(REPO_ROOT, 'templates', 'tickets', 'qa-failures.en.textile');

/** A message is shown inside a preformatted block: it must not be able to close it, whatever the markup. */
const insideBlock = (message: string): string => clip(message.replace(/\r\n?/g, '\n').trim(), MAX_MESSAGE_CHARS).replace(/<\/pre>/gi, '</ pre>').replace(/```/g, '` ` `').replace(/\{noformat\}|\{code\}/gi, (tag) => `{ ${tag.slice(1)}`);

/**
 * What a ticket template can use (WP-ADR-046). Only what the harness verified: the names say what
 * each value is, and the README lists them.
 */
export function ticketData(facts: QaFindingFacts): Record<string, unknown> {
  const listed = facts.failures.slice(0, MAX_TESTS_PER_DRAFT).map((failure) => ({
    test: oneLine(failure.test),
    message: insideBlock(failure.message),
    reason: failure.leadReason === null ? '' : oneLine(failure.leadReason),
  }));
  const count = facts.failures.length;
  const hypotheses = listed.filter((failure) => failure.reason !== '');
  return {
    module: oneLine(facts.module),
    qaItem: facts.qaItem,
    commit: facts.commit.slice(0, 12),
    commitFull: facts.commit,
    branch: facts.branch,
    level: facts.level,
    environment: facts.resourceId,
    suiteKind: facts.suiteKind,
    suiteRef: facts.suiteRef.slice(0, 12),
    date: facts.at.toISOString().slice(0, 16).replace('T', ' '),
    manifest: facts.evidenceManifestSha256 ? facts.evidenceManifestSha256.slice(0, 12) : '',
    count,
    one: count === 1,
    many: count > 1,
    others: count - 1,
    more: count - listed.length,
    first: listed[0] ?? { test: '', message: '', reason: '' },
    failures: listed,
    hypotheses,
    hasHypotheses: hypotheses.length > 0,
    attachments: facts.attachments.map((name) => ({ name })),
    hasAttachments: facts.attachments.length > 0,
  };
}

/** Data of the shape ticketData gives, with nothing empty: what a template is checked against. */
export const SAMPLE_TICKET_DATA: Record<string, unknown> = ticketData({
  module: 'Module',
  failures: [
    { test: 'first test', message: 'expected 1, got 2', leadReason: 'reason one' },
    ...Array.from({ length: MAX_TESTS_PER_DRAFT }, (_, index) => ({ test: `test ${index + 2}`, message: 'boom', leadReason: 'reason' })),
  ],
  qaItem: 'WI-00000000-000000',
  commit: '0'.repeat(40),
  branch: 'main',
  level: 'MACHINE_VERIFIED',
  resourceId: 'qa-environment',
  suiteKind: 'node-test',
  suiteRef: '1'.repeat(40),
  evidenceManifestSha256: '2'.repeat(64),
  attachments: ['suite-output.txt'],
  at: new Date(0),
});

/** Why a template cannot produce a draft, in words a person can act on. Empty when it can. */
export function ticketTemplateProblems(template: string): string[] {
  const problems = templateProblems(template, SAMPLE_TICKET_DATA);
  if (problems.length > 0) return problems;
  try {
    parseDraft(renderTemplate(template, SAMPLE_TICKET_DATA));
    return [];
  } catch (error) {
    return [(error as Error).message.replace(/^The draft cannot be read: /, 'what it renders is not a draft: ')];
  }
}

/**
 * The draft of the product failures one QA run found, written with the project's template and filled
 * only with what the harness verified. One draft per run, not one per test: several tests often fail
 * for a single defect, and only a person can tell. The template leaves for the person what the
 * harness cannot know. A subject longer than the tracker keeps is cut, never refused.
 */
export function draftFromQaFailures(facts: QaFindingFacts, template: string): TicketDraft {
  if (facts.failures.length === 0) throw new DraftError('A draft needs at least one failed test.');
  const rendered = renderTemplate(template, ticketData(facts)).replace(/\r\n?/g, '\n');
  const firstBreak = rendered.indexOf('\n');
  const head = firstBreak === -1 ? rendered : rendered.slice(0, firstBreak);
  const subject = /^subject:/i.test(head) ? `Subject: ${clip(oneLine(head.slice('subject:'.length)), MAX_SUBJECT_CHARS)}` : head;
  return parseDraft(firstBreak === -1 ? subject : `${subject}${rendered.slice(firstBreak)}`);
}

/** The template a project declared, or the default one. */
export function readTicketTemplate(file: string | undefined): string {
  const source = file === undefined ? DEFAULT_TICKET_TEMPLATE : path.isAbsolute(file) ? file : path.join(REPO_ROOT, file);
  if (!fs.existsSync(source)) throw new DraftError(`The ticket template ${source} does not exist.`);
  return fs.readFileSync(source, 'utf8').replace(/^﻿/, '');
}

