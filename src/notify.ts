// Notifications (WP-ADR-027). They come from the event ledger, not from each handler: whatever writes
// the ledger (a worker or the command line) is covered, and a notifier that was down catches up from
// its cursor. Delivery is at least once.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import type { Queryable } from './db/pool.ts';
import { configuredSecrets, redact, resolveSecrets, withoutSecretVariables } from './secrets.ts';

export const NOTIFICATION_KINDS = ['inbox', 'failure', 'quarantine', 'worker', 'test'] as const;

export interface Notification {
  kind: (typeof NOTIFICATION_KINDS)[number];
  title: string;
  body: string;
  seq?: number;
  itemId?: string;
  /** The project it is about, when the event names one: a channel may take only some projects. */
  projectId?: string;
}

export interface Notifier {
  name: string;
  /** A required notifier is the record: if it fails, the cursor stays and the event is retried. */
  required?: boolean;
  send(notification: Notification): Promise<void>;
}

export interface LedgerEvent {
  seq: number;
  type: string;
  project_id: string | null;
  work_item_id: string | null;
  resource_id: string | null;
  payload: Record<string, unknown>;
}

const clip = (text: unknown, max = 140): string => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

const ALERT_VERDICTS = new Set(['INFRA_FAILURE', 'BLOCKED']);

/** What a person should hear about: a decision waiting for them, a failure the harness cannot fix, a quarantined environment. */
export function notificationsFor(events: LedgerEvent[]): Notification[] {
  const notifications: Notification[] = [];
  for (const event of events) {
    const payload = event.payload ?? {};
    if (event.type === 'work_item.submitted' && payload.pool === 'human') {
      notifications.push({ kind: 'inbox', seq: event.seq, itemId: event.work_item_id ?? undefined, title: `Inbox: ${event.project_id ?? 'harness'} ${event.work_item_id ?? ''}`.trim(), body: clip(payload.goal) });
    } else if (event.type === 'work_item.submitted' && payload.type === 'deploy_request') {
      notifications.push({ kind: 'inbox', seq: event.seq, itemId: event.work_item_id ?? undefined, title: `Deployment: ${event.project_id ?? 'harness'} ${event.work_item_id ?? ''}`.trim(), body: clip(payload.goal) });
    } else if (event.type === 'lease.overdue' && payload.kind === 'resource') {
      // A person's lease never expires on its own (section 6): past its deadline someone has to look.
      // Their claim on the request has the same deadline; the environment is what matters.
      const holder = (payload.holder ?? {}) as { id?: string };
      notifications.push({ kind: 'failure', seq: event.seq, itemId: event.work_item_id ?? undefined, title: `Overdue: ${String(payload.target ?? event.resource_id ?? '')}`.trim(), body: clip(`still held by ${holder.id ?? 'someone'} past its deadline`) });
    } else if (event.type === 'work_item.completed' && ALERT_VERDICTS.has(String(payload.verdict))) {
      const reasons = Array.isArray(payload.reasons) ? payload.reasons.join('; ') : payload.error ?? payload.reason ?? '';
      notifications.push({ kind: 'failure', seq: event.seq, itemId: event.work_item_id ?? undefined, title: `${String(payload.verdict)}: ${event.work_item_id ?? ''}`.trim(), body: clip(reasons || 'see harness status') });
    } else if (event.type === 'resource.status' && payload.status === 'QUARANTINED') {
      notifications.push({ kind: 'quarantine', seq: event.seq, title: `Quarantined: ${event.resource_id ?? ''}`.trim(), body: clip(payload.note || 'a person has to check the environment') });
    }
    // Whatever this event produced is about its project.
    const last = notifications.at(-1);
    if (last && last.seq === event.seq && event.project_id) last.projectId = event.project_id;
  }
  return notifications;
}

/** Appends every notification as a JSON line; always on, and the record of what was sent. */
export class FileNotifier implements Notifier {
  readonly name = 'file';
  readonly required = true;
  private readonly file: string;
  private readonly now: () => Date;

  constructor(file: string, now: () => Date = () => new Date()) {
    this.file = file;
    this.now = now;
  }

  async send(notification: Notification): Promise<void> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${JSON.stringify({ at: this.now().toISOString(), ...notification })}\n`);
  }
}

/**
 * A constant script: the text arrives only through environment variables, so no title or goal can
 * change what PowerShell runs. Windows PowerShell 5.1, because PowerShell 7 cannot load these
 * Windows Runtime types; its AppUserModelID needs no registration.
 */
export const TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$text = $xml.GetElementsByTagName('text')",
  '$null = $text.Item(0).AppendChild($xml.CreateTextNode($env:HARNESS_TOAST_TITLE))',
  '$null = $text.Item(1).AppendChild($xml.CreateTextNode($env:HARNESS_TOAST_BODY))',
  "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))',
].join('; ');

export type ProcessRunner = (file: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<{ code: number | null; stderr: string }>;

const runProcess: ProcessRunner = (file, args, env, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stderr: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });

/** Native toast on this Windows desktop. An edge adapter chosen by configuration, not part of the core (WP-ADR-009). */
export class WindowsToastNotifier implements Notifier {
  readonly name = 'windows';
  private readonly run: ProcessRunner;

  constructor(run: ProcessRunner = runProcess) {
    this.run = run;
  }

  async send(notification: Notification): Promise<void> {
    const env = { ...process.env, HARNESS_TOAST_TITLE: `Harness · ${notification.title}`, HARNESS_TOAST_BODY: notification.body };
    const result = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', TOAST_SCRIPT], env, 15_000);
    if (result.code !== 0) throw new Error(`the Windows toast failed (${result.code}): ${result.stderr.trim().slice(-300)}`);
  }
}

// Channels a machine declares in a file of its own (WP-ADR-054; HARNESS_NOTIFY_FILE in the env file),
// so that a harness with no desktop in front of it can still reach a person: a chat, a phone, a
// program of the owner's. A channel takes the notifications it is told to, and nothing else leaves.

export const CHANNEL_KINDS = ['webhook', 'command', 'windows'] as const;
export const WEBHOOK_FORMATS = ['json', 'text', 'discord', 'plain'] as const;

export interface ChannelProfile {
  /** How it shows in the log and in `notify test`. */
  name: string;
  kind: (typeof CHANNEL_KINDS)[number];
  /** Which notifications it takes. Default: all. */
  kinds?: Array<Notification['kind']>;
  /** Only the ones of these projects, and the ones that are about no project. Default: all. */
  projects?: string[];
  /**
   * webhook: name of the secret that holds its address (WP-ADR-043). The address of an incoming
   * webhook is itself the credential, so it never sits in this file.
   */
  urlSecret?: string;
  /**
   * webhook: what is posted. json: the notification as it is. text: { text }, which chat services
   * take. discord: { content }. plain: the body as text, with the title in a header.
   */
  format?: (typeof WEBHOOK_FORMATS)[number];
  /** command: the program to run, and its arguments. The text reaches it only through its environment. */
  command?: string;
  args?: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** Everything wrong with a channels file, in words a person can act on. Empty when it can be used. */
export function channelProblems(raw: unknown): string[] {
  if (!isRecord(raw) || !Array.isArray(raw.channels)) return ['it must be { "channels": [ ... ] }'];
  const problems: string[] = [];
  const names = new Set<string>();
  raw.channels.forEach((channel, index) => {
    const at = `channels[${index}]`;
    if (!isRecord(channel) || !isText(channel.name) || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(channel.name)) {
      problems.push(`${at} needs a name: lowercase letters, digits, dots, dashes or underscores`);
      return;
    }
    const name = `${at} (${channel.name})`;
    if (names.has(channel.name) || channel.name === 'file') problems.push(`${name}: that name is taken`);
    names.add(channel.name);
    if (!CHANNEL_KINDS.includes(channel.kind as (typeof CHANNEL_KINDS)[number])) problems.push(`${name}: kind is one of ${CHANNEL_KINDS.join(', ')}`);
    if (channel.kinds !== undefined && !(Array.isArray(channel.kinds) && channel.kinds.length > 0 && channel.kinds.every((kind) => NOTIFICATION_KINDS.includes(kind as Notification['kind'])))) problems.push(`${name}: kinds is a list of ${NOTIFICATION_KINDS.join(', ')}`);
    if (channel.projects !== undefined && !(isTextList(channel.projects) && channel.projects.length > 0)) problems.push(`${name}: projects is a list of project ids`);
    if (channel.kind === 'webhook') {
      if (typeof channel.urlSecret !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(channel.urlSecret)) problems.push(`${name}: urlSecret is the name of the secret that holds the address (capital letters, digits and underscores); the address itself never goes in this file`);
      if (channel.url !== undefined) problems.push(`${name}: the address of a webhook is a credential: keep it in the file of a secret and name the secret in urlSecret`);
      if (channel.format !== undefined && !WEBHOOK_FORMATS.includes(channel.format as (typeof WEBHOOK_FORMATS)[number])) problems.push(`${name}: format is one of ${WEBHOOK_FORMATS.join(', ')}`);
    }
    if (channel.kind === 'command') {
      if (!isText(channel.command)) problems.push(`${name}: command is the program to run`);
      if (channel.args !== undefined && !(Array.isArray(channel.args) && channel.args.every((arg) => typeof arg === 'string'))) problems.push(`${name}: args is a list of texts`);
    }
  });
  return problems;
}

export class ChannelError extends Error {
  override name = 'ChannelError';
}

/** Reads the channels a machine declares. Throws ChannelError with everything that is wrong, at once. */
export function readChannels(file: string): ChannelProfile[] {
  if (!fs.existsSync(file)) throw new ChannelError(`The channels file ${file} (HARNESS_NOTIFY_FILE) does not exist.`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new ChannelError(`The channels file ${file} is not valid JSON: ${(error as Error).message}`);
  }
  const problems = channelProblems(raw);
  if (problems.length > 0) throw new ChannelError(`The channels file ${file} cannot be used:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
  return (raw as { channels: ChannelProfile[] }).channels;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_OUTGOING_CHARS = 1800;

/** A header carries only plain characters: anything else goes as the encoded word mail and its relatives read. */
const headerText = (text: string): string => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`);

/**
 * Posts a notification to an address the owner chose: a chat's incoming webhook, a push service, a
 * program of their own. The address is read from its secret and kept in memory only: it is in no log,
 * no error and no event. Only over https; a redirect is never followed.
 */
export class WebhookNotifier implements Notifier {
  readonly name: string;
  private readonly url: string;
  private readonly format: (typeof WEBHOOK_FORMATS)[number];
  private readonly hide: (text: string) => string;
  private readonly timeoutMs: number;

  constructor(profile: Pick<ChannelProfile, 'name' | 'urlSecret' | 'format'>, timeoutMs = 10_000) {
    this.name = profile.name;
    const secrets = resolveSecrets([profile.urlSecret!]);
    this.url = secrets[profile.urlSecret!]!;
    let parsed: URL;
    try {
      parsed = new URL(this.url);
    } catch {
      throw new ChannelError(`The secret ${profile.urlSecret} of the channel ${profile.name} does not hold an address.`);
    }
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname))) throw new ChannelError(`The address of the channel ${profile.name} must be https (plain http only for a loopback address).`);
    this.format = profile.format ?? 'json';
    // Neither the address nor any secret of this machine leaves in a message or shows in a failure.
    this.hide = (text) => redact(text, { ...configuredSecrets(), [profile.urlSecret!]: this.url }).split(parsed.host).join('<host>');
    this.timeoutMs = timeoutMs;
  }

  async send(notification: Notification): Promise<void> {
    const secrets = configuredSecrets();
    const title = redact(notification.title, secrets);
    const body = redact(notification.body, secrets);
    const line = `${title}\n${body}`.slice(0, MAX_OUTGOING_CHARS);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    let payload: string;
    if (this.format === 'text') payload = JSON.stringify({ text: line });
    else if (this.format === 'discord') payload = JSON.stringify({ content: line });
    else if (this.format === 'plain') {
      headers['content-type'] = 'text/plain; charset=utf-8';
      headers.title = headerText(title.slice(0, 200));
      payload = body.slice(0, MAX_OUTGOING_CHARS);
    } else payload = JSON.stringify({ title, body, kind: notification.kind, project: notification.projectId ?? null, item: notification.itemId ?? null, seq: notification.seq ?? null });
    let response: Response;
    try {
      response = await fetch(this.url, { method: 'POST', headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new Error(this.hide(`the channel ${this.name} did not answer: ${(error as Error).message}`));
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status < 200 || response.status >= 300) throw new Error(`the channel ${this.name} answered HTTP ${response.status}${response.status >= 300 && response.status < 400 ? ' (a redirect, which is not followed)' : ''}`);
  }
}

/**
 * Runs a program of the owner's for each notification. Like the toast, its text arrives only through
 * environment variables, so nothing in a title or a goal can change what runs; the program is started
 * without a shell and without the secrets of this machine in its environment.
 */
export class CommandNotifier implements Notifier {
  readonly name: string;
  private readonly command: string;
  private readonly args: string[];
  private readonly run: ProcessRunner;

  constructor(profile: Pick<ChannelProfile, 'name' | 'command' | 'args'>, run: ProcessRunner = runProcess) {
    this.name = profile.name;
    this.command = profile.command!;
    this.args = profile.args ?? [];
    this.run = run;
  }

  async send(notification: Notification): Promise<void> {
    const secrets = configuredSecrets();
    const env = {
      ...withoutSecretVariables(process.env),
      HARNESS_NOTIFY_KIND: notification.kind,
      HARNESS_NOTIFY_TITLE: redact(notification.title, secrets),
      HARNESS_NOTIFY_BODY: redact(notification.body, secrets),
      HARNESS_NOTIFY_PROJECT: notification.projectId ?? '',
      HARNESS_NOTIFY_ITEM: notification.itemId ?? '',
    };
    const result = await this.run(this.command, this.args, env, 30_000);
    if (result.code !== 0) throw new Error(`the channel ${this.name} failed (${result.code ?? 'it could not start'}): ${result.stderr.trim().slice(-300)}`);
  }
}

/** A channel that takes only some notifications. A test reaches every channel, whatever it takes. */
class FilteredNotifier implements Notifier {
  readonly name: string;
  private readonly inner: Notifier;
  private readonly kinds: Set<string> | null;
  private readonly projects: Set<string> | null;

  constructor(inner: Notifier, profile: Pick<ChannelProfile, 'kinds' | 'projects'>) {
    this.name = inner.name;
    this.inner = inner;
    this.kinds = profile.kinds ? new Set(profile.kinds) : null;
    this.projects = profile.projects ? new Set(profile.projects) : null;
  }

  async send(notification: Notification): Promise<void> {
    if (notification.kind !== 'test') {
      if (this.kinds && !this.kinds.has(notification.kind)) return;
      // What is about no project (an environment in quarantine) is everyone's to know.
      if (this.projects && notification.projectId !== undefined && !this.projects.has(notification.projectId)) return;
    }
    await this.inner.send(notification);
  }
}

/** One line per channel, for a person: what it is and what it takes, never where it posts. */
export function describeChannel(channel: ChannelProfile): string {
  const what = channel.kind === 'webhook' ? `webhook (${channel.format ?? 'json'}), address in the secret ${channel.urlSecret}` : channel.kind === 'command' ? `command ${channel.command}` : 'Windows desktop';
  return `${channel.name}: ${what}; takes ${channel.kinds ? channel.kinds.join(', ') : 'every kind'}${channel.projects ? ` of ${channel.projects.join(', ')}` : ''}`;
}

/**
 * The notifiers of this machine: the file, which is always on and is the record; the ones named in
 * HARNESS_NOTIFY (comma separated); and the channels of the file HARNESS_NOTIFY_FILE names.
 */
export function notifiersFor(setting: string | undefined, dataDir: string, channelsFile?: string): Notifier[] {
  const notifiers: Notifier[] = [new FileNotifier(path.join(dataDir, 'notifications.log'))];
  for (const name of (setting ?? '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean)) {
    if (name === 'windows') notifiers.push(new WindowsToastNotifier());
    else throw new Error(`Unknown notifier "${name}" in HARNESS_NOTIFY; known: windows. Other channels are declared in the file HARNESS_NOTIFY_FILE names.`);
  }
  for (const channel of channelsFile ? readChannels(channelsFile) : []) {
    if (notifiers.some((notifier) => notifier.name === channel.name)) throw new ChannelError(`The channel name "${channel.name}" is taken by a notifier of HARNESS_NOTIFY.`);
    const inner: Notifier = channel.kind === 'webhook' ? new WebhookNotifier(channel) : channel.kind === 'command' ? new CommandNotifier(channel) : Object.assign(new WindowsToastNotifier(), { name: channel.name });
    notifiers.push(channel.kinds || channel.projects ? new FilteredNotifier(inner, channel) : inner);
  }
  return notifiers;
}

const CURSOR = 'default';

/**
 * Sends what happened since the cursor and moves the cursor past it. The first time, it starts at the
 * current end of the ledger: history is not replayed. If a required notifier (the file) fails, the
 * cursor stays before that event and it is sent again on the next call. An optional channel that
 * fails is reported but does not hold the cursor: a desktop that blocks toasts must not freeze the
 * record.
 *
 * With several workers, one delivers at a time: the others find the lock taken and leave the events to
 * it, so nothing is sent twice. The lock is held by a session, and released when it ends.
 */
export async function deliverPending(db: Queryable, notifiers: Notifier[], now: Date, pageSize = 200): Promise<{ sent: number; failures: string[] }> {
  if (!(db instanceof pg.Pool)) return deliverFrom(db, notifiers, now, pageSize);
  const client = await db.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext('harness:notifier')) AS ok");
    if (!rows[0]?.ok) return { sent: 0, failures: [] };
    try {
      return await deliverFrom(client, notifiers, now, pageSize);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('harness:notifier'))");
    }
  } finally {
    client.release();
  }
}

async function deliverFrom(db: Queryable, notifiers: Notifier[], now: Date, pageSize: number): Promise<{ sent: number; failures: string[] }> {
  const cursor = await db.query<{ last_seq: string }>('SELECT last_seq FROM notifier_cursor WHERE id = $1', [CURSOR]);
  if (!cursor.rows[0]) {
    await db.query("INSERT INTO notifier_cursor (id, last_seq, updated_at) VALUES ($1, (SELECT coalesce(max(seq), 0) FROM events), $2) ON CONFLICT (id) DO NOTHING", [CURSOR, now]);
    return { sent: 0, failures: [] };
  }
  let lastSeq = Number(cursor.rows[0].last_seq);
  let sent = 0;
  const failures: string[] = [];
  for (;;) {
    const { rows } = await db.query<LedgerEvent & { seq: string }>(
      'SELECT seq, type, project_id, work_item_id, resource_id, payload FROM events WHERE seq > $1 ORDER BY seq LIMIT $2',
      [lastSeq, pageSize],
    );
    if (rows.length === 0) break;
    const events = rows.map((row) => ({ ...row, seq: Number(row.seq) }));
    const bySeq = new Map<number, Notification[]>();
    for (const notification of notificationsFor(events)) bySeq.set(notification.seq!, [...(bySeq.get(notification.seq!) ?? []), notification]);
    for (const event of events) {
      for (const notification of bySeq.get(event.seq) ?? []) {
        let recordFailed = false;
        for (const notifier of notifiers) {
          try {
            await notifier.send(notification);
          } catch (error) {
            failures.push(`${notifier.name}: ${(error as Error).message}`);
            if (notifier.required) recordFailed = true;
          }
        }
        if (recordFailed) {
          await db.query('UPDATE notifier_cursor SET last_seq = $2, updated_at = $3 WHERE id = $1', [CURSOR, lastSeq, now]);
          return { sent, failures };
        }
        sent++;
      }
      lastSeq = event.seq;
    }
    await db.query('UPDATE notifier_cursor SET last_seq = $2, updated_at = $3 WHERE id = $1', [CURSOR, lastSeq, now]);
    if (rows.length < pageSize) break;
  }
  return { sent, failures };
}
