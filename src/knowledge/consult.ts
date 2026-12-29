// Asking the knowledge base of a project when an agent starts an item (WP-ADR-050). The harness asks,
// not the agent: the agent gets no tool nor token for the base, only the answer, as data. A base that
// does not answer never stops an item.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { emit, tx, type Actor } from '../events.ts';
import type { HandlerContext } from '../handlers/context.ts';
import type { Project } from '../projects.ts';
import type { WorkItem } from '../queue.ts';
import { configuredSecrets, redact, resolveSecrets } from '../secrets.ts';
import { FilesKnowledge, fold } from './files.ts';
import { McpKnowledge } from './mcp.ts';
import type { Consulted } from './prompt.ts';
import { DEFAULT_MAX_CHARS, DEFAULT_MAX_ENTRIES, KnowledgeError, type KnowledgeBase, type KnowledgeEntry, type KnowledgeProfile } from './types.ts';

export type KnowledgeFactory = (profile: KnowledgeProfile) => KnowledgeBase;

/** The base of a profile, with its token read from the secret file (WP-ADR-043). No agent ever gets it. */
export const knowledgeFor: KnowledgeFactory = (profile) => {
  if (profile.kind === 'files') return new FilesKnowledge(profile);
  const token = profile.tokenSecret ? resolveSecrets([profile.tokenSecret])[profile.tokenSecret]! : null;
  return new McpKnowledge(profile, token);
};

// Words that say what to do or tie a sentence together, in the two languages the harness is used in:
// they are in every goal and name nothing a base could be searched for.
const COMMON_WORDS = new Set([
  'this', 'that', 'with', 'from', 'into', 'when', 'then', 'than', 'have', 'will', 'should', 'would', 'could', 'must', 'make', 'does', 'done', 'also', 'only', 'some', 'such',
  'each', 'other', 'more', 'most', 'very', 'just', 'been', 'being', 'were', 'what', 'your', 'over', 'under', 'again', 'same', 'both', 'between', 'because', 'through', 'during',
  'without', 'within', 'where', 'which', 'while', 'there', 'their', 'them', 'they', 'these', 'those', 'about', 'after', 'before', 'instead', 'every', 'still', 'never', 'always',
  'fix', 'fixes', 'fixed', 'add', 'adds', 'added', 'change', 'changes', 'changed', 'update', 'updates', 'updated', 'remove', 'removes', 'removed', 'implement', 'create', 'allow',
  'para', 'como', 'cuando', 'donde', 'desde', 'hasta', 'sobre', 'entre', 'este', 'esta', 'estos', 'estas', 'esos', 'esas', 'pero', 'porque', 'tambien', 'solo', 'cada',
  'todo', 'toda', 'todos', 'todas', 'otro', 'otra', 'otros', 'otras', 'debe', 'deben', 'puede', 'pueden', 'hacer', 'hace', 'haga', 'tiene', 'tienen', 'sean', 'estan', 'sera',
  'tras', 'ante', 'bajo', 'segun', 'sino', 'ademas', 'mismo', 'misma', 'menos', 'antes', 'despues', 'durante', 'mediante', 'siempre', 'nunca', 'aunque', 'mientras',
  'agregar', 'anadir', 'corregir', 'cambiar', 'arreglar', 'actualizar', 'quitar', 'eliminar', 'implementar', 'crear', 'permitir', 'que', 'los', 'las', 'una', 'unos', 'unas', 'del', 'con', 'por', 'sin',
]);
const MAX_KEYWORDS = 6;

/**
 * The words of a goal worth searching a base for: names first (an identifier, a ticket number), then
 * the other long words, in the order they were written.
 */
export function keywordsOf(text: string, max = MAX_KEYWORDS): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const words: string[] = [];
  for (const word of text.split(/[^\p{L}\p{N}_]+/u)) {
    const key = fold(word);
    const isName = /[_\d]/.test(word) || /\p{Ll}\p{Lu}/u.test(word);
    if (seen.has(key) || COMMON_WORDS.has(key) || (isName ? word.length < 3 : word.length < 4)) continue;
    seen.add(key);
    (isName ? names : words).push(word);
  }
  return [...names, ...words].slice(0, max);
}

const CONSULT_FILE = 'knowledge.json';
/** The item holds its lease while the base is asked, with no heartbeat running: the wait is short and bounded. */
const CONSULT_DEADLINE_MS = 30_000;

function withinDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new KnowledgeError(`The knowledge base took more than ${ms / 1000} seconds.`)), ms);
  });
  // Whatever arrives after the deadline is dropped, and its failure is not left unhandled.
  work.catch(() => undefined);
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function fit(entries: KnowledgeEntry[], maxChars: number): KnowledgeEntry[] {
  const kept: KnowledgeEntry[] = [];
  let left = maxChars;
  for (const entry of entries) {
    if (kept.length > 0 && left < 200) break;
    const text = entry.text.length > left ? `${entry.text.slice(0, Math.max(left, 0)).trimEnd()}\n[truncated]` : entry.text;
    kept.push({ ...entry, text });
    left -= text.length;
  }
  return kept;
}

/** What an item searches the base for: the words the person gave, or the ones of its request and goal. */
export function queryOf(item: Pick<WorkItem, 'envelope'>): string {
  const asked = typeof item.envelope.knowledge_query === 'string' ? item.envelope.knowledge_query.trim() : '';
  return asked || keywordsOf(`${typeof item.envelope.request === 'string' ? item.envelope.request : ''} ${item.envelope.goal}`).join(' ');
}

/**
 * What the project's base has about an item, asked once per item and kept next to its runs: a retry
 * sees what the first attempt saw. Never throws: a base that fails leaves the item without that help,
 * and the ledger says so.
 */
export async function consult(ctx: Pick<HandlerContext, 'db' | 'dataDir' | 'now' | 'log' | 'workerId' | 'knowledge'>, project: Project, item: WorkItem): Promise<Consulted | null> {
  const profile = project.profile.knowledge;
  if (!profile) return null;
  const file = path.join(ctx.dataDir, 'runs', item.id, CONSULT_FILE);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Consulted;
    if (typeof saved.query === 'string' && Array.isArray(saved.entries)) return saved.entries.length > 0 ? saved : null;
  } catch {
    // Not asked yet.
  }
  const query = queryOf(item);
  if (!query) return null;
  const actor: Actor = { kind: 'system', id: ctx.workerId };
  const record = async (type: string, payload: Record<string, unknown>): Promise<void> => {
    await tx(ctx.db, async (client) => emit(client, { type, actor, occurredAt: ctx.now(), projectId: project.id, workItemId: item.id, payload: { base: profile.kind, query, ...payload } }));
  };
  try {
    const secrets = configuredSecrets();
    const limit = profile.context?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const found = await withinDeadline((ctx.knowledge ?? knowledgeFor)(profile).search(query, limit), CONSULT_DEADLINE_MS);
    const entries = fit(found.slice(0, limit).map((entry) => ({ ref: entry.ref, title: redact(entry.title, secrets), text: redact(entry.text, secrets) })), profile.context?.maxChars ?? DEFAULT_MAX_CHARS);
    const consulted: Consulted = { query, entries };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(consulted, null, 2)}\n`);
    await record('knowledge.consulted', { entries: entries.length, refs: entries.map((entry) => entry.ref), chars: entries.reduce((sum, entry) => sum + entry.text.length, 0), sha256: crypto.createHash('sha256').update(JSON.stringify(consulted)).digest('hex') });
    ctx.log(`${item.id}: the knowledge base returned ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} for "${query}"`);
    return entries.length > 0 ? consulted : null;
  } catch (error) {
    const reason = redact((error as Error).message, configuredSecrets()).slice(0, 500);
    ctx.log(`${item.id}: the knowledge base did not help (${reason}); the item goes on without it`);
    await record('knowledge.unavailable', { reason }).catch(() => undefined);
    return null;
  }
}
