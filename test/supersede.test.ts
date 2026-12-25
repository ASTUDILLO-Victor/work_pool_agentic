// Superseded items (WP-ADR-038, WORK-POOL-AGENT.md section 8): a newer version of a change supersedes
// whatever of the older one has not started, its approval included; nothing in progress is touched.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { decideApproval, inbox, StaleApprovalError } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain, type Actor } from '../src/events.ts';
import { changeOf, deliveryItem, deployRequestItem, newChange, type DeploymentAsk } from '../src/handlers/followups.ts';
import { claimNext, getWorkItem, submit, type WorkItem, type WorkItemEnvelope, type WorkItemStatus } from '../src/queue.ts';
import { envelope, openTestPool, resetTables } from './helpers/db.ts';
import { makeProject } from './helpers/project.ts';

let pool: Pool;
const KEY = 'qa:demo:feature/x';
const person: Actor = { kind: 'human', id: 'owner' };

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
});

/** An item of version `origin` (entered at `minute`) of a change. */
function versioned(id: string, origin: string, minute: number, overrides: Partial<WorkItemEnvelope> = {}): WorkItemEnvelope {
  return envelope(id, { change: { key: KEY, origin, at: new Date(Date.UTC(2026, 11, 24, 12, minute)).toISOString() }, requires: [], ...overrides });
}
const status = async (id: string): Promise<WorkItemStatus> => (await getWorkItem(pool, id))!.status;
const setStatus = (id: string, value: WorkItemStatus) => pool.query('UPDATE work_items SET status = $2 WHERE id = $1', [id, value]);

describe('a newer version of a change', () => {
  test('supersedes what of the older one has not started, and leaves what is running alone', async () => {
    await submit(pool, versioned('V1-QA', 'V1', 0, { pool: 'qa' }), new Date());
    await submit(pool, versioned('V1-RUN', 'V1', 0, { pool: 'run' }), new Date());
    await submit(pool, versioned('V1-RETRY', 'V1', 0), new Date());
    await submit(pool, versioned('V1-OK', 'V1', 0, { type: 'approval', pool: 'human' }), new Date());
    await setStatus('V1-RETRY', 'retry_scheduled');
    const running = await claimNext(pool, { workerId: 'w', capabilities: [], pools: ['run'], ttlSeconds: 60, now: new Date() });
    assert.equal(running?.item.id, 'V1-RUN');

    await submit(pool, versioned('V2-QA', 'V2', 5, { pool: 'qa' }), new Date());
    assert.deepEqual(await Promise.all(['V1-QA', 'V1-RETRY', 'V1-OK'].map(status)), ['superseded', 'superseded', 'superseded']);
    assert.equal(await status('V1-RUN'), 'leased', 'in progress: it finishes');
    assert.equal(await status('V2-QA'), 'queued');
    assert.deepEqual(await inbox(pool), [], 'the approval of the older version left the inbox');

    const { rows } = await pool.query("SELECT work_item_id AS id, payload FROM events WHERE type = 'work_item.superseded' ORDER BY work_item_id");
    assert.deepEqual(rows.map((r) => [r.id, r.payload.by, r.payload.was]), [['V1-OK', 'V2', 'queued'], ['V1-QA', 'V2', 'queued'], ['V1-RETRY', 'V2', 'retry_scheduled']]);
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('what an older version leaves behind after the newer one arrived is superseded as it is born', async () => {
    await submit(pool, versioned('V1-QA', 'V1', 0), new Date());
    await submit(pool, versioned('V2-QA', 'V2', 5), new Date());
    // V1's QA was already running when V2 arrived; when it ends, it hands its approval on.
    await submit(pool, versioned('V1-OK', 'V1', 0, { type: 'approval', pool: 'human' }), new Date());
    assert.equal(await status('V1-OK'), 'superseded');
    // The newer version's own items never supersede each other.
    await submit(pool, versioned('V2-OK', 'V2', 5, { type: 'approval', pool: 'human' }), new Date());
    assert.equal(await status('V2-QA'), 'queued');
    assert.equal(await status('V2-OK'), 'queued');
  });

  test('a superseded approval cannot be decided, and says which version to decide on', async () => {
    await submit(pool, versioned('V1-OK', 'V1', 0, { type: 'approval', pool: 'human' }), new Date());
    await submit(pool, versioned('V2-QA', 'V2', 5), new Date());
    await assert.rejects(decideApproval(pool, 'V1-OK', 'approved', person, undefined, new Date()), (error: Error) => error instanceof StaleApprovalError && /superseded by a newer version of the same change \(V2\)/.test(error.message));
  });

  test('another change is not affected', async () => {
    await submit(pool, versioned('V1-QA', 'V1', 0), new Date());
    await submit(pool, envelope('OTHER', { change: newChange('qa:demo:feature/y', 'OTHER', new Date()), requires: [] }), new Date());
    assert.equal(await status('V1-QA'), 'queued');
  });

  test('a QA waiting for a deployment nobody claimed goes with its request; one whose deployment is under way stays', async () => {
    await submit(pool, versioned('V1-WAIT', 'V1', 0, { type: 'qa', pool: 'qa' }), new Date());
    await submit(pool, versioned('V1-DEPLOY', 'V1', 0, { type: 'deploy_request', pool: 'ops', parent_id: 'V1-WAIT' }), new Date());
    await submit(pool, versioned('V1-BUSY', 'V1', 0, { type: 'qa', pool: 'qa' }), new Date());
    await submit(pool, versioned('V1-CLAIMED', 'V1', 0, { type: 'deploy_request', pool: 'ops', parent_id: 'V1-BUSY' }), new Date());
    await setStatus('V1-WAIT', 'waiting_dependency');
    await setStatus('V1-BUSY', 'waiting_dependency');
    await setStatus('V1-CLAIMED', 'running');

    await submit(pool, versioned('V2-QA', 'V2', 5, { type: 'qa', pool: 'qa' }), new Date());
    assert.deepEqual(await Promise.all(['V1-WAIT', 'V1-DEPLOY', 'V1-BUSY', 'V1-CLAIMED'].map(status)), ['superseded', 'superseded', 'waiting_dependency', 'running']);
  });
});

describe('where a version of a change starts', () => {
  test('a delivery starts a version of the delivery of its approval; a restore belongs to no change', async () => {
    const project = await makeProject(pool, 'demo');
    try {
      const approval = { id: 'WI-OK', projectId: 'demo', risk: 'R1', envelope: versioned('WI-OK', 'V1', 0, { type: 'approval', pool: 'human' }) } as unknown as WorkItem;
      const changeIn = (built: WorkItemEnvelope) => changeOf({ envelope: built });
      const delivery = deliveryItem(approval, { approval_id: 'WI-OK', commit: 'c', chain_base: 'b', queued_on: 'h' }, new Date());
      assert.deepEqual([changeIn(delivery)?.key, changeIn(delivery)?.origin], ['delivery:WI-OK', delivery.id]);

      const qa = { id: 'QA-1', projectId: 'demo', risk: 'R1', envelope: versioned('QA-1', 'V1', 0, { type: 'qa' }) } as unknown as WorkItem;
      const ask = (purpose: DeploymentAsk['purpose']): DeploymentAsk => ({ purpose, qa_item: 'QA-1', resource_id: 'r', url: 'u', commit: 'c', branch: null, minimum: 'MACHINE_VERIFIED', package_dir: 'p', expires_at: new Date().toISOString() });
      assert.equal(changeIn(deployRequestItem(qa, 'D-1', ask('candidate'), 60, new Date()))?.origin, 'V1', 'a candidate deployment belongs to its version');
      assert.equal(changeIn(deployRequestItem(qa, 'D-2', ask('restore'), 60, new Date())), null, 'a restore is never superseded');
    } finally {
      project.cleanup();
    }
  });
});
