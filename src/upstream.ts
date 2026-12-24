// The base branch of a project whose repository belongs to a team (WP-ADR-032): a mirror of the
// team's branch. It only moves by fast-forward and never takes a local merge; approved changes leave
// as delivery branches that a person pushes. The source is only read: fetching from it never writes it.
import { branchExists, git, headSha } from './git.ts';

export interface Upstream {
  /** Repository the base branch is read from: GitLab, or for now the developer's copy. */
  source: string;
  /**
   * Ref read from the source. In the developer's copy it is the remote-tracking ref, that is the
   * team's branch as GitLab had it at that copy's last fetch, not the copy's own local branch.
   */
  ref: string;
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
  git(repo, 'fetch', '-q', '--no-tags', upstream.source, `+${upstream.ref}:${mirrorRef(branch)}`);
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
