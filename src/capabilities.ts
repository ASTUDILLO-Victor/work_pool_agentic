// What a worker can actually do (WORK-POOL-AGENT.md section 5.1, WP-ADR-040). Items declare what they
// need (`requires`) and a worker only claims those it covers, so its capabilities must be true: a
// worker without the Docker service must not take a QA it cannot deploy. Each capability is detected
// on the machine; a person may narrow the list, never widen it.
import { spawnSync } from 'node:child_process';

export const KNOWN_CAPABILITIES = ['provider:anthropic', 'git', 'docker'] as const;
export type Capability = (typeof KNOWN_CAPABILITIES)[number];

export interface ProbeOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type Probe = (command: string, args: string[]) => ProbeOutcome;

/** Runs a command without a shell; "not installed" and "failed" both come back as not ok. */
export const systemProbe: Probe = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  return { ok: !result.error && result.status === 0, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() || String((result.error as NodeJS.ErrnoException | undefined)?.code ?? '') };
};

export interface Detected {
  capabilities: Capability[];
  /** The version behind each capability found, as the tool reports it. */
  versions: Record<string, string>;
  /** Why each capability is missing, in a few words. */
  missing: Partial<Record<Capability, string>>;
}

const firstLine = (text: string): string => text.split(/\r?\n/)[0]?.trim() ?? '';

/** The same facts `doctor` checks: git runs, the Docker service answers, Claude Code has a session. */
export function detectCapabilities(probe: Probe = systemProbe): Detected {
  const detected: Detected = { capabilities: [], versions: { node: process.version }, missing: {} };

  const git = probe('git', ['--version']);
  if (git.ok) {
    detected.capabilities.push('git');
    detected.versions.git = firstLine(git.stdout).replace(/^git version\s*/i, '');
  } else detected.missing.git = 'git does not run';

  const docker = probe('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (docker.ok && docker.stdout) {
    detected.capabilities.push('docker');
    detected.versions.docker = firstLine(docker.stdout);
  } else detected.missing.docker = 'the Docker service does not answer';

  const claude = probe('claude', ['auth', 'status', '--json']);
  let signedIn = false;
  try {
    signedIn = (JSON.parse(claude.stdout) as { loggedIn?: boolean }).loggedIn === true;
  } catch {
    // Not JSON: no claude, or one too old to say.
  }
  if (signedIn) {
    detected.capabilities.push('provider:anthropic');
    const version = probe('claude', ['--version']);
    if (version.ok) detected.versions.claude = firstLine(version.stdout);
  } else detected.missing['provider:anthropic'] = claude.stdout || claude.ok ? 'Claude Code has no session' : 'Claude Code does not run';

  return detected;
}

/**
 * The capabilities a worker claims with: the detected ones, narrowed to `declared` when given. A
 * declared capability that was not detected is left out, with a warning: claiming work it cannot do
 * would only turn into infrastructure failures.
 */
export function effectiveCapabilities(detected: Detected, declared?: string[]): { capabilities: Capability[]; warnings: string[] } {
  if (!declared) return { capabilities: detected.capabilities, warnings: [] };
  const warnings: string[] = [];
  const capabilities: Capability[] = [];
  for (const name of declared) {
    if (!(KNOWN_CAPABILITIES as readonly string[]).includes(name)) {
      warnings.push(`unknown capability ${name}: known ones are ${KNOWN_CAPABILITIES.join(', ')}`);
    } else if (!detected.capabilities.includes(name as Capability)) {
      warnings.push(`${name} was declared but not found (${detected.missing[name as Capability] ?? 'not detected'}): left out`);
    } else if (!capabilities.includes(name as Capability)) capabilities.push(name as Capability);
  }
  return { capabilities, warnings };
}
