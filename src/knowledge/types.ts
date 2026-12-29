// Knowledge bases (WP-ADR-050): what a team wrote down about its project. A project may declare one,
// or none. The harness reads it when an agent starts work, and writes to it only a text a person
// approved, word for word. Bases sit behind one interface (search, record, probe): a folder of text
// files, or any server that speaks the Model Context Protocol over HTTP. Neither carries a credential
// in the profile.

export interface KnowledgeLimits {
  /** Entries shown to an agent. Default 5. */
  maxEntries?: number;
  /** Characters of everything shown to an agent. Default 6000. */
  maxChars?: number;
}

export const DEFAULT_MAX_ENTRIES = 5;
export const DEFAULT_MAX_CHARS = 6000;

export interface FilesKnowledgeProfile {
  kind: 'files';
  /** The folder searched: Markdown and text files, at any depth. */
  dir: string;
  /** Where an approved entry is written. Without it, the base is only read. */
  recordDir?: string;
  /** The template of an entry's text. Default: the one shipped with the harness. */
  template?: string;
  context?: KnowledgeLimits;
}

export interface McpToolCall {
  tool: string;
  /**
   * The arguments of the call. A text may use {{name}}; a text that is exactly one {{name}} takes the
   * value as it is, so a list stays a list and a number a number.
   */
  arguments: Record<string, unknown>;
}

export interface McpKnowledgeProfile {
  kind: 'mcp';
  /** The MCP endpoint (Streamable HTTP). Plain http is accepted only for a loopback address. */
  url: string;
  /** Name of the secret with the bearer token (WP-ADR-043). Without it, the server is asked without one. */
  tokenSecret?: string;
  /** The tool that searches: its arguments use {{query}} and {{limit}}. */
  search: McpToolCall;
  /** The tool that registers an entry. Without it, the base is only read. `template` is the text {{body}} carries. */
  record?: McpToolCall & { template?: string };
  context?: KnowledgeLimits;
}

export type KnowledgeProfile = FilesKnowledgeProfile | McpKnowledgeProfile;

export interface KnowledgeEntry {
  /** Names the entry in its base: a file, or the tool that answered. */
  ref: string;
  title: string;
  text: string;
}

/** The text a person approves and the base receives, nothing else. Its shape is the base's. */
export type KnowledgeDraft =
  | { kind: 'files'; filename: string; text: string }
  | { kind: 'mcp'; tool: string; arguments: Record<string, unknown> };

/** What an approved draft became in the base. */
export interface Recorded {
  /** How the base names the entry: the file written, or what the tool answered. */
  ref: string;
  /** False when the base already held exactly this entry: nothing was written. */
  created: boolean;
}

export interface KnowledgeBase {
  readonly kind: string;
  search(query: string, limit: number): Promise<KnowledgeEntry[]>;
  /** Writes a draft exactly as it reads. */
  record(draft: KnowledgeDraft): Promise<Recorded>;
  /** What the base says about itself, read without writing anything. */
  probe(): Promise<string>;
}

export class KnowledgeError extends Error {
  override name = 'KnowledgeError';
}

/** The part of a profile an approval is bound to: where the entry would go, and through which tool. */
export interface KnowledgeTarget {
  kind: KnowledgeProfile['kind'];
  where: string;
  tool: string | null;
}

/** Where a profile records, or null when it only reads. */
export function targetOf(profile: KnowledgeProfile): KnowledgeTarget | null {
  if (profile.kind === 'files') return profile.recordDir ? { kind: 'files', where: profile.recordDir.replace(/\\/g, '/').replace(/\/+$/, ''), tool: null } : null;
  return profile.record ? { kind: 'mcp', where: profile.url.replace(/\/+$/, ''), tool: profile.record.tool } : null;
}

export const sameTarget = (a: KnowledgeTarget, b: KnowledgeTarget): boolean => a.kind === b.kind && a.where === b.where && a.tool === b.tool;

/** One line a person recognizes the base by. */
export const describeTarget = (target: KnowledgeTarget): string => (target.tool ? `${target.where} (${target.tool})` : target.where);
