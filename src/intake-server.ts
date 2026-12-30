// The door a code host knocks on (WP-ADR-053). It is not the API of the harness: whoever calls here
// holds no token of this installation and proves where they call from with the secret of the project,
// event by event. It takes one thing, a POST of an event for a project, and answers at once: the event
// is written down, and what it sets in motion happens after the answer, one event at a time.
import http from 'node:http';
import type { CodeHostFactory } from './codehost.ts';
import { WebhookRefusal } from './codehost/gitlab-webhook.ts';
import type { Pool } from './db/pool.ts';
import { pendingEvents, processEvent, receiveEvent } from './intake.ts';

export interface IntakeContext {
  db: Pool;
  now: () => Date;
  log: (message: string) => void;
  /** How the code host of a project is reached. Default: codeHostFor. */
  hosts?: CodeHostFactory;
}

/** Below the Windows dynamic range, next to the API (WP-ADR-039). */
export const DEFAULT_INTAKE_PORT = 45810;
export const MAX_EVENT_BYTES = 1024 * 1024;
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const ROUTE = /^\/hooks\/([a-z]{1,20})\/([^/]{1,80})$/;

function readBody(request: http.IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_EVENT_BYTES) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

export interface IntakeServer {
  server: http.Server;
  /** Acts on what was taken in and not looked at yet: what a receiver that stopped left behind. */
  drain: () => Promise<number>;
  /** Resolves when everything taken in so far has been acted on. */
  idle: () => Promise<void>;
}

export function createIntakeServer(ctx: IntakeContext): IntakeServer {
  // One event at a time: two of the same project would fetch into the same clone at once.
  let chain: Promise<unknown> = Promise.resolve();
  const later = (id: number): void => {
    chain = chain.then(() => processEvent(ctx.db, id, ctx.now(), ctx.hosts)).then(
      (event) => ctx.log(`intake: event ${event.eventId} of ${event.projectId} (${event.kind}${event.action ? ` ${event.action}` : ''}): ${event.status}${event.outcome ? `, ${event.outcome}` : ''}`),
      (error: Error) => ctx.log(`intake: event ${id} could not be processed: ${error.message}`),
    );
  };

  const server = http.createServer((request, response) => {
    const send = (status: number, body: unknown, extra: Record<string, string> = {}): void => {
      response.writeHead(status, { ...HEADERS, ...extra });
      response.end(JSON.stringify(body));
    };
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const route = ROUTE.exec(url.pathname);
      if (!route) return send(404, { error: 'Not here.' });
      if (request.method !== 'POST') return send(405, { error: 'Only POST.' }, { allow: 'POST' });
      if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(415, { error: 'An event is JSON.' });
      const body = await readBody(request);
      if (body === null) return send(413, { error: 'The event is larger than the harness reads.' });
      const { event, duplicate } = await receiveEvent(ctx.db, route[1]!, decodeURIComponent(route[2]!), request.headers, body, ctx.now());
      // Answered before anything is done: the host only needs to know the event arrived.
      send(202, { accepted: true, duplicate });
      if (!duplicate || event.status === 'pending') later(event.id);
    })().catch((error: unknown) => {
      if (response.headersSent) return;
      if (error instanceof WebhookRefusal) return send(error.status, { error: error.message });
      ctx.log(`intake: a request failed: ${(error as Error).message}`);
      send(500, { error: 'The harness could not take the event.' });
    });
  });

  return {
    server,
    drain: async () => {
      const ids = await pendingEvents(ctx.db);
      for (const id of ids) later(id);
      await chain;
      return ids.length;
    },
    idle: async () => {
      await chain;
    },
  };
}
