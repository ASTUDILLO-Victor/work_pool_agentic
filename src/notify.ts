// Notifications (WP-ADR-027). They come from the event ledger, not from each handler: whatever writes
// the ledger (a worker or the command line) is covered, and a notifier that was down catches up from
// its cursor. Delivery is at least once.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import type { Queryable } from './db/pool.ts';

export interface Notification {
  kind: 'inbox' | 'failure' | 'quarantine' | 'worker' | 'test';
  title: string;
  body: string;
  seq?: number;
  itemId?: string;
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

/** The notifiers named in HARNESS_NOTIFY (comma separated), plus the file, which is always on. */
export function notifiersFor(setting: string | undefined, dataDir: string): Notifier[] {
  const notifiers: Notifier[] = [new FileNotifier(path.join(dataDir, 'notifications.log'))];
  for (const name of (setting ?? '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean)) {
    if (name === 'windows') notifiers.push(new WindowsToastNotifier());
    else throw new Error(`Unknown notifier "${name}" in HARNESS_NOTIFY; known: windows.`);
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
