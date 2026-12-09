// Real check of the reviewer run (WP-ADR-018): it should be able to run the item's checks and
// nothing else. It builds the same request as handleReview, on a temporary worktree of an existing
// branch, and calls Claude Code directly: no work item, no event, no follow-up is created.
//
//   node spike/review-check.ts <project id> <branch>
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { createPool } from '../src/db/pool.ts';
import { addWorktree, diffText, git, headSha, removeWorktree } from '../src/git.ts';
import { buildReviewRequest } from '../src/handlers/review.ts';
import { requireProject } from '../src/projects.ts';
import { ClaudeHeadlessProvider } from '../src/provider/claude-headless.ts';
import type { WorkItem } from '../src/queue.ts';

const [projectId, branch] = process.argv.slice(2);
if (!projectId || !branch) throw new Error('usage: node spike/review-check.ts <project id> <branch>');

const config = loadConfig();
const pool = createPool(config.databaseUrl, 1);
const project = await requireProject(pool, projectId);
await pool.end();

const repo = project.profile.repo;
const commit = headSha(repo, `refs/heads/${branch}`);
const base = git(repo, 'merge-base', project.profile.defaultBranch, commit);
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const dir = path.join(config.dataDir, 'experiments', `review-check-${stamp}`);
const worktree = path.join(dir, 'worktree');
addWorktree(repo, worktree, { from: commit });
const root = fs.realpathSync.native(worktree);

const now = new Date();
const item: WorkItem = {
  id: `review-check-${stamp}`,
  type: 'review',
  pool: 'review',
  projectId,
  risk: 'R1',
  priority: 1,
  status: 'running',
  verdict: null,
  requires: [],
  attempts: 1,
  parentId: null,
  resourceId: null,
  branch: null,
  createdAt: now,
  updatedAt: now,
  envelope: {
    id: `review-check-${stamp}`,
    type: 'review',
    pool: 'review',
    project_id: projectId,
    risk: 'R1',
    idempotency_key: `review-check-${stamp}`,
    goal: git(repo, 'log', '-1', '--format=%s', commit).replace(/^WI-[\w-]+: /, ''),
    inputs: [{ kind: 'commit', sha: commit }],
    scope: { allow: project.profile.dev.scopeAllow, deny: project.profile.dev.scopeDeny },
    deliverable: { kind: 'verdict' },
    budget: { minutes_max: 10, on_exceed: 'abort' },
    checks: project.profile.dev.checks,
  },
};

const request = buildReviewRequest({ item, project, root, diff: diffText(repo, base, commit), runId: item.id, rawDir: path.join(dir, 'raw'), model: 'opus' });
const outcome = await new ClaudeHeadlessProvider().run(request);
removeWorktree(repo, worktree);

const guardLog = path.join(dir, 'raw', `${item.id}.guard.jsonl`);
const decisions = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { tool: string; decision: string; rule: string; target?: string }) : [];
console.log(JSON.stringify({
  status: outcome.status,
  costUsd: outcome.costUsd,
  turns: outcome.numTurns,
  validation: outcome.envelope?.validation ?? null,
  ranChecks: decisions.some((d) => d.rule === 'listed-command'),
  decisions: decisions.map((d) => `${d.decision} ${d.tool} ${d.rule}${d.target ? ` ${d.target.slice(0, 60)}` : ''}`),
  claudeDenials: outcome.permissionDenials,
}, null, 2));
