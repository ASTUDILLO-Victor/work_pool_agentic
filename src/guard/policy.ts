// The policy guard (WP-ADR-015): decides every tool call an agent makes, independently of the
// permission rules of Claude Code. Pure function; the hook in hook.ts only feeds it.
import fs from 'node:fs';
import path from 'node:path';
import { matchesAny, normalizeRelative } from '../glob.ts';

export interface GuardPolicy {
  version: 1;
  /** Real (long, resolved) path of the worktree: nothing outside it can be read or written. */
  root: string;
  writeAllow: string[];
  writeDeny: string[];
  /** Exact command lines the agent may run, such as "node --test". */
  commands: string[];
  /** Commands of `commands` that may also be followed by paths inside the worktree (WP-ADR-023). */
  pathCommands?: string[];
  /** Tools allowed without inspection: the structured result tool and harmless bookkeeping. */
  extraTools: string[];
  logPath: string;
}

export interface ToolCall {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
}

export interface Decision {
  decision: 'allow' | 'deny';
  rule: string;
  reason: string;
  target?: string;
}

export const DEFAULT_EXTRA_TOOLS = ['StructuredOutput', 'TodoWrite'];
/** Files that hold or may hold secrets: never readable nor writable by an agent (WP-ADR-021). */
export const SECRET_FILES = [
  '.env', '**/.env', '*.env', '**/*.env', '.env.*', '**/.env.*',
  '.npmrc', '**/.npmrc', '.npmrc.*', '**/.npmrc.*',
  'environments/**', '**/environments/**',
  'npm_token.txt', '**/npm_token.txt',
];

/** Never writable, whatever the scope says: version control, agent configuration and secrets. */
export const ALWAYS_DENIED_WRITES = ['.git/**', '**/.git/**', '.claude/**', '**/.claude/**', ...SECRET_FILES];

const READ_TOOLS: Record<string, string> = { Read: 'file_path', Glob: 'path', Grep: 'path', LS: 'path' };
const WRITE_TOOLS: Record<string, string> = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

// Defense in depth: forbidden even if a policy ever lists them (from AmbienteErpIA guardia-comandos.mjs).
const FORBIDDEN_COMMANDS = [
  { rule: 'git-history', re: /(^|[\s"'\\/])git(\.exe)?["']?\s+(?:-\S+\s+(?:\S+\s+)?)*(commit|push|merge|rebase|reset|checkout|switch|branch|tag|worktree|remote|config)\b/i },
  { rule: 'recursive-delete', re: /(^|\s)(rm\s+[^\n]*-[a-z]*r|Remove-Item\b[^\n]*-Recurse|rmdir\s|rd\s)/i },
];
const COMPOUND = /[;&|`\n\r<>]|\$\(/;

const deny = (rule: string, reason: string, target?: string): Decision => ({ decision: 'deny', rule, reason, ...(target ? { target } : {}) });
const allow = (rule: string, target?: string): Decision => ({ decision: 'allow', rule, reason: 'allowed by the policy', ...(target ? { target } : {}) });

/** Resolves symlinks and junctions in the part of the path that exists; a new file keeps its own name. */
export function resolveReal(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  const real = fs.existsSync(existing) ? fs.realpathSync.native(existing) : existing;
  return path.join(real, ...rest);
}

/** The path relative to the root, or null when it falls outside it. */
export function insideRoot(root: string, target: string): string | null {
  const relative = path.relative(root, target);
  if (relative === '') return '';
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return normalizeRelative(relative);
}

function pathCheck(policy: GuardPolicy, call: ToolCall, key: string, optional: boolean): { relative: string; absolute: string } | Decision {
  const raw = call.tool_input?.[key];
  if (raw === undefined || raw === null || raw === '') {
    if (!optional) return deny('missing-path', `the call has no ${key}`);
    const cwd = resolveReal(call.cwd ?? policy.root);
    const relative = insideRoot(policy.root, cwd);
    return relative === null ? deny('outside-root', `working directory ${cwd} is outside the worktree`, cwd) : { relative, absolute: cwd };
  }
  if (typeof raw !== 'string') return deny('bad-path', `${key} is not a string`);
  const absolute = resolveReal(path.isAbsolute(raw) ? raw : path.join(call.cwd ?? policy.root, raw));
  const relative = insideRoot(policy.root, absolute);
  return relative === null ? deny('outside-root', `${absolute} is outside the worktree`, absolute) : { relative, absolute };
}

const isDecision = (value: unknown): value is Decision => typeof value === 'object' && value !== null && 'decision' in value;

export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

const PATH_ARGUMENT = /^[\w./\\-]+$/;

/**
 * A listed check followed by paths: each one relative, inside the worktree and not a secret file.
 * Options are refused (no `--config` or the like), so the run is the same check over fewer tests.
 */
function pathArguments(policy: GuardPolicy, command: string, args: string[]): Decision {
  for (const arg of args) {
    if (arg.startsWith('-') || !PATH_ARGUMENT.test(arg)) return deny('path-argument', `"${arg}" is not a plain relative path; options are not allowed after the command`, command);
    const relative = insideRoot(policy.root, resolveReal(path.join(policy.root, arg)));
    if (relative === null) return deny('outside-root', `"${arg}" is outside the worktree`, command);
    if (relative !== '' && matchesAny(relative, SECRET_FILES)) return deny('secret-file', `"${arg}" may hold secrets`, command);
  }
  return allow('listed-command-with-paths', command);
}

export function decide(policy: GuardPolicy, call: ToolCall): Decision {
  const tool = call.tool_name ?? '';
  if (policy.extraTools.includes(tool)) return allow('extra-tool');

  if (tool in READ_TOOLS) {
    const checked = pathCheck(policy, call, READ_TOOLS[tool]!, tool !== 'Read');
    if (isDecision(checked)) return checked;
    const pattern = call.tool_input?.pattern;
    if (tool === 'Glob' && typeof pattern === 'string' && (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..'))) {
      return deny('outside-root', `glob pattern ${pattern} can reach outside the worktree`, pattern);
    }
    if (checked.relative !== '' && matchesAny(checked.relative, SECRET_FILES)) return deny('secret-file', `${checked.relative} may hold secrets and is never readable by an agent`, checked.relative);
    const grepGlob = call.tool_input?.glob;
    if (tool === 'Grep' && typeof grepGlob === 'string' && matchesAny(grepGlob.replace(/^\*\*\//, ''), SECRET_FILES)) {
      return deny('secret-file', `searching ${grepGlob} would read files that may hold secrets`, grepGlob);
    }
    return allow('read-inside-root', checked.relative);
  }

  if (tool in WRITE_TOOLS) {
    const checked = pathCheck(policy, call, WRITE_TOOLS[tool]!, false);
    if (isDecision(checked)) return checked;
    if (matchesAny(checked.relative, ALWAYS_DENIED_WRITES)) return deny('protected-path', `${checked.relative} is never writable by an agent`, checked.relative);
    if (matchesAny(checked.relative, policy.writeDeny)) return deny('scope-deny', `${checked.relative} is excluded by scope.deny`, checked.relative);
    if (!matchesAny(checked.relative, policy.writeAllow)) return deny('scope-allow', `${checked.relative} is outside scope.allow`, checked.relative);
    return allow('write-in-scope', checked.relative);
  }

  if (SHELL_TOOLS.has(tool)) {
    const raw = call.tool_input?.command;
    if (typeof raw !== 'string' || raw.trim() === '') return deny('missing-command', 'the call has no command');
    const command = normalizeCommand(raw);
    for (const forbidden of FORBIDDEN_COMMANDS) if (forbidden.re.test(command)) return deny(forbidden.rule, `"${command}" is never allowed to an agent`, command);
    if (COMPOUND.test(command)) return deny('compound-command', `"${command}" chains or redirects commands; run one allowed command at a time`, command);
    if (policy.commands.map(normalizeCommand).includes(command)) return allow('listed-command', command);
    const prefix = (policy.pathCommands ?? []).map(normalizeCommand).find((c) => command.startsWith(`${c} `));
    if (prefix) return pathArguments(policy, command, command.slice(prefix.length + 1).split(' '));
    return deny('command-not-listed', `"${command}" is not one of the allowed commands: ${policy.commands.join(', ') || 'none'}`, command);
  }

  return deny('tool-not-allowed', `the tool ${tool || '(unnamed)'} is not allowed in this run`);
}
