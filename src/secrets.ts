// Secrets the harness hands to specific child processes (WP-ADR-021). Values are read from the files
// the env file points to, kept in memory, given only to the process that needs them (npm, docker
// build) and never to an agent, a log, an event or a file the harness writes.
import fs from 'node:fs';
import path from 'node:path';
import { envFilePath, readEnvFile } from './config.ts';

/** Secret name -> env file key holding the path of the file with its value. */
const SECRET_SOURCES: Record<string, string> = {
  NPM_TOKEN: 'HARNESS_NPM_TOKEN_FILE',
  // The account that signs the tickets the harness creates in Redmine (WP-ADR-031).
  REDMINE_API_KEY: 'HARNESS_REDMINE_KEY_FILE',
};

export class SecretError extends Error {
  override name = 'SecretError';
}

export function resolveSecrets(names: string[], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const fromFile = readEnvFile(envFilePath(env)) ?? {};
  const values: Record<string, string> = {};
  for (const name of names) {
    const key = SECRET_SOURCES[name];
    if (!key) throw new SecretError(`Unknown secret ${name}.`);
    const file = env[key] ?? fromFile[key];
    if (!file) throw new SecretError(`${key} is not set in ${envFilePath(env)}.`);
    if (!fs.existsSync(file)) throw new SecretError(`The file named by ${key} does not exist.`);
    const value = fs.readFileSync(file, 'utf8').trim();
    if (!value) throw new SecretError(`The file named by ${key} is empty.`);
    values[name] = value;
  }
  return values;
}

/** Every secret this machine has configured, to redact a text that leaves the harness. One that cannot be read is left out. */
export function configuredSecrets(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of Object.keys(SECRET_SOURCES)) {
    try {
      Object.assign(values, resolveSecrets([name], env));
    } catch {
      // Not configured here: there is no value to hide.
    }
  }
  return values;
}

/** Replaces every secret value in a text before it is logged or stored. */
export function redact(text: string, secrets: Record<string, string>): string {
  let result = text;
  for (const [name, value] of Object.entries(secrets)) if (value) result = result.split(value).join(`<${name}>`);
  return result;
}

/**
 * Counts where a secret value appears under the given directories, without ever printing it. Used to
 * check that a run left no copy behind. Skips node_modules and .git, which the harness never writes to.
 */
export function findSecretCopies(value: string, dirs: string[]): Array<{ file: string; count: number }> {
  const hits: Array<{ file: string; count: number }> = [];
  const needle = Buffer.from(value);
  const visit = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') visit(full);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(full);
        let count = 0;
        for (let at = content.indexOf(needle); at !== -1; at = content.indexOf(needle, at + 1)) count++;
        if (count > 0) hits.push({ file: full, count });
      }
    }
  };
  for (const dir of dirs) visit(dir);
  return hits;
}
