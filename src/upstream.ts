// The base branch of a project whose repository belongs to a team (WP-ADR-032): a mirror of the
// team's branch. It only moves by fast-forward and never takes a local merge; approved changes leave
// as delivery branches that a person pushes. The source is only read: fetching from it never writes it.
import { branchExists, git, gitRemote, headSha } from './git.ts';
import { resolveSecrets } from './secrets.ts';

/** A token that only reads, for a source that asks who is reading (WP-ADR-052). The profile names it, never holds it. */
export interface ReadAccess {
  /** Name of the secret with the token: a deploy token, or an access token that may read the repository. */
  secret: string;
  /** The user name the token goes with: the one of a deploy token. Default oauth2, which an access token takes. */
  user?: string;
}

export interface Upstream {
  /** Repository the base branch is read from: the team's server, or a local copy of it. */
  source: string;
  /**
   * Ref read from the source. On the server it is the branch itself. In a developer's copy it is the
   * remote-tracking ref, that is the team's branch as the server had it at that copy's last fetch, not
   * the copy's own local branch.
   */
  ref: string;
  auth?: ReadAccess;
}

export interface MirrorSync {
  from: string | null;
  to: string;
  /** Committer date of the upstream head (ISO 8601). */
  upstreamDate: string;
  outcome: 'unchanged' | 'fast-forward' | 'reset';
  /** Tag that keeps the replaced local commits reachable after a reset. */
  keptAs: string | null;
}

/** Where the fetched upstream head is kept: outside refs/heads and refs/remotes, so no command mistakes it for a branch. */
export const mirrorRef = (branch: string): string => `refs/harness/upstream/${branch}`;

export const isRemoteUrl = (source: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(source) || /^[\w.-]+@[\w.-]+:/.test(source);

/** The ref a source is read at when the profile names none: the branch on a server, the remote-tracking ref in a local copy. */
export const defaultUpstreamRef = (source: string, branch: string): string => (isRemoteUrl(source) ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`);

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
// Settings that make git print what it sends: with them on, a header would reach a log.
const TRACING = /^GIT_TRACE|^GIT_CURL_VERBOSE$/i;

export class UpstreamError extends Error {
  override name = 'UpstreamError';
}

/**
 * The environment git reads a source with. It never borrows the credentials of the person at this
 * machine nor waits for them: no prompt, no credential helper. When the source asks who is reading,
 * the token of the profile goes as a header for that server only, through the environment: it is in
 * no argument, no URL and no file. `hide` replaces it in any text that leaves.
 */
export function readEnvironment(upstream: Pick<Upstream, 'source' | 'auth'>, env: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; hide: (text: string) => string } {
  const quiet: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !TRACING.test(key) && !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/i.test(key)));
  const settings: Array<[string, string]> = [['credential.helper', ''], ['core.askPass', '']];
  let hide = (text: string): string => text;
  if (upstream.auth) {
    let url: URL;
    try {
      url = new URL(upstream.source);
    } catch {
      throw new UpstreamError(`A read token only goes to a server: ${upstream.source} is not an https address.`);
    }
    // The token must not cross a network in the clear.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) throw new UpstreamError(`A read token only goes over https (plain http only for a loopback address): ${upstream.source}`);
    const token = resolveSecrets([upstream.auth.secret], env)[upstream.auth.secret]!;
    const basic = Buffer.from(`${upstream.auth.user ?? 'oauth2'}:${token}`).toString('base64');
    settings.push([`http.${url.protocol}//${url.host}/.extraHeader`, `Authorization: Basic ${basic}`]);
    hide = (text) => text.split(token).join(`<${upstream.auth!.secret}>`).split(basic).join(`<${upstream.auth!.secret}>`);
  }
  const config: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(settings.length) };
  settings.forEach(([key, value], index) => {
    config[`GIT_CONFIG_KEY_${index}`] = key;
    config[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return { env: { ...quiet, ...config, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, hide };
}

/** Runs a git command that reads the upstream source; a failure says what git said, without the token. */
export function gitFromSource(repo: string, upstream: Pick<Upstream, 'source' | 'auth'>, ...args: string[]): string {
  const { env, hide } = readEnvironment(upstream);
  try {
    return gitRemote(repo, env, ...args);
  } catch (error) {
    const said = hide(`${String((error as { stderr?: unknown }).stderr ?? '')}`.trim() || (error as Error).message);
    const hint = /Authentication failed|could not read Username|HTTP 40[13]|terminal prompts disabled/i.test(said)
      ? upstream.auth ? ` The read token named ${upstream.auth.secret} was not accepted.` : ' The source asks who is reading: name a read token in the profile, as repository.auth.'
      : '';
    throw new UpstreamError(`git could not read ${hide(upstream.source)}: ${said.split('\n').slice(-3).join(' ').slice(0, 500)}${hint}`);
  }
}

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  try {
    git(repo, 'merge-base', '--is-ancestor', ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

/**
 * Brings `branch` of `repo` to the upstream head and checks it out. A branch with commits that the
 * upstream does not have (local merges from before WP-ADR-032) is only replaced when `resetTag` is
 * given: the old head is tagged first, so nothing becomes unreachable.
 */
export function syncMirror(repo: string, upstream: Upstream, branch: string, options: { resetTag?: string } = {}): MirrorSync {
  gitFromSource(repo, upstream, 'fetch', '-q', '--no-tags', upstream.source, `+${upstream.ref}:${mirrorRef(branch)}`);
  const to = headSha(repo, mirrorRef(branch));
  const upstreamDate = git(repo, 'log', '-1', '--format=%cI', to);
  const from = branchExists(repo, branch) ? headSha(repo, `refs/heads/${branch}`) : null;
  if (from === to) {
    git(repo, 'checkout', '-q', branch);
    return { from, to, upstreamDate, outcome: 'unchanged', keptAs: null };
  }

  const fastForward = from === null || isAncestor(repo, from, to);
  if (!fastForward && !options.resetTag) {
    const ahead = Number(git(repo, 'rev-list', '--count', `${to}..${from}`));
    throw new Error(
      `${branch} has ${ahead} commit(s) that ${upstream.ref} of ${upstream.source} does not have, so it cannot mirror it by fast-forward. ` +
        'Replace it only on purpose (the old head is tagged first).',
    );
  }
  // Tracked changes in the clone would be carried over or lost by the move: never guess which.
  if (from !== null && git(repo, 'status', '--porcelain', '--untracked-files=no') !== '') {
    throw new Error(`${repo} has uncommitted changes to tracked files; ${branch} was not moved.`);
  }
  if (!fastForward) git(repo, 'tag', options.resetTag!, from!);
  git(repo, 'checkout', '-q', '-B', branch, to);
  return { from, to, upstreamDate, outcome: fastForward ? 'fast-forward' : 'reset', keptAs: fastForward ? null : options.resetTag! };
}

/**
 * Head of a ref in the upstream source, or null when it does not exist. Only reads, with the read
 * token of the profile when there is one: never the person's credentials, never a prompt.
 */
export function upstreamHead(repo: string, upstream: Pick<Upstream, 'source' | 'auth'>, ref: string): string | null {
  const output = gitFromSource(repo, upstream, 'ls-remote', upstream.source, ref);
  const line = output.split(/\r?\n/).find((entry) => entry.endsWith(`\t${ref}`));
  return line ? line.split('\t')[0]! : null;
}
