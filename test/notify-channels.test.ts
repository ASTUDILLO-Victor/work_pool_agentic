// Notification channels a machine declares (WP-ADR-054): a webhook, a program, and which
// notifications each takes. No address of a channel shows anywhere, and no text can change what runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { checkNotifyChannels } from '../src/doctor.ts';
import { channelProblems, ChannelError, CommandNotifier, describeChannel, notificationsFor, notifiersFor, readChannels, WebhookNotifier, type LedgerEvent, type Notification } from '../src/notify.ts';

interface Posted {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let dir: string;
let server: http.Server;
let base: string;
let answer = 204;
const posted: Posted[] = [];
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (name: string, value: string | undefined): void => {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
/** A secret of this test machine: its value in a file, its file named in the environment. */
const secret = (name: string, value: string): void => {
  const file = path.join(dir, `${name.toLowerCase()}.txt`);
  fs.writeFileSync(file, `${value}\n`);
  setEnv(`HARNESS_SECRET_${name}_FILE`, file);
};
const channelsFile = (channels: unknown[]): string => {
  const file = path.join(dir, 'channels.json');
  fs.writeFileSync(file, JSON.stringify({ channels }, null, 2));
  return file;
};
const NOTE: Notification = { kind: 'inbox', title: 'Inbox: shop WI-1', body: 'Approve the change', seq: 12, itemId: 'WI-1', projectId: 'shop' };

before(async () => {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      posted.push({ path: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
      response.writeHead(answer, answer >= 300 && answer < 400 ? { location: 'http://127.0.0.1:1/elsewhere' } : {}).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-channels-')));
  posted.length = 0;
  answer = 204;
  // An env file of its own: the secrets of this machine are not read by these tests.
  fs.writeFileSync(path.join(dir, 'harness.env'), '');
  setEnv('HARNESS_ENV_FILE', path.join(dir, 'harness.env'));
  setEnv('HARNESS_NOTIFY_FILE', undefined);
});
afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the channels file', () => {
  test('names each channel, what it is and what it takes; an address never goes in it', () => {
    const good = { channels: [
      { name: 'team-chat', kind: 'webhook', urlSecret: 'CHAT_WEBHOOK_URL', format: 'text', kinds: ['inbox', 'failure'], projects: ['shop'] },
      { name: 'pager', kind: 'command', command: 'C:/tools/page.exe', args: ['--urgent'], kinds: ['quarantine'] },
      { name: 'desk', kind: 'windows' },
    ] };
    assert.deepEqual(channelProblems(good), []);
    assert.deepEqual(channelProblems({ channels: [] }), []);
    assert.deepEqual(channelProblems([]), ['it must be { "channels": [ ... ] }']);

    const text = (channel: unknown, more: unknown[] = []) => channelProblems({ channels: [channel, ...more] }).join('\n');
    assert.match(text({ name: 'Team Chat', kind: 'webhook' }), /channels\[0\] needs a name/);
    assert.match(text({ name: 'chat', kind: 'email' }), /channels\[0\] \(chat\): kind is one of webhook, command, windows/);
    assert.match(text({ name: 'chat', kind: 'webhook', url: 'https://hooks.example.com/T0/B0/secret' }), /the address of a webhook is a credential: keep it in the file of a secret/);
    assert.match(text({ name: 'chat', kind: 'webhook', urlSecret: 'https://hooks.example.com/x' }), /urlSecret is the name of the secret that holds the address/);
    assert.match(text({ name: 'chat', kind: 'webhook', urlSecret: 'CHAT_URL', format: 'slack' }), /format is one of json, text, discord, plain/);
    assert.match(text({ name: 'chat', kind: 'webhook', urlSecret: 'CHAT_URL', kinds: ['everything'] }), /kinds is a list of inbox, failure, quarantine, worker, test/);
    assert.match(text({ name: 'chat', kind: 'webhook', urlSecret: 'CHAT_URL', projects: [] }), /projects is a list of project ids/);
    assert.match(text({ name: 'run', kind: 'command' }), /command is the program to run/);
    assert.match(text({ name: 'chat', kind: 'windows' }, [{ name: 'chat', kind: 'windows' }]), /channels\[1\] \(chat\): that name is taken/);
    assert.match(text({ name: 'file', kind: 'windows' }), /that name is taken/, 'the file is the record, and always there');

    assert.equal(describeChannel(good.channels[0] as never), 'team-chat: webhook (text), address in the secret CHAT_WEBHOOK_URL; takes inbox, failure of shop');
    assert.equal(describeChannel(good.channels[1] as never), 'pager: command C:/tools/page.exe; takes quarantine');
    assert.equal(describeChannel(good.channels[2] as never), 'desk: Windows desktop; takes every kind');
  });

  test('a file that is missing, broken or wrong is said at once, with everything that is wrong', () => {
    assert.throws(() => readChannels(path.join(dir, 'nope.json')), (error: unknown) => error instanceof ChannelError && /does not exist/.test(error.message));
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ "channels": [');
    assert.throws(() => readChannels(path.join(dir, 'broken.json')), /is not valid JSON/);
    assert.throws(() => readChannels(channelsFile([{ name: 'a', kind: 'webhook' }, { name: 'b', kind: 'command' }])), /cannot be used:\n- channels\[0\] \(a\): urlSecret[^\n]*\n- channels\[1\] \(b\): command is the program to run/);
    assert.deepEqual(readChannels(channelsFile([{ name: 'desk', kind: 'windows' }])).map((channel) => channel.name), ['desk']);
  });
});

describe('a webhook channel', () => {
  const send = async (format: string | undefined, note: Notification = NOTE): Promise<Posted> => {
    secret('CHAT_WEBHOOK_URL', `${base}/hooks/T0/B0/a-private-path`);
    await new WebhookNotifier({ name: 'team-chat', urlSecret: 'CHAT_WEBHOOK_URL', ...(format ? { format: format as never } : {}) }, 5_000).send(note);
    return posted.at(-1)!;
  };

  test('posts the notification in the shape its service takes', async () => {
    const json = await send(undefined);
    assert.equal(json.path, '/hooks/T0/B0/a-private-path');
    assert.equal(json.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(json.body), { title: 'Inbox: shop WI-1', body: 'Approve the change', kind: 'inbox', project: 'shop', item: 'WI-1', seq: 12 });
    assert.deepEqual(JSON.parse((await send('text')).body), { text: 'Inbox: shop WI-1\nApprove the change' }, 'what chat services take');
    assert.deepEqual(JSON.parse((await send('discord')).body), { content: 'Inbox: shop WI-1\nApprove the change' });

    const plain = await send('plain');
    assert.deepEqual([plain.headers['content-type'], plain.headers.title, plain.body], ['text/plain; charset=utf-8', 'Inbox: shop WI-1', 'Approve the change']);
    const accented = await send('plain', { ...NOTE, title: 'Bandeja: aprobación pendiente' });
    assert.equal(accented.headers.title, `=?UTF-8?B?${Buffer.from('Bandeja: aprobación pendiente').toString('base64')}?=`, 'a header carries plain characters only');
    assert.equal(JSON.parse((await send('text', { ...NOTE, body: 'x'.repeat(5000) })).body).text.length, 1800, 'a long text is cut, never refused');
  });

  test('no secret of this machine leaves in a message', async () => {
    secret('DEPLOY_KEY', 'a-deploy-key-value-0123456789');
    const sent = await send('json', { ...NOTE, body: 'npm failed with token a-deploy-key-value-0123456789 in the log' });
    assert.equal(JSON.parse(sent.body).body, 'npm failed with token <DEPLOY_KEY> in the log');
  });

  test('a failure names the channel, never its address; a redirect is not followed', async () => {
    secret('CHAT_WEBHOOK_URL', `${base}/hooks/T0/B0/a-private-path`);
    const channel = new WebhookNotifier({ name: 'team-chat', urlSecret: 'CHAT_WEBHOOK_URL' }, 5_000);
    answer = 500;
    await assert.rejects(channel.send(NOTE), (error: Error) => error.message === 'the channel team-chat answered HTTP 500');
    answer = 302;
    await assert.rejects(channel.send(NOTE), /answered HTTP 302 \(a redirect, which is not followed\)/);
    assert.equal(posted.length, 2, 'asked once each time, and not wherever it pointed');

    secret('GONE_URL', 'http://127.0.0.1:9/hooks/a-private-path');
    const gone = await new WebhookNotifier({ name: 'gone', urlSecret: 'GONE_URL' }, 2_000).send(NOTE).then(() => null, (error: Error) => error);
    assert.match(gone!.message, /^the channel gone did not answer/);
    assert.ok(!gone!.message.includes('a-private-path') && !gone!.message.includes('127.0.0.1:9'));

    secret('CLEAR_URL', 'http://chat.example.com/hooks/x');
    assert.throws(() => new WebhookNotifier({ name: 'clear', urlSecret: 'CLEAR_URL' }), (error: unknown) => error instanceof ChannelError && /must be https/.test(error.message) && !error.message.includes('chat.example.com'));
    secret('NOT_A_URL', 'T0/B0/abc');
    assert.throws(() => new WebhookNotifier({ name: 'odd', urlSecret: 'NOT_A_URL' }), /does not hold an address/);
    assert.throws(() => new WebhookNotifier({ name: 'none', urlSecret: 'NOT_CONFIGURED_HERE' }), /HARNESS_SECRET_NOT_CONFIGURED_HERE_FILE is not set/);
  });
});

describe('a command channel', () => {
  test('the text reaches the program only through its environment, and no secret rides along', async () => {
    secret('DEPLOY_KEY', 'a-deploy-key-value-0123456789');
    setEnv('DEPLOY_KEY', 'a-deploy-key-value-0123456789');
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const channel = new CommandNotifier({ name: 'pager', command: 'C:/tools/page.exe', args: ['--urgent'] }, async (file, args, env) => {
      calls.push({ file, args, env });
      return { code: 0, stderr: '' };
    });
    const hostile = '"; Remove-Item -Recurse C:\\ ; $(whoami) `id` a-deploy-key-value-0123456789';
    await channel.send({ kind: 'failure', title: hostile, body: hostile, itemId: 'WI-9', projectId: 'shop' });
    const [call] = calls;
    assert.deepEqual([call!.file, call!.args], ['C:/tools/page.exe', ['--urgent']], 'what runs is what the file says, whatever the text');
    assert.deepEqual([call!.env.HARNESS_NOTIFY_KIND, call!.env.HARNESS_NOTIFY_PROJECT, call!.env.HARNESS_NOTIFY_ITEM], ['failure', 'shop', 'WI-9']);
    assert.equal(call!.env.HARNESS_NOTIFY_TITLE, hostile.replace('a-deploy-key-value-0123456789', '<DEPLOY_KEY>'));
    assert.equal(call!.env.DEPLOY_KEY, undefined, 'a variable named like a secret of this machine is not handed to the program');
    assert.ok(call!.env.PATH !== undefined || call!.env.Path !== undefined);

    const failing = new CommandNotifier({ name: 'pager', command: 'page' }, async () => ({ code: 3, stderr: 'no route to the pager' }));
    await assert.rejects(failing.send(NOTE), /the channel pager failed \(3\): no route to the pager/);
    const missing = new CommandNotifier({ name: 'pager', command: path.join(dir, 'not-a-program.exe') });
    await assert.rejects(missing.send(NOTE), /the channel pager failed \(it could not start\)/);
  });
});

describe('what each channel takes', () => {
  test('a channel hears the kinds and the projects it names; the file hears everything', async () => {
    secret('CHAT_WEBHOOK_URL', `${base}/chat`);
    secret('OPS_WEBHOOK_URL', `${base}/ops`);
    const file = channelsFile([
      { name: 'team-chat', kind: 'webhook', urlSecret: 'CHAT_WEBHOOK_URL', format: 'text', kinds: ['inbox'], projects: ['shop'] },
      { name: 'ops', kind: 'webhook', urlSecret: 'OPS_WEBHOOK_URL', format: 'text', kinds: ['failure', 'quarantine'] },
    ]);
    const notifiers = notifiersFor(undefined, dir, file);
    assert.deepEqual(notifiers.map((notifier) => [notifier.name, notifier.required === true]), [['file', true], ['team-chat', false], ['ops', false]]);
    const deliver = async (note: Notification) => {
      posted.length = 0;
      for (const notifier of notifiers) await notifier.send(note);
      return posted.map((entry) => entry.path);
    };
    assert.deepEqual(await deliver(NOTE), ['/chat']);
    assert.deepEqual(await deliver({ ...NOTE, projectId: 'billing' }), [], 'an approval of another project is not this chat\'s');
    assert.deepEqual(await deliver({ kind: 'failure', title: 'INFRA_FAILURE: WI-2', body: 'docker is down', projectId: 'billing' }), ['/ops']);
    assert.deepEqual(await deliver({ kind: 'quarantine', title: 'Quarantined: qa-shop', body: 'a person has to check' }), ['/ops']);
    assert.deepEqual(await deliver({ kind: 'test', title: 'Test', body: 'hello' }), ['/chat', '/ops'], 'a test reaches every channel');
    assert.equal(fs.readFileSync(path.join(dir, 'notifications.log'), 'utf8').trim().split('\n').length, 5, 'the record holds every one of them');
  });

  test('a notification is about the project of its event', () => {
    const event = (seq: number, type: string, payload: Record<string, unknown>, extra: Partial<LedgerEvent> = {}): LedgerEvent => ({ seq, type, project_id: 'shop', work_item_id: `WI-${seq}`, resource_id: null, payload, ...extra });
    const notes = notificationsFor([
      event(1, 'work_item.submitted', { pool: 'human', goal: 'Approve' }),
      event(2, 'work_item.running', {}),
      event(3, 'resource.status', { status: 'QUARANTINED' }, { project_id: null, resource_id: 'qa-shop' }),
      event(4, 'work_item.completed', { verdict: 'BLOCKED', reasons: ['x'] }, { project_id: 'billing' }),
    ]);
    assert.deepEqual(notes.map((note) => [note.seq, note.kind, note.projectId]), [[1, 'inbox', 'shop'], [3, 'quarantine', undefined], [4, 'failure', 'billing']]);
  });

  test('what is wrong with the channels is known when a worker starts, not at the first notification', () => {
    secret('CHAT_WEBHOOK_URL', `${base}/chat`);
    assert.throws(() => notifiersFor('windows', dir, channelsFile([{ name: 'windows', kind: 'webhook', urlSecret: 'CHAT_WEBHOOK_URL' }])), /The channel name "windows" is taken by a notifier of HARNESS_NOTIFY/);
    assert.throws(() => notifiersFor(undefined, dir, channelsFile([{ name: 'chat', kind: 'webhook', urlSecret: 'MISSING_URL' }])), /HARNESS_SECRET_MISSING_URL_FILE is not set/);
    assert.throws(() => notifiersFor('slack', dir), /Unknown notifier "slack" in HARNESS_NOTIFY; known: windows\. Other channels are declared in the file HARNESS_NOTIFY_FILE names/);
    assert.deepEqual(notifiersFor('windows', dir, channelsFile([{ name: 'desk-2', kind: 'windows', kinds: ['quarantine'] }])).map((notifier) => notifier.name), ['file', 'windows', 'desk-2']);
    assert.deepEqual(notifiersFor(undefined, dir).map((notifier) => notifier.name), ['file'], 'without a channels file, nothing leaves the machine');
  });

  test('the doctor says whether the channels can be used, without sending anything', () => {
    const envFile = path.join(dir, 'harness.env');
    assert.deepEqual(checkNotifyChannels(envFile), [], 'nothing to say while no channels file is configured');
    secret('CHAT_WEBHOOK_URL', `${base}/chat`);
    setEnv('HARNESS_NOTIFY_FILE', channelsFile([{ name: 'team-chat', kind: 'webhook', urlSecret: 'CHAT_WEBHOOK_URL' }, { name: 'pager', kind: 'command', command: 'page' }]));
    assert.deepEqual(checkNotifyChannels(envFile).map((check) => [check.id, check.state, check.detail]), [['notify-channels', 'OK', 'team-chat (webhook), pager (command)']]);
    setEnv('HARNESS_NOTIFY_FILE', channelsFile([{ name: 'team-chat', kind: 'webhook', urlSecret: 'MISSING_URL' }]));
    const missing = checkNotifyChannels(envFile);
    assert.deepEqual([missing[0]!.state, /HARNESS_SECRET_MISSING_URL_FILE is not set/.test(missing[0]!.detail)], ['FALTA', true]);
    setEnv('HARNESS_NOTIFY_FILE', path.join(dir, 'nope.json'));
    assert.equal(checkNotifyChannels(envFile)[0]!.state, 'FALTA');
    assert.equal(posted.length, 0);
  });
});
