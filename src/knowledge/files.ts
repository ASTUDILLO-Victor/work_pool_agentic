// A knowledge base kept as a folder of text files (WP-ADR-050): the simplest one a project can have,
// and the one that needs no server. Searching reads the files; recording writes one new file, never
// over another.
import fs from 'node:fs';
import path from 'node:path';
import { KnowledgeError, type FilesKnowledgeProfile, type KnowledgeBase, type KnowledgeDraft, type KnowledgeEntry, type Recorded } from './types.ts';

const TEXT_FILES = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc']);
const SKIPPED_DIRS = new Set(['node_modules']);
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 512 * 1024;
const EXCERPT_CHARS = 1500;

/** Lower case and without accents, so "Cálculo" finds "calculo". */
export const fold = (text: string): string => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const sameText = (a: string, b: string): boolean => a.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim() === b.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();

function textFiles(root: string): string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (found.length >= MAX_FILES) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) visit(full);
      } else if (entry.isFile() && TEXT_FILES.has(path.extname(entry.name).toLowerCase()) && fs.statSync(full).size <= MAX_FILE_BYTES) {
        found.push(full);
      }
    }
  };
  visit(root);
  return found;
}

/** The lines around the first one that holds a searched word. */
function excerpt(lines: string[], words: string[]): string {
  const first = lines.findIndex((line) => words.some((word) => fold(line).includes(word)));
  const start = Math.max(0, first - 2);
  let text = '';
  for (const line of lines.slice(start)) {
    if (text.length + line.length + 1 > EXCERPT_CHARS) break;
    text += `${line}\n`;
  }
  const cut = text.trim() || lines.join('\n').slice(0, EXCERPT_CHARS);
  return `${start > 0 ? '[...]\n' : ''}${cut}`;
}

export class FilesKnowledge implements KnowledgeBase {
  readonly kind = 'files';
  private readonly profile: FilesKnowledgeProfile;

  constructor(profile: FilesKnowledgeProfile) {
    this.profile = profile;
  }

  private requireDir(): string {
    const { dir } = this.profile;
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new KnowledgeError(`The knowledge base folder does not exist: ${dir}`);
    return dir;
  }

  /** Files that hold the most of the searched words; a word in the title counts more than one in the text. */
  async search(query: string, limit: number): Promise<KnowledgeEntry[]> {
    const dir = this.requireDir();
    const words = [...new Set(fold(query).split(/[^\p{L}\p{N}_]+/u).filter((word) => word.length > 1))];
    if (words.length === 0) return [];
    const needed = words.length > 2 ? 2 : 1;
    const scored: Array<{ entry: KnowledgeEntry; matched: number; inTitle: number }> = [];
    for (const file of textFiles(dir)) {
      const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
      const lines = text.split('\n');
      const ref = path.relative(dir, file).replace(/\\/g, '/');
      const title = lines.map((line) => /^#\s+(.+)$/.exec(line)?.[1]?.trim()).find((heading) => heading) ?? path.basename(file, path.extname(file));
      const folded = fold(text);
      const foldedTitle = fold(`${title} ${ref}`);
      const matched = words.filter((word) => folded.includes(word) || foldedTitle.includes(word)).length;
      if (matched < needed) continue;
      scored.push({ entry: { ref, title, text: excerpt(lines, words) }, matched, inTitle: words.filter((word) => foldedTitle.includes(word)).length });
    }
    scored.sort((a, b) => b.matched - a.matched || b.inTitle - a.inTitle || (a.entry.ref < b.entry.ref ? -1 : 1));
    return scored.slice(0, limit).map((hit) => hit.entry);
  }

  async record(draft: KnowledgeDraft): Promise<Recorded> {
    if (draft.kind !== 'files') throw new KnowledgeError('This draft is not an entry for a folder of files.');
    const { recordDir } = this.profile;
    if (!recordDir) throw new KnowledgeError('This knowledge base is only read: its profile declares no recordDir.');
    // Only a file name: an entry never leaves the folder it is recorded in.
    const name = path.basename(draft.filename);
    if (!name || name !== draft.filename || name.startsWith('.')) throw new KnowledgeError(`"${draft.filename}" is not a file name for an entry.`);
    const file = path.join(recordDir, name);
    const ref = file.replace(/\\/g, '/');
    if (fs.existsSync(file)) {
      if (sameText(fs.readFileSync(file, 'utf8'), draft.text)) return { ref, created: false };
      throw new KnowledgeError(`The knowledge base already has a different ${name}: nothing was written over it.`);
    }
    fs.mkdirSync(recordDir, { recursive: true });
    fs.writeFileSync(file, `${draft.text.replace(/\r\n?/g, '\n').trim()}\n`, { flag: 'wx' });
    return { ref, created: true };
  }

  async probe(): Promise<string> {
    const count = textFiles(this.requireDir()).length;
    return `${count} text file(s) in ${this.profile.dir.replace(/\\/g, '/')}; ${this.profile.recordDir ? `approved entries are written to ${this.profile.recordDir.replace(/\\/g, '/')}` : 'only read'}.`;
  }
}
