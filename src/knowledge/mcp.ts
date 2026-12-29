// A knowledge base behind a Model Context Protocol server (WP-ADR-050). The profile names the tool
// that searches and, optionally, the tool that registers an entry, each with its arguments: the
// vocabulary of the base stays in the profile, not in the harness. The answer of a search reaches the
// agent as the server gave it.
import { McpHttpClient } from './mcp-client.ts';
import { renderTemplate } from '../tracker/template.ts';
import { KnowledgeError, type KnowledgeBase, type KnowledgeDraft, type KnowledgeEntry, type McpKnowledgeProfile, type Recorded } from './types.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const WHOLE = /^\s*\{\{\s*([A-Za-z_][\w.]*)\s*\}\}\s*$/;
const MAX_REF_CHARS = 300;

function valueAt(data: Record<string, unknown>, name: string): unknown {
  let value: unknown = data;
  for (const part of name.split('.')) {
    if (!isRecord(value) || !(part in value)) return undefined;
    value = value[part];
  }
  return value;
}

/**
 * The arguments of a tool call, filled in. A text that is exactly one {{name}} takes the value as it
 * is (a list stays a list); any other text is rendered as a template.
 */
export function renderArguments(value: unknown, data: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = WHOLE.exec(value);
    if (whole) {
      const found = valueAt(data, whole[1]!);
      if (found !== undefined && found !== null && typeof found !== 'string') return found;
    }
    return renderTemplate(value, data);
  }
  if (Array.isArray(value)) return value.map((entry) => renderArguments(entry, data));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, renderArguments(entry, data)]));
  return value;
}

/** Every text inside the arguments of a tool call. */
export function argumentTexts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(argumentTexts);
  if (isRecord(value)) return Object.values(value).flatMap(argumentTexts);
  return [];
}

/** JSON is shown indented, so a person and an agent read it alike; anything else, as it came. */
function readable(text: string, structured: unknown): string {
  if (structured !== null && structured !== undefined) return JSON.stringify(structured, null, 2);
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? JSON.stringify(parsed, null, 2) : text;
  } catch {
    return text;
  }
}

export class McpKnowledge implements KnowledgeBase {
  readonly kind = 'mcp';
  private readonly profile: McpKnowledgeProfile;
  private readonly token: string | null;
  private readonly timeoutMs: number;

  constructor(profile: McpKnowledgeProfile, token: string | null, timeoutMs = 20_000) {
    this.profile = profile;
    this.token = token;
    this.timeoutMs = timeoutMs;
    // Fails here, before any work, when the URL cannot be used.
    new McpHttpClient(profile.url, token, timeoutMs);
  }

  private async withClient<T>(work: (client: McpHttpClient) => Promise<T>): Promise<T> {
    const client = new McpHttpClient(this.profile.url, this.token, this.timeoutMs);
    try {
      return await work(client);
    } finally {
      await client.close();
    }
  }

  async search(query: string, limit: number): Promise<KnowledgeEntry[]> {
    const { tool } = this.profile.search;
    const args = renderArguments(this.profile.search.arguments, { query, limit }) as Record<string, unknown>;
    const result = await this.withClient((client) => client.callTool(tool, args));
    if (result.isError) throw new KnowledgeError(`The tool ${tool} of the knowledge base failed: ${result.text.replace(/\s+/g, ' ').trim().slice(0, MAX_REF_CHARS)}`);
    const text = readable(result.text, result.structured).trim();
    return text ? [{ ref: tool, title: '', text }] : [];
  }

  async record(draft: KnowledgeDraft): Promise<Recorded> {
    if (draft.kind !== 'mcp') throw new KnowledgeError('This draft is not a call to a tool of the knowledge base.');
    const declared = this.profile.record?.tool;
    if (!declared) throw new KnowledgeError('This knowledge base is only read: its profile declares no record tool.');
    // The person approves the arguments; the tool is the profile's, whatever the draft says.
    if (draft.tool !== declared) throw new KnowledgeError(`The draft calls ${draft.tool}, and the profile records with ${declared}.`);
    const result = await this.withClient((client) => client.callTool(declared, draft.arguments));
    const answer = readable(result.text, result.structured).replace(/\s+/g, ' ').trim();
    if (result.isError) throw new KnowledgeError(`The knowledge base did not take the entry (${declared}): ${answer.slice(0, 1000)}`);
    return { ref: answer.slice(0, MAX_REF_CHARS) || declared, created: true };
  }

  async probe(): Promise<string> {
    const tools = await this.withClient((client) => client.listTools());
    const missing = [this.profile.search.tool, ...(this.profile.record ? [this.profile.record.tool] : [])].filter((tool) => !tools.includes(tool));
    if (missing.length > 0) throw new KnowledgeError(`The server at ${this.profile.url} does not offer ${missing.join(' nor ')}. Its tools: ${tools.join(', ') || 'none'}.`);
    return `${this.profile.url} answers with ${tools.length} tool(s); it searches with ${this.profile.search.tool} and ${this.profile.record ? `records with ${this.profile.record.tool}` : 'is only read'}.`;
  }
}
