// The part of the Model Context Protocol a knowledge base needs, over Streamable HTTP: open a session,
// list the tools, call one. Every message is one JSON-RPC message in a POST; the server answers a
// request with one JSON object, or with an event stream that carries it. The token travels only in
// the Authorization header of requests to the configured server, never in a URL, a log or an error.
import { KnowledgeError } from './types.ts';

/** The version this client asks for; the server answers with the one the session uses. */
const PROTOCOL_VERSION = '2025-11-25';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_RESPONSE_CHARS = 2_000_000;
const MAX_TOOL_PAGES = 5;

export interface ToolResult {
  /** The text blocks of the answer, one per line group. */
  text: string;
  structured: unknown;
  /** The tool ran and reported a failure of its own. */
  isError: boolean;
}

interface JsonRpcMessage {
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export class McpHttpClient {
  private readonly url: string;
  private readonly token: string | null;
  private readonly timeoutMs: number;
  private session: string | null = null;
  private version: string | null = null;
  private nextId = 1;

  constructor(url: string, token: string | null, timeoutMs = 20_000) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new KnowledgeError(`The URL of the knowledge base is not a URL: ${url}`);
    }
    // A token must not cross a network in the clear.
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname))) {
      throw new KnowledgeError(`The URL of the knowledge base must be https (plain http only for a loopback address): ${url}`);
    }
    if (token !== null && !token.trim()) throw new KnowledgeError('The token of the knowledge base is empty.');
    this.url = url;
    this.token = token === null ? null : token.trim();
    this.timeoutMs = timeoutMs;
  }

  private clean(text: string): string {
    return this.token ? text.split(this.token).join('<token>') : text;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(this.session ? { 'mcp-session-id': this.session } : {}),
      ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
    };
  }

  private fail(what: string, status: number, detail = ''): never {
    const hint = status === 401 ? ' The token was not accepted.'
      : status === 403 ? ' This account may not do that.'
        : status === 404 ? ' There is no MCP endpoint at that URL, or the session ended.'
          : status >= 300 && status < 400 ? ' The server redirected the request; check the URL.'
            : '';
    throw new KnowledgeError(this.clean(`The knowledge base refused to ${what} (HTTP ${status}).${hint}${detail ? ` ${detail}` : ''}`));
  }

  /** Reads an event stream until the answer to `id` arrives; the rest of the stream is not waited for. */
  private async answerFromStream(response: Response, id: number): Promise<JsonRpcMessage | null> {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder();
    let pending = '';
    let read = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        pending += decoder.decode(value ?? new Uint8Array(), { stream: !done }).replace(/\r\n?/g, '\n');
        read += value?.length ?? 0;
        if (read > MAX_RESPONSE_CHARS) throw new KnowledgeError('The knowledge base answered with more than the harness reads.');
        let end = pending.indexOf('\n\n');
        while (end !== -1 || (done && pending.trim() !== '')) {
          const event = end === -1 ? pending : pending.slice(0, end);
          pending = end === -1 ? '' : pending.slice(end + 2);
          const data = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
          if (data.trim()) {
            try {
              const message = JSON.parse(data) as JsonRpcMessage;
              if (isRecord(message) && message.id === id && ('result' in message || 'error' in message)) return message;
            } catch {
              // Not a message: a comment or a keep-alive.
            }
          }
          end = pending.indexOf('\n\n');
        }
        if (done) return null;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private async send(method: string, params: Record<string, unknown> | undefined, expectsAnswer: boolean): Promise<Record<string, unknown>> {
    const id = expectsAnswer ? this.nextId++ : null;
    const body = JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params === undefined ? {} : { params }) });
    let response: Response;
    try {
      // Never follow a redirect: the token would travel to wherever it points.
      response = await fetch(this.url, { method: 'POST', headers: this.headers(), body, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new KnowledgeError(`The knowledge base did not answer (${method}): ${this.clean((error as Error).message)}`);
    }
    if (id === null) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 202 && response.status !== 200 && response.status !== 204) this.fail(`take ${method}`, response.status);
      return {};
    }
    const session = response.headers.get('mcp-session-id');
    if (session && method === 'initialize') this.session = session;

    let message: JsonRpcMessage | null = null;
    if (response.status === 200 && (response.headers.get('content-type') ?? '').includes('text/event-stream')) {
      try {
        message = await this.answerFromStream(response, id);
      } catch (error) {
        if (error instanceof KnowledgeError) throw error;
        throw new KnowledgeError(`The knowledge base stopped answering (${method}): ${this.clean((error as Error).message)}`);
      }
    } else {
      const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
      try {
        const parsed: unknown = text.trim() ? JSON.parse(text) : null;
        message = isRecord(parsed) ? (parsed as JsonRpcMessage) : null;
      } catch {
        message = null;
      }
      if (response.status !== 200) this.fail(method, response.status, message?.error?.message ?? '');
    }
    if (!message) throw new KnowledgeError(`The knowledge base gave no answer to ${method}.`);
    if (message.error) throw new KnowledgeError(this.clean(`The knowledge base refused ${method}: ${message.error.message ?? `error ${message.error.code ?? ''}`.trim()}`));
    return message.result ?? {};
  }

  /** Opens the session: both sides agree on a protocol version before anything else is asked. */
  private async open(): Promise<void> {
    if (this.version) return;
    const result = await this.send('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'work-pool-harness', version: '1' } }, true);
    this.version = typeof result.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION;
    await this.send('notifications/initialized', undefined, false);
  }

  async listTools(): Promise<string[]> {
    await this.open();
    const names: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await this.send('tools/list', cursor === undefined ? {} : { cursor }, true);
      for (const tool of Array.isArray(result.tools) ? result.tools : []) if (isRecord(tool) && typeof tool.name === 'string') names.push(tool.name);
      if (typeof result.nextCursor !== 'string' || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return names;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    await this.open();
    const result = await this.send('tools/call', { name, arguments: args }, true);
    const blocks = Array.isArray(result.content) ? result.content : [];
    const text = blocks.flatMap((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n');
    return { text, structured: result.structuredContent ?? null, isError: result.isError === true };
  }

  /** Ends the session, as the protocol asks of a client that is done. A server that does not take it is not an error. */
  async close(): Promise<void> {
    if (!this.session) return;
    const { 'content-type': _, ...headers } = this.headers();
    await fetch(this.url, { method: 'DELETE', headers, redirect: 'manual', signal: AbortSignal.timeout(5_000) }).then((response) => response.body?.cancel()).catch(() => undefined);
    this.session = null;
  }
}
