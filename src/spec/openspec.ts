// The OpenSpec CLI (WORK-POOL-AGENT.md section 3.6, WP-ADR-028): where it is, how the harness runs it,
// and how it reads the tasks and scenarios of a change. It runs with this Node and without a shell,
// like every check, so it works the same on Windows and on the NAS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envFilePath, readEnvFile } from '../config.ts';
import { checkEnvironment, resolveCommand } from '../handlers/context.ts';
import { runProcess } from '../process.ts';
import type { Check } from '../queue.ts';

const PACKAGE_BIN = ['@fission-ai', 'openspec', 'bin', 'openspec.js'];

/** OpenSpec sends usage events to its server on every command unless told not to; nothing leaves this machine. */
export const OPENSPEC_ENV: Record<string, string> = { OPENSPEC_TELEMETRY: '0', DO_NOT_TRACK: '1' };

let globalBin: string | null | undefined;

/**
 * The CLI script: HARNESS_OPENSPEC_BIN when the env file sets it, otherwise the global npm install.
 * Null when neither exists. Forward slashes, so the command line reads the same in every shell.
 */
export async function locateOpenSpec(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const configured = env.HARNESS_OPENSPEC_BIN ?? readEnvFile(envFilePath(env))?.HARNESS_OPENSPEC_BIN;
  if (configured) return fs.existsSync(configured) ? path.resolve(configured).replace(/\\/g, '/') : null;
  if (globalBin !== undefined) return globalBin;
  const { file, args } = resolveCommand('npm', ['root', '-g']);
  const result = await runProcess(file, args, { cwd: os.tmpdir(), timeoutMs: 30_000, env: checkEnvironment() });
  const bin = path.join(result.stdout.trim(), ...PACKAGE_BIN);
  globalBin = result.exitCode === 0 && fs.existsSync(bin) ? bin.replace(/\\/g, '/') : null;
  return globalBin;
}

/** The validation the spec agent may run itself, exactly as written. */
export function validateCheck(bin: string, change: string): Check {
  return { command: 'node', args: [bin, 'validate', change, '--strict', '--no-interactive'] };
}

async function run(bin: string, cwd: string, args: string[]): Promise<{ exitCode: number | null; output: string; stdout: string }> {
  const result = await runProcess(process.execPath, [bin, ...args], { cwd, timeoutMs: 120_000, env: { ...checkEnvironment(), ...OPENSPEC_ENV } });
  return { exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}`.trim(), stdout: result.stdout };
}

export async function openSpecVersion(bin: string): Promise<string | null> {
  const result = await run(bin, os.tmpdir(), ['--version']);
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

/** `openspec new change`: the change folder and its metadata, plus openspec/config.yaml when the repository has none. */
export async function newChange(bin: string, root: string, change: string): Promise<void> {
  const result = await run(bin, root, ['new', 'change', change]);
  if (result.exitCode !== 0) throw new Error(`openspec new change ${change} failed: ${result.output.slice(-1000)}`);
}

export interface ValidationResult {
  passed: boolean;
  issues: string[];
}

/** Strict validation of one change; the harness reads the JSON report, never the agent's word. */
export async function validateChange(bin: string, root: string, change: string): Promise<ValidationResult> {
  const result = await run(bin, root, ['validate', change, '--strict', '--json', '--no-interactive']);
  try {
    const report = JSON.parse(result.stdout) as {
      items?: Array<{ valid: boolean; issues?: Array<{ level: string; path?: string; message: string }> }>;
      status?: Array<{ message: string }>;
    };
    const item = report.items?.[0];
    if (!item) {
      const messages = (report.status ?? []).map((s) => s.message);
      return { passed: false, issues: messages.length > 0 ? messages : ['openspec validate reported no item'] };
    }
    const issues = (item.issues ?? []).map((issue) => `${issue.level}${issue.path ? ` ${issue.path}` : ''}: ${issue.message}`);
    return { passed: item.valid && result.exitCode === 0, issues };
  } catch {
    return { passed: false, issues: [`openspec validate did not produce a report: ${result.output.slice(-1000)}`] };
  }
}

export interface Task {
  id: string;
  text: string;
}

const TASK_LINE = /^\s*-\s*\[[ xX]\]\s+(\d+(?:\.\d+)*)\.?\s+(.+?)\s*$/;

/** The checkbox tasks of tasks.md: "- [ ] 1.1 Description". */
export function parseTasks(markdown: string): Task[] {
  const tasks: Task[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = TASK_LINE.exec(line);
    if (match) tasks.push({ id: match[1]!, text: match[2]! });
  }
  return tasks;
}

export interface Scenario {
  name: string;
  /** The scenario as written, heading included: it travels literally to the developer and the reviewer. */
  text: string;
  file: string;
}

/** The "#### Scenario:" blocks of a spec file, each up to the next heading. */
export function parseScenarios(markdown: string, file: string): Scenario[] {
  const scenarios: Scenario[] = [];
  let current: { name: string; lines: string[] } | null = null;
  const close = () => {
    if (current) scenarios.push({ name: current.name, text: current.lines.join('\n').trim(), file });
    current = null;
  };
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      close();
      const scenario = /^Scenario:\s*(.+?)\s*$/.exec(heading[2]!);
      if (heading[1] === '####' && scenario) current = { name: scenario[1]!, lines: [line] };
      continue;
    }
    current?.lines.push(line);
  }
  close();
  return scenarios;
}

/** Every spec.md of a change folder, relative to that folder, in a stable order. */
export function specFiles(changeDir: string): string[] {
  const dir = path.join(changeDir, 'specs');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replace(/\\/g, '/'))
    .filter((file) => file === 'spec.md' || file.endsWith('/spec.md'))
    .map((file) => `specs/${file}`)
    .sort();
}
