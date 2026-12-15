import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths } from '../scripts/paths.mjs';
import { ReviewHubStore, acquireAtomicLock, releaseAtomicLock } from '../scripts/engine.mjs';
import { dismissCleanupTask, listPendingCleanupTasks } from '../scripts/cleanup.mjs';

async function makeIsolatedEnv(prefix = 'rh-cleanup-dismiss-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const rp = createRuntimePaths({
    stateDir: path.join(root, 'state'),
    agyDataDir: path.join(root, 'agy'),
    codexHomeDir: path.join(root, 'codex'),
    defaultWorkspace: path.join(root, 'ws'),
    isolated: true,
  });
  await fs.mkdir(rp.cleanupTasksDir, { recursive: true });
  await fs.mkdir(rp.locksDir, { recursive: true });
  const store = new ReviewHubStore(rp);
  assert.equal(store.runtimePaths.isIsolated, true);
  return { root, rp, store };
}

test('dismissCleanupTask: removes pending task while preserving conversations, respects live lock, blocks decoy JSON, and clears corrupt syntax files', async () => {
  const { root, rp, store } = await makeIsolatedEnv();
  try {
    const taskId = 'cln-1797217111814-3139a2';
    const taskPath = path.join(rp.cleanupTasksDir, `${taskId}.json`);
    const taskBody = {
      recordType: 'cleanup_task',
      taskId,
      status: 'pending_retry',
      createdAt: '2026-12-14T02:58:31.950Z',
      updatedAt: '2026-12-14T03:20:35.818Z',
      items: [
        { provider: 'agy', sessionId: '11111111-1111-4111-8111-111111111111', action: 'delete' },
        { provider: 'codex', sessionId: '22222222-2222-4222-8222-222222222222', action: 'archive' },
      ],
    };
    await fs.writeFile(taskPath, JSON.stringify(taskBody, null, 2), 'utf8');

    // 1. Live per-task lock MUST block dismissal with busy=true and preserve task file
    const lockPath = path.join(rp.locksDir, `cleanup-task-${taskId}.lock`);
    const heldLock = await acquireAtomicLock(lockPath, { owner: 'retry_cleanup_task', taskId, state: 'in_progress' });
    assert.equal(heldLock.ok, true);
    const busyRes = await dismissCleanupTask({ taskId, store, runtimePaths: rp });
    assert.equal(busyRes.busy, true);
    assert.equal(busyRes.dismissed, false);
    assert.equal((await listPendingCleanupTasks(rp)).length, 1);
    await releaseAtomicLock(lockPath, heldLock.lockToken);

    // 2. Once unlocked, dismiss removes the task record cleanly and reports preservedCount
    const dismissed = await dismissCleanupTask({ taskId, store, runtimePaths: rp });
    assert.equal(dismissed.status, 'dismissed');
    assert.equal(dismissed.dismissed, true);
    assert.equal(dismissed.preservedCount, 2);
    assert.equal((await listPendingCleanupTasks(rp)).length, 0);
    await assert.rejects(() => fs.access(taskPath));

    // 3. Idempotent when task is already gone
    const again = await dismissCleanupTask({ taskId, store, runtimePaths: rp });
    assert.equal(again.dismissed, true);
    assert.equal(again.preservedCount, 0);

    // 4. Non-cleanup decoy JSON MUST be rejected and preserved
    const decoyId = 'cln-1797217111999-decoy1';
    const decoyPath = path.join(rp.cleanupTasksDir, `${decoyId}.json`);
    await fs.writeFile(decoyPath, JSON.stringify({ hello: 'world' }), 'utf8');
    await assert.rejects(() => dismissCleanupTask({ taskId: decoyId, store, runtimePaths: rp }), /格式非法/);
    await fs.access(decoyPath);

    // 5. Genuinely corrupt syntax JSON (`read_error`) can be dismissed cleanly to unblock UI
    const corruptId = 'cln-1797217111888-bad123';
    const corruptPath = path.join(rp.cleanupTasksDir, `${corruptId}.json`);
    await fs.writeFile(corruptPath, '{ broken json', 'utf8');
    const corruptRes = await dismissCleanupTask({ taskId: corruptId, store, runtimePaths: rp });
    assert.equal(corruptRes.dismissed, true);
    await assert.rejects(() => fs.access(corruptPath));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
