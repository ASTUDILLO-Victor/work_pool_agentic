// Secrets the harness hands to specific child processes (WP-ADR-021). Values are read from the files
// the env file points to, kept in memory, given only to the process that needs them (npm, docker
// build) and never to an agent, a log, an event or a file the harness writes.
import fs from 'node:fs';
import path from 'node:path';
import { envFilePath, readEnvFile } from './config.ts';

/** Secret name -> env file key holding the path of the file with its value. */
const NAMED_SOURCES: Record<string, string> = {
  NPM_TOKEN: 'HARNESS_NPM_TOKEN_FILE',
  // The account that signs the tickets the harness creates in Redmine (WP-ADR-031).
  REDMINE_API_KEY: 'HARNESS_REDMINE_KEY_FILE',
};
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;
const GENERAL_SOURCE = /^HARNESS_SECRET_([A-Z][A-Z0-9_]*)_FILE$/;

export class SecretError extends Error {
  override name = 'SecretError';
}

/**
 * The env file key that names the file of a secret. A project uses whatever secrets it needs
 * (WP-ADR-043): NAME is read from the file HARNESS_SECRET_<NAME>_FILE points to. The two secrets the
 * harness had before that rule keep their own keys.
 */
export function secretSourceKey(name: string): string {
  if (!SECRET_NAME.test(name)) throw new SecretError(`"${name}" is not a secret name: capital letters, digits and underscores, starting with a letter.`);
  return NAMED_SOURCES[name] ?? `HARNESS_SECRET_${name}_FILE`;
}

/** Without a template of its own, a project's private packages come from the public registry with a token. */
export const DEFAULT_NPMRC = '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n';
/** A computed secret: the npmrc template with every reference replaced by its value. Never written to disk. */
export const NPMRC = 'NPMRC';
const REFERENCE = /\$\{([A-Z][A-Z0-9_]*)\}/g;

/** The secrets an npmrc template references as ${NAME}, in the order they appear. */
export function npmrcSecretNames(template: string): string[] {
  return [...new Set([...template.matchAll(REFERENCE)].map((match) => match[1]!))];
}

/**
 * The npm configuration of projects with private packages (WP-ADR-043): the file HARNESS_NPMRC_FILE
 * names, or the default. A template names its registries and references every credential as ${NAME}.
 * It never holds one, so it can live in the data directory and be handed to npm as a user config,
 * with the values arriving through the environment.
 */
export function npmrcTemplate(env: NodeJS.ProcessEnv = process.env): string {
  const file = env.HARNESS_NPMRC_FILE ?? readEnvFile(envFilePath(env))?.HARNESS_NPMRC_FILE;
  if (!file) return DEFAULT_NPMRC;
  if (!fs.existsSync(file)) throw new SecretError('The file named by HARNESS_NPMRC_FILE does not exist.');
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  // The line itself is not shown: it is the one that holds the credential.
  const holdsCredential = text.split('\n').some((line) => /:_(authToken|auth|password)\s*=/.test(line) && !/=\s*"?\$\{[A-Z][A-Z0-9_]*\}"?\s*$/.test(line));
  if (holdsCredential) throw new SecretError('The npmrc template named by HARNESS_NPMRC_FILE holds a credential. Reference it as ${NAME} and keep its value in the file HARNESS_SECRET_<NAME>_FILE names.');
  return text.endsWith('\n') ? text : `${text}\n`;
}

export function resolveSecrets(names: string[], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const fromFile = readEnvFile(envFilePath(env)) ?? {};
  const values: Record<string, string> = {};
  for (const name of names) {
    if (name === NPMRC) {
      // Its parts come along: a log that shows one of them is redacted as well.
      const template = npmrcTemplate(env);
      const parts = resolveSecrets(npmrcSecretNames(template), env);
      Object.assign(values, parts, { [NPMRC]: template.replace(REFERENCE, (_, part: string) => parts[part]!) });
      continue;
    }
    const key = secretSourceKey(name);
    const file = env[key] ?? fromFile[key];
    if (!file) throw new SecretError(`${key} is not set in ${envFilePath(env)}.`);
    if (!fs.existsSync(file)) throw new SecretError(`The file named by ${key} does not exist.`);
    const value = fs.readFileSync(file, 'utf8').trim();
    if (!value) throw new SecretError(`The file named by ${key} is empty.`);
    values[name] = value;
  }
  return values;
}

/** The names of the secrets this machine has configured: the ones from before the rule, and every HARNESS_SECRET_<NAME>_FILE. */
export function configuredSecretNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const keys = [...Object.keys(env), ...Object.keys(readEnvFile(envFilePath(env)) ?? {})];
  const general = keys.map((key) => GENERAL_SOURCE.exec(key)?.[1]).filter((name): name is string => name !== undefined);
  return [...new Set([...Object.keys(NAMED_SOURCES), ...general])];
}

/**
 * An environment without the variables named like a secret of this machine. A secret reaches a child
 * process only when the harness hands it over by name (WP-ADR-021): a variable with that name set in
 * the shell the harness was started from, as another tool's installer may leave it, does not ride
 * along to an agent or to a project's own commands.
 */
export function withoutSecretVariables(env: NodeJS.ProcessEnv, names: string[] = configuredSecretNames()): NodeJS.ProcessEnv {
  const hidden = new Set([...names, NPMRC].map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([key]) => !hidden.has(key.toUpperCase())));
}

/** Every secret this machine has configured, to redact a text that leaves the harness. One that cannot be read is left out. */
export function configuredSecrets(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of configuredSecretNames(env)) {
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
