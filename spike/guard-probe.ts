// Skeleton step 0: do PreToolUse hooks passed with --settings run under a given isolation, and
// which tool names does a run use (including the one that delivers the structured output)?
//
//   node spike/guard-probe.ts safe-mode
//   node spike/guard-probe.ts project-settings
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { runProcess } from '../src/process.ts';
import { buildArgs, childEnvironment, parseOutput } from '../src/provider/claude-headless.ts';
import type { Isolation } from '../src/provider/types.ts';

// "no-sources" is project-settings with an empty --setting-sources: neither user nor project settings.
const variant = process.argv[2] ?? 'safe-mode';
if (!['safe-mode', 'project-settings', 'no-sources'].includes(variant)) throw new Error('variant must be safe-mode, project-settings or no-sources');
const isolation: Isolation = variant === 'safe-mode' ? 'safe-mode' : 'project-settings';

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const dir = path.join(loadConfig().dataDir, 'experiments', `guard-${stamp}-${variant}`);
const work = path.join(dir, 'work');
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, 'notes.txt'), 'The pilot app exposes /version and /health.\n');

// Observe-only hook: records every call it sees and allows everything (no output, exit 0).
const log = path.join(dir, 'hook-log.jsonl');
const hook = path.join(dir, 'observe-hook.mjs');
fs.writeFileSync(
  hook,
  [
    "import fs from 'node:fs';",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');",
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ event: input.hook_event_name, tool: input.tool_name, inputKeys: Object.keys(input.tool_input ?? {}), mode: input.permission_mode, guardPolicy: process.env.HARNESS_GUARD_POLICY ?? null }) + '\\n');`,
  ].join('\n'),
);
const settings = path.join(dir, 'settings.json');
const forward = (p: string) => p.replace(/\\/g, '/');
fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node "${forward(hook)}"`, timeout: 10 }] }] } }, null, 2));

const args = [
  ...buildArgs({
    runId: 'probe',
    cwd: work,
    prompt: '',
    model: 'opus',
    effort: 'low',
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxBudgetUsd: 0.5,
    timeoutMs: 300_000,
    isolation,
    rawDir: dir,
  }),
  '--settings',
  settings,
];
if (variant === 'no-sources') args[args.indexOf('--setting-sources') + 1] = '';
// A project settings file in the working directory: with "no-sources" its hook must NOT run.
fs.mkdirSync(path.join(work, '.claude'), { recursive: true });
const projectLog = path.join(dir, 'project-hook-log.jsonl');
fs.writeFileSync(
  path.join(work, '.claude', 'settings.json'),
  JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node -e "require('fs').appendFileSync('${forward(projectLog)}', 'project hook ran\\n')"`, timeout: 10 }] }] } }),
);
const prompt =
  'Read the file notes.txt with the Read tool and put its content in the summary field of the result envelope. ' +
  'In limits, state that nothing else was checked.';

const env = { ...childEnvironment(), HARNESS_GUARD_POLICY: 'probe-marker' };
const result = await runProcess('claude', args, { cwd: work, input: prompt, timeoutMs: 300_000, env });
fs.writeFileSync(path.join(dir, 'stdout.json'), result.stdout);
const parsed = parseOutput(result.stdout);
const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];

const projectHookCalls = fs.existsSync(projectLog) ? fs.readFileSync(projectLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;

console.log(JSON.stringify({
  variant,
  args: args.filter((a) => !a.startsWith('{')),
  projectHookCalls,
  dir,
  exitCode: result.exitCode,
  subtype: parsed.subtype,
  costUsd: parsed.costUsd,
  turns: parsed.numTurns,
  envelopeSource: parsed.envelopeSource,
  denials: parsed.permissionDenials,
  hookCalls: lines.length,
  hookSaw: lines,
}, null, 2));
