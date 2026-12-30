// What GitLab says when it calls (WP-ADR-053), and whether it is GitLab that says it. An event is
// believed only when it proves it knows the secret of the project:
//
//   - with a signing token (whsec_...): the signature of the Standard Webhooks specification, an
//     HMAC-SHA256 over "<id>.<date>.<body>" in the webhook-signature header, and a date that is recent,
//     so a copy of an old event cannot be sent again;
//   - with any other secret: the token GitLab sends as it is, in X-Gitlab-Token, for servers older
//     than signing tokens. It proves who sends, not what was sent nor when.
//
// Nothing an event says is trusted beyond which merge request to look at: the harness asks the server.
import crypto from 'node:crypto';

export interface InboundEvent {
  /** The id its sender gave it: the same across its retries. */
  id: string;
  /** merge_request, push, pipeline... */
  kind: string;
  action: string | null;
  mergeRequest: number | null;
}

export class WebhookRefusal extends Error {
  override name = 'WebhookRefusal';
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** How far the date of a signed event may be from now, either way. */
export const MAX_EVENT_AGE_SECONDS = 5 * 60;
const SIGNING_PREFIX = 'whsec_';

const sameBytes = (a: Buffer, b: Buffer): boolean => a.length === b.length && crypto.timingSafeEqual(a, b);
const header = (headers: Record<string, string | string[] | undefined>, name: string): string => {
  const value = headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? '';
};

/** Refuses an event that does not prove it comes from the host of the project. Never says which check failed. */
function authenticate(secret: string, headers: Record<string, string | string[] | undefined>, body: Buffer, now: Date): void {
  const refused = new WebhookRefusal(401, 'The event was not accepted.');
  if (secret.startsWith(SIGNING_PREFIX)) {
    const id = header(headers, 'webhook-id');
    const timestamp = header(headers, 'webhook-timestamp');
    const signatures = header(headers, 'webhook-signature').split(' ').filter(Boolean);
    if (!id || !/^\d+$/.test(timestamp) || signatures.length === 0) throw refused;
    if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_EVENT_AGE_SECONDS) throw refused;
    const key = Buffer.from(secret.slice(SIGNING_PREFIX.length), 'base64');
    if (key.length === 0) throw refused;
    const expected = Buffer.from(`v1,${crypto.createHmac('sha256', key).update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), body])).digest('base64')}`);
    if (!signatures.some((signature) => sameBytes(Buffer.from(signature), expected))) throw refused;
    return;
  }
  const given = header(headers, 'x-gitlab-token');
  // Compared as digests, so neither the length nor the content of the secret shows in the time it takes.
  const digest = (text: string): Buffer => crypto.createHash('sha256').update(text).digest();
  if (!given || !sameBytes(digest(given), digest(secret))) throw refused;
}

/**
 * Checks an event and reads the little the harness uses of it. Throws WebhookRefusal: 401 when it
 * does not prove where it comes from, 400 when it does but cannot be read.
 */
export function readGitLabEvent(secret: string, headers: Record<string, string | string[] | undefined>, body: Buffer, now: Date): InboundEvent {
  authenticate(secret, headers, body, now);
  // The id that stays the same when the host sends the event again; older servers only give the last one.
  const id = header(headers, 'webhook-id') || header(headers, 'idempotency-key') || header(headers, 'x-gitlab-event-uuid');
  if (!id || id.length > 200) throw new WebhookRefusal(400, 'The event carries no id to tell it from its own retries.');
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    throw new WebhookRefusal(400, 'The event is not JSON.');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new WebhookRefusal(400, 'The event is not a JSON object.');
  const event = payload as { object_kind?: unknown; object_attributes?: { iid?: unknown; action?: unknown } };
  const kind = typeof event.object_kind === 'string' && /^[a-z_]{1,40}$/.test(event.object_kind) ? event.object_kind : 'unknown';
  const attributes = typeof event.object_attributes === 'object' && event.object_attributes !== null ? event.object_attributes : {};
  const action = typeof attributes.action === 'string' && /^[a-z_]{1,40}$/.test(attributes.action) ? attributes.action : null;
  const mergeRequest = kind === 'merge_request' && Number.isInteger(attributes.iid) && (attributes.iid as number) > 0 ? (attributes.iid as number) : null;
  return { id, kind, action, mergeRequest };
}
