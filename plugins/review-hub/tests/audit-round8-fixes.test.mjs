import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createRuntimePaths,
  ensureDir,
  readJsonSafe,
  writeJsonAtomic,
  listAgyMainConversations,
  resolveProjectMatchedConversation,
} from '../scripts/paths.mjs';
import {
  DISPATCH_ACTIONS,
  ReviewHubStore,
  ReviewHubRunner,
  applyRunPatch,
  markRunAsInterrupted,
  recoverInterruptedRunsInStore,
  evaluateReceiptRepairEligibility,
} from '../scripts/engine.mjs';
import { sha256Hex } from '../scripts/engine/locks.mjs';
import {
  verifyCodexThreadOptionACleanup,
} from '../scripts/providers.mjs';
import { runCodexTurn } from '../scripts/providers/codex-runner.mjs';
import {
  resolveProjectMatchedConversationClient,
} from '../ui-src/ui-logic.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const fenceJson = (obj) => '```json\n' + JSON.stringify(obj) + '\n```';

async function makeIsolatedEnv(prefix = 'rh-r8-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const ws = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const agyDataDir = path.join(root, 'agy');
  const codexHomeDir = path.join(root, 'codex');
  await Promise.all([ensureDir(ws), ensureDir(stateDir), ensureDir(agyDataDir), ensureDir(codexHomeDir)]);
  const rp = createRuntimePaths({
    defaultWorkspace: ws,
    stateDir,
    agyDataDir,
    codexHomeDir,
    tmpBaseDir: path.join(root, 'tmp'),
    isolated: true,
  });
  return { root, ws, rp, store: new ReviewHubStore(rp) };
}

test('R1-1 & R2-5: Real MCP app_dispatch_action schema shares DISPATCH_ACTIONS and accepts retry_pending_public_copies end-to-end', async () => {
  assert.ok(DISPATCH_ACTIONS.includes('retry_pending_public_copies'));
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r8-mcp-');
  const mcpPath = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
  let child = null;
  try {
    const run = await store.createRun({
      title: 'R1-1 MCP 补写动作端到端测试',
      workspacePath: ws,
      participants: {
        owner: { id: 'owner', label: 'D', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 's1', name: '实施', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    // Mark sidecar online with current live process pid so app_dispatch_action enqueues command without rejecting offline
    await writeJsonAtomic(rp.heartbeatPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedAtMs: Date.now(),
      hasLsEnv: true,
    });
    const cmdId = `r8-mcp-retry-${Date.now()}`;
    // Pre-write terminal ack for cmdId so waitForCommandResult returns immediately after MCP schema validation & enqueue
    await ensureDir(rp.commandResultsDir);
    await writeJsonAtomic(path.join(rp.commandResultsDir, `${cmdId}.json`), {
      cmdId,
      ok: true,
      accepted: true,
      action: 'retry_pending_public_copies',
      written: 1,
      settledLedgers: 1,
      remaining: 0,
      remainingLedgers: 0,
    });

    child = spawn(process.execPath, [mcpPath], {
      cwd: PLUGIN_ROOT,
      env: {
        ...process.env,
        REVIEW_HUB_STATE_DIR: rp.stateDir,
        REVIEW_HUB_DEFAULT_WORKSPACE: ws,
        CODEX_HOME: rp.codexHomeDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buf = '';
    const responses = new Map();
    const waiters = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            responses.set(msg.id, msg);
            const w = waiters.get(msg.id);
            if (w) {
              waiters.delete(msg.id);
              w(msg);
            }
          }
        } catch {
          // ignore non-JSON
        }
      }
    });

    const callRpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP RPC timeout: ${method}`)), 8000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    const initRes = await callRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'r8-test', version: '1.0.0' },
    });
    assert.ok(initRes?.result?.serverInfo);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsRes = await callRpc(2, 'tools/list', {});
    const dispatchTool = (toolsRes?.result?.tools || []).find((t) => t.name === 'app_dispatch_action');
    assert.ok(dispatchTool, 'app_dispatch_action must be registered');
    const enumVals = dispatchTool.inputSchema?.properties?.action?.enum || [];
    assert.deepEqual(
      [...enumVals].sort(),
      [...DISPATCH_ACTIONS].sort(),
      'MCP app_dispatch_action action enum MUST match shared DISPATCH_ACTIONS 1:1',
    );

    const callRes = await callRpc(3, 'tools/call', {
      name: 'app_dispatch_action',
      arguments: {
        runId: run.id,
        action: 'retry_pending_public_copies',
        cmdId,
        expectedVersion: run.version,
        payload: {},
      },
    });
    assert.ok(!callRes?.error, `app_dispatch_action must not fail MCP validation: ${JSON.stringify(callRes?.error)}`);
    assert.notEqual(callRes?.result?.isError, true, `app_dispatch_action tool call failed: ${JSON.stringify(callRes?.result)}`);
    assert.equal(callRes?.result?.structuredContent?.commandStatus, 'accepted');
    assert.equal(callRes?.result?.structuredContent?.acceptedCmdId, cmdId);
  } finally {
    if (child && !child.killed) {
      child.kill();
    }
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R2-1, R2-6 & R2-7: Unified atomic outbox protects execute/handoff/parallel_review from EBUSY and immediate crash; strict adopted-attempt & deleted-slot recovery', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r8-outbox-');
  try {
    // --- R2-1 (a): Final execute step whose post-commit ledger write hits EBUSY stays completed + queues pendingLedgerSettlements ---
    const runExec = await store.createRun({
      title: 'R2-1 末步实施补账保护',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        owner: { id: 'owner', label: '实施方', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'exec_last', name: '末步实施', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    const origWriteLedger = store.writeAttemptLedger.bind(store);
    let failFirstCommitLedger = true;
    store.writeAttemptLedger = async (rId, execId, sId, rc, pid, patch) => {
      if (patch?.settlementState === 'committed_to_history' && failFirstCommitLedger) {
        failFirstCommitLedger = false;
        const e = new Error('EBUSY simulated ledger lock');
        e.code = 'EBUSY';
        throw e;
      }
      return origWriteLedger(rId, execId, sId, rc, pid, patch);
    };
    const runnerExec = new ReviewHubRunner({
      store,
      runTurn: async ({ onAttemptState }) => {
        await onAttemptState?.({ deliveryState: 'terminal', processStopped: true, workCompletedEvidence: true, sessionId: 'conv-e1' });
        return {
          sessionId: 'conv-e1',
          workCompletedEvidence: true,
          replyText: fenceJson({
            summary: '实施已完成并验证',
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '单一入口' },
            needs_user_decision: false,
            decision_questions: [],
          }),
        };
      },
    });
    const afterExec = await runnerExec.executeWorkflow(runExec.id);
    assert.equal(afterExec.status, 'completed', 'Final execute MUST remain completed even if post-commit ledger hits EBUSY');
    assert.equal(afterExec.history.length, 1);
    assert.equal((afterExec.pendingLedgerSettlements || []).length, 1);
    const drainExec = await runnerExec.retryPendingPublicCopies(runExec.id);
    assert.equal(drainExec.ok, true);
    assert.equal(drainExec.settledLedgers, 1);
    assert.equal(drainExec.remainingLedgers, 0);
    const execAtts = await store.listRunAttempts(runExec.id);
    assert.equal(execAtts[0]?.settlementState, 'committed_to_history');

    // --- R2-1 (b): Final handoff step whose post-commit ledger write hits EBUSY stays completed + drains cleanly ---
    const runHandoff = await store.createRun({
      title: 'R2-1 末步收口补账保护',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        owner: { id: 'owner', label: '总控方', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'handoff_last', name: '收口回传', kind: 'handoff', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    failFirstCommitLedger = true;
    const runnerHandoff = new ReviewHubRunner({
      store,
      runTurn: async ({ onAttemptState }) => {
        await onAttemptState?.({ deliveryState: 'terminal', processStopped: true, workCompletedEvidence: true, sessionId: 'conv-h1' });
        return { sessionId: 'conv-h1', workCompletedEvidence: true, replyText: '收口摘要已同步。' };
      },
    });
    const afterHandoff = await runnerHandoff.executeWorkflow(runHandoff.id);
    assert.equal(afterHandoff.status, 'completed', 'Final handoff MUST remain completed even if post-commit ledger hits EBUSY');
    assert.equal(afterHandoff.history.length, 1);
    assert.equal((afterHandoff.pendingLedgerSettlements || []).length, 1);
    const drainHandoff = await runnerHandoff.retryPendingPublicCopies(runHandoff.id);
    assert.equal(drainHandoff.ok, true);
    assert.equal(drainHandoff.settledLedgers, 1);
    assert.equal(drainHandoff.remainingLedgers, 0);
    store.writeAttemptLedger = origWriteLedger;

    // --- R2-6: Dual review atomic commit registers outbox BEFORE draining; simulated crash before drain still allows full recovery ---
    const rev1Reply = fenceJson({ verdict: 'pass', issues: [], patch_risk: 'none', summary: '评审1通过原文', needs_user_decision: false });
    const rev2Reply = fenceJson({ verdict: 'pass', issues: [], patch_risk: 'none', summary: '评审2通过原文', needs_user_decision: false });
    const runCrash = await store.createRun({
      title: 'R2-6 双审结案瞬间重启补写',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        r1: { id: 'r1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
        r2: { id: 'r2', label: '评审2', provider: 'agy', mode: 'new', model: 'm2', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'rev_only', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    const repliesBySession = new Map([
      ['conv-r1-c', rev1Reply],
      ['conv-r2-c', rev2Reply],
    ]);
    const runnerCrash = new ReviewHubRunner({
      store,
      runTurn: async ({ endpoint, onAttemptState }) => {
        const sid = endpoint.id === 'r1' ? 'conv-r1-c' : 'conv-r2-c';
        await onAttemptState?.({ deliveryState: 'terminal', processStopped: true, workCompletedEvidence: true, sessionId: sid });
        return { sessionId: sid, replyStepIndex: 1, workCompletedEvidence: true, replyText: repliesBySession.get(sid) };
      },
      recoverSlotReply: async ({ attempt }) => repliesBySession.get(attempt.sessionId) || '',
    });
    // Simulate process crash right before `_drainPostCommitOutbox` executes!
    let snapshotBeforeDrain = null;
    const origDrain = runnerCrash._drainPostCommitOutbox.bind(runnerCrash);
    runnerCrash._drainPostCommitOutbox = async (rid) => {
      snapshotBeforeDrain = await store.getRun(rid);
      return { ok: false, written: 0, settledLedgers: 0, run: snapshotBeforeDrain };
    };
    await runnerCrash.executeWorkflow(runCrash.id);
    assert.ok(snapshotBeforeDrain, 'Must capture committed snapshot before drain');
    assert.equal(snapshotBeforeDrain.status, 'completed');
    assert.equal(snapshotBeforeDrain.history.length, 1);
    assert.equal((snapshotBeforeDrain.pendingPublicCopies || []).length, 2, 'Outbox MUST already contain both public copies right after atomic commit');
    assert.equal((snapshotBeforeDrain.pendingLedgerSettlements || []).length, 2, 'Outbox MUST already contain both ledgers right after atomic commit');
    // Verify files do not exist yet, then recover via retryPendingPublicCopies (simulating restart!)
    for (const pc of snapshotBeforeDrain.pendingPublicCopies) {
      await assert.rejects(() => fs.access(pc.targetPath));
    }
    runnerCrash._drainPostCommitOutbox = origDrain;
    const retryCrash = await runnerCrash.retryPendingPublicCopies(runCrash.id);
    assert.equal(retryCrash.ok, true);
    assert.equal(retryCrash.written, 2);
    assert.equal(retryCrash.settledLedgers, 2);
    assert.equal(retryCrash.remaining, 0);
    assert.equal(retryCrash.remainingLedgers, 0);
    for (const pc of snapshotBeforeDrain.pendingPublicCopies) {
      const content = await fs.readFile(pc.targetPath, 'utf8');
      assert.equal(content, pc.pid === 'r1' ? rev1Reply : rev2Reply);
    }

    // --- R2-7 (a): Non-canonical legacy attemptId with valid executionId MUST pick adopted attempt (NEVER earlier invalid attempt) ---
    const invalidDraft = 'INVALID NOT JSON DRAFT';
    const validAdopted = fenceJson({ verdict: 'pass', issues: [], patch_risk: 'none', summary: '采纳的合法答卷', needs_user_decision: false });
    const runR27 = await store.createRun({
      title: 'R2-7 精确采纳尝试与删槽补写',
      workspacePath: ws,
      participants: {
        r1: { id: 'r1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'rev1', name: '评审', kind: 'parallel_review', participants: ['r1'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    await store.writeAttemptLedger(runR27.id, 'ex-invalid-old', 'rev1', 1, 'r1', {
      attemptId: `${runR27.id}:ex-invalid-old:rev1:1:r1`,
      provider: 'agy',
      sessionId: 'sess-invalid',
      replyStepIndex: 1,
      reviewInputManifestId: 'mf-r27',
      settlementState: 'unsettled',
      receiptSha256: sha256Hex(invalidDraft),
    });
    await store.writeAttemptLedger(runR27.id, 'ex-valid-new', 'rev1', 1, 'r1', {
      attemptId: `${runR27.id}:ex-valid-new:rev1:1:r1`,
      provider: 'agy',
      sessionId: 'sess-valid',
      replyStepIndex: 2,
      reviewInputManifestId: 'mf-r27',
      settlementState: 'committed_to_history',
      receiptSha256: sha256Hex(validAdopted),
    });
    const outPath1 = path.join(root, 'r27-out', 'r1-reply.md');
    await store.mutateRun(runR27.id, (cur) => {
      cur.status = 'completed';
      cur.pendingPublicCopies = [
        {
          manifestId: 'mf-r27',
          stepId: 'rev1',
          stepRunCount: 1,
          executionId: 'ex-valid-new',
          pid: 'r1',
          attemptId: 'legacy-noncanonical-id-format',
          targetPath: outPath1,
        },
      ];
      // Also delete reviewer slot `r1` from `cur.participants` to verify R2-7 (b) deleted-slot resilience!
      delete cur.participants.r1;
    });
    const runnerR27 = new ReviewHubRunner({
      store,
      recoverSlotReply: async ({ ep, attempt }) => {
        assert.equal(ep.provider, 'agy', 'Must derive immutable provider from attempt even when slot was deleted');
        return attempt.sessionId === 'sess-valid' ? validAdopted : invalidDraft;
      },
    });
    const resR27 = await runnerR27.retryPendingPublicCopies(runR27.id);
    assert.equal(resR27.ok, true);
    assert.equal(resR27.written, 1);
    assert.equal(resR27.remaining, 0);
    assert.equal(await fs.readFile(outPath1, 'utf8'), validAdopted, 'MUST write adopted valid reply, NEVER invalid old draft');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R2-3: Backfilling Round-1 pending ledger on resume preserves immutable committedAt and NEVER discards Round-2 partial review or unsettled execute attempt', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r8-r23-');
  try {
    const t1 = '2026-12-03T10:00:00.000Z';
    const t2 = '2026-12-03T10:05:00.000Z';
    const r1Round2Reply = fenceJson({
      verdict: 'pass',
      issues: [],
      patch_risk: 'none',
      summary: '第二轮评审1已交卷',
      needs_user_decision: false,
    });
    const r2Round2Reply = fenceJson({
      verdict: 'pass',
      issues: [],
      patch_risk: 'none',
      summary: '第二轮评审2补跑通过',
      needs_user_decision: false,
    });

    const run = await store.createRun({
      title: 'R2-3 补账不丢第二轮断点',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        r1: { id: 'r1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
        r2: { id: 'r2', label: '评审2', provider: 'agy', mode: 'new', model: 'm2', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'], writePolicy: 'read-only', onPass: 'complete', runCount: 2 },
      ],
    });

    // Round 1 committed at T1 (`mf-r1`), but its ledger settlement was deferred into `pendingLedgerSettlements`
    await store.writeAttemptLedger(run.id, 'ex-round1', 'rev', 1, 'r1', {
      attemptId: `${run.id}:ex-round1:rev:1:r1`,
      provider: 'agy',
      reviewInputManifestId: 'mf-r1',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'turn_completed_pending_publish',
      createdAt: t1,
    });

    // Freeze manifest for Round 2 (`mf-r2`) in host checkpoint dir & record Round-2 submitted attempt for r1 created at T2 > T1!
    const hostManifestDir = path.join(rp.attemptsDir, run.id, 'ex-round2', 'rev-2', 'frozen-manifest');
    await ensureDir(hostManifestDir);
    await writeJsonAtomic(path.join(hostManifestDir, 'manifest.json'), {
      manifestId: 'mf-r2',
      executionId: 'ex-round2',
      stepId: 'rev',
      stepRunCount: 2,
      createdAt: t2,
      docs: [],
      sourceSummarySha256: sha256Hex(''),
    });
    await store.writeAttemptLedger(run.id, 'ex-round2', 'rev', 2, 'r1', {
      attemptId: `${run.id}:ex-round2:rev:2:r1`,
      provider: 'agy',
      sessionId: 'sess-r1-round2',
      replyStepIndex: 3,
      reviewInputManifestId: 'mf-r2',
      reviewInputManifestExecId: 'ex-round2',
      reviewInputManifestStepRunCount: 2,
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'turn_completed_pending_publish',
      receiptSha256: sha256Hex(r1Round2Reply),
      createdAt: t2,
    });

    await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_interrupted';
      cur.history = [
        {
          seq: 1,
          stepId: 'rev',
          stepName: '双审',
          kind: 'parallel_review',
          iteration: 1,
          completedAt: t1,
          reviewInputManifestId: 'mf-r1',
          reviewers: [],
          summary: '第一轮完成',
        },
      ];
      cur.pendingLedgerSettlements = [
        {
          manifestId: 'mf-r1',
          executionId: 'ex-round1',
          stepId: 'rev',
          stepRunCount: 1,
          pid: 'r1',
          committedAt: t1,
          recordedAt: t1,
        },
      ];
    });

    const ranPids = [];
    const runner = new ReviewHubRunner({
      store,
      runTurn: async ({ endpoint, onAttemptState }) => {
        ranPids.push(endpoint.id);
        await onAttemptState?.({ deliveryState: 'terminal', processStopped: true, workCompletedEvidence: true, sessionId: 'sess-r2-round2' });
        return { sessionId: 'sess-r2-round2', replyStepIndex: 4, workCompletedEvidence: true, replyText: r2Round2Reply };
      },
      recoverSlotReply: async ({ attempt }) => (attempt.sessionId === 'sess-r1-round2' ? r1Round2Reply : ''),
    });

    const finished = await runner.executeWorkflow(run.id);
    assert.equal(finished.status, 'completed');
    assert.deepEqual(ranPids, ['r2'], 'MUST reuse Round-2 r1 reply & manifest mf-r2 (only run r2!) even after backfilling Round-1 ledger at T3 > T2');
    assert.equal(finished.history[1]?.reviewInputManifestId, 'mf-r2', 'Committed Round-2 history MUST keep original manifest mf-r2');

    // Verify Round-1 ledger retained immutable committedAt === T1 even though updatedAt === T3
    const atts = await store.listRunAttempts(run.id);
    const round1Att = atts.find((a) => a.executionId === 'ex-round1');
    assert.equal(round1Att?.settlementState, 'committed_to_history');
    assert.equal(round1Att?.committedAt, t1, 'Backfilled Round-1 ledger MUST preserve immutable committedAt=T1');

    // Counterexample on `_assertCanDispatchStep`: backfilling Round-1 execute ledger at T3 > T2 MUST NOT hide unsettled Round-2 writable execute attempt at T2!
    const runExecGate = await store.createRun({
      title: 'R2-3 补账不掩盖可写未结算尝试',
      workspacePath: ws,
      participants: {
        owner: { id: 'owner', label: 'D', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete', runCount: 2 },
      ],
    });
    await store.writeAttemptLedger(runExecGate.id, 'ex-e1', 'exec1', 1, 'owner', {
      attemptId: `${runExecGate.id}:ex-e1:exec1:1:owner`,
      stepKind: 'execute',
      provider: 'agy',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      createdAt: t1,
    });
    await store.writeAttemptLedger(runExecGate.id, 'ex-e2', 'exec1', 2, 'owner', {
      attemptId: `${runExecGate.id}:ex-e2:exec1:2:owner`,
      stepKind: 'execute',
      provider: 'agy',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      workCompletedEvidence: false,
      createdAt: t2,
    });
    await store.mutateRun(runExecGate.id, (cur) => {
      cur.status = 'paused_interrupted';
      cur.history = [
        {
          seq: 1,
          stepId: 'exec1',
          kind: 'execute',
          participantId: 'owner',
          iteration: 1,
          completedAt: t1,
          sourceAttemptId: `${runExecGate.id}:ex-e1:exec1:1:owner`,
        },
      ];
      cur.pendingLedgerSettlements = [
        {
          manifestId: '',
          executionId: 'ex-e1',
          stepId: 'exec1',
          stepRunCount: 1,
          pid: 'owner',
          committedAt: t1,
          recordedAt: t1,
        },
      ];
    });
    const gateRunner = new ReviewHubRunner({ store });
    // First backfill Round-1 ledger at T3 > T2, then verify `_assertCanDispatchStep` STILL blocks on Round-2 unsettled attempt!
    await gateRunner.retryPendingPublicCopies(runExecGate.id);
    const afterBackfillRun = await store.getRun(runExecGate.id);
    await assert.rejects(
      () => gateRunner._assertCanDispatchStep(afterBackfillRun, afterBackfillRun.steps[0], { userConfirmedRecoveryOverride: false }),
      (err) => err?.blockedAttempt?.attemptId === `${runExecGate.id}:ex-e2:exec1:2:owner`,
      'Backfilling Round-1 ledger at T3 MUST NOT supersede unsettled Round-2 writable attempt created at T2',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R1-2 & R2-8: markRunAsInterrupted & recoverInterruptedRunsInStore propagate full attempt provenance; reassigning participant revokes complete_receipt_only', async () => {
  const { root, ws, store } = await makeIsolatedEnv('rh-r8-r28-');
  try {
    const run = await store.createRun({
      title: 'R1-2 & R2-8 重启后改派撤销补录按钮',
      workspacePath: ws,
      participants: {
        owner: { id: 'owner', label: '主责 D', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
        impl: { id: 'impl', label: '实施 A', provider: 'agy', mode: 'new', model: 'm2', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 's_exec', name: '代码修改', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    const attId = `${run.id}:ex-1:s_exec:1:owner`;
    await store.writeAttemptLedger(run.id, 'ex-1', 's_exec', 1, 'owner', {
      attemptId: attId,
      stepKind: 'execute',
      provider: 'agy',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      workCompletedEvidence: true,
    });
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'running';
      cur.activeExecutionId = 'ex-1';
      cur.steps[0].status = 'running';
      cur.steps[0].runCount = 1;
    });

    const recovered = await recoverInterruptedRunsInStore(store);
    assert.deepEqual(recovered, [run.id]);
    const afterRecover = await store.getRun(run.id);
    assert.equal(afterRecover.pauseKind, 'interrupted_writable');
    assert.equal(afterRecover.pauseActionSpec?.sourceAttemptStepKind, 'execute');
    assert.equal(afterRecover.pauseActionSpec?.sourceAttemptParticipantId, 'owner');
    assert.equal(afterRecover.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');

    // Reassign step from `owner` to `impl` -> primaryAction MUST immediately revoke `complete_receipt_only`!
    const afterReassign = await store.mutateRun(
      run.id,
      (cur) => applyRunPatch(cur, { steps: [{ ...cur.steps[0], participants: ['impl'] }] }),
      { validate: true },
    );
    assert.equal(
      afterReassign.pauseActionSpec?.primaryAction?.action,
      'start_or_resume',
      'Reassigning participant after restart recovery MUST drop invalid complete_receipt_only button',
    );
    assert.equal(afterReassign.pauseActionSpec?.primaryAction?.payloadFlags?.userConfirmedRecoveryOverride, true);

    // Direct fail-closed check: missing metadata MUST NOT be treated as eligible
    const missingMeta = evaluateReceiptRepairEligibility({
      step: afterReassign.steps[0],
      sourceAttemptId: attId,
      hasWorkCompletedEvidence: true,
    });
    assert.equal(missingMeta.ok, false, 'Missing stepKind/participantId must fail closed');

    // Direct markRunAsInterrupted with full sourceAttempt propagates metadata accurately
    const manualRun = await store.getRun(run.id);
    manualRun.steps[0].participants = ['owner'];
    markRunAsInterrupted(manualRun, {
      source: 'manual_stop',
      sourceAttempt: { attemptId: attId, stepKind: 'execute', participantId: 'owner', workCompletedEvidence: true },
    });
    assert.equal(manualRun.pauseActionSpec?.sourceAttemptParticipantId, 'owner');
    assert.equal(manualRun.pauseActionSpec?.sourceAttemptStepKind, 'execute');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R2-2 & R2-9: Desktop threads are rejected before dispatch; legacy Page-2 disconnect preserves Page-1 fork', async () => {
  const { root, ws, rp } = await makeIsolatedEnv('rh-r8-codex-');
  try {
    const promptPath = path.join(root, 'prompt.md');
    const patches = [];
    for (const binding of [
      { creationOrigin: 'user_existing', codexChannel: 'exec' },
      { creationOrigin: 'hub_spawned', codexChannel: 'app-server' },
    ]) {
      await assert.rejects(() => runCodexTurn({
        endpoint: { provider: 'codex', sessionId: 'protected-desktop-thread' },
        ...binding, writePolicy: 'workspace-write', workspacePath: ws,
        promptText: 'must not run', promptFilePath: promptPath, runtimePaths: rp,
        onAttemptState: async (patch) => patches.push(patch),
      }), (err) => err?.pauseKind === 'borrowed_codex_thread_guard');
    }
    assert.deepEqual(patches, [], 'Legacy or borrowed threads never reach the dispatch ledger');
    await assert.rejects(() => fs.access(promptPath), { code: 'ENOENT' });

    // --- R2-9: Page-1 returns confirmed vscode fork, Page-2 disconnects -> MUST return taken_over (userTakenOver: true)! ---
    const page2DisconnectClient = {
      rpc: async (method, params) => {
        if (method === 'thread/turns/list') return { data: [], nextCursor: null };
        if (method === 'thread/read') return { thread: { id: 'thr-orig', createdAt: 1700000000 } };
        if (method === 'thread/list') {
          if (!params.ancestorThreadId && !params.attachedToThreadId && params.archived === false) {
            if (!params.cursor) {
              return {
                data: [{ id: 'thr-vscode-fork', forkedFromId: 'thr-orig', source: 'vscode', createdAt: 1700000100 }],
                nextCursor: 'page-2-cursor',
              };
            }
            throw new Error('ECONNRESET on page 2');
          }
          return { data: [], nextCursor: null };
        }
        return { data: [], nextCursor: null };
      },
    };
    const lineageRes = await verifyCodexThreadOptionACleanup(page2DisconnectClient, {
      threadId: 'thr-orig',
      ownedClientIds: [],
      checkForks: true,
    });
    assert.equal(lineageRes.status, 'taken_over', 'Page-2 disconnect MUST NOT erase Page-1 confirmed vscode fork');
    assert.equal(lineageRes.userTakenOver, true);
    assert.equal(lineageRes.forkThreadId, 'thr-vscode-fork');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R2-4 & pauseOnContextHigh toggle: Host identity preserved when ls-cache lags; disabling pauseOnContextHigh allows auto-compact without pausing', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r8-host-ctx-');
  try {
    // --- R2-4: ls-cache only has conv-old in ProjB, while runtime-state has new host conv-new in ProjB ---
    const projB = path.join(root, 'proj-B');
    await ensureDir(projB);
    await ensureDir(rp.contextMeterStateDir);
    await writeJsonAtomic(rp.lsCachePath, {
      fetchedAt: Date.now(),
      conversations: {
        'conv-old-b': {
          id: 'conv-old-b',
          title: '旧对话 B',
          updateTime: new Date(Date.now() - 60_000).toISOString(),
          workspacePaths: [projB],
          cwd: projB,
          archived: false,
        },
      },
    });
    await writeJsonAtomic(path.join(rp.contextMeterStateDir, 'runtime-state.json'), {
      conversations: {
        'conv-new-host': {
          title: '新开的宿主对话',
          workspacePaths: [projB],
          cwd: projB,
          updatedAt: new Date().toISOString(),
        },
      },
    });

    const convs = await listAgyMainConversations(20, rp, { ensureConvId: 'conv-new-host' });
    assert.ok(convs.some((c) => c.id === 'conv-new-host'), 'listAgyMainConversations MUST include runtime-known ensureConvId');

    const serverMatched = resolveProjectMatchedConversation({
      workspacePath: projB,
      conversations: [{ id: 'conv-old-b', cwd: projB, workspacePaths: [projB] }],
      currentHostConvId: 'conv-new-host',
      currentHostWorkspace: projB,
    });
    assert.equal(serverMatched, 'conv-new-host', 'Server matcher MUST keep verified host even if candidate list lags');

    const clientMatched = resolveProjectMatchedConversationClient({
      agyConversations: [{ id: 'conv-old-b', cwd: projB, workspacePaths: [projB] }],
      workspacePath: projB,
      currentHostConvId: 'conv-new-host',
      currentHostWorkspace: projB,
      preferHostOnly: true,
    });
    assert.equal(clientMatched?.id, 'conv-new-host', 'Client matcher MUST bind verified host, NEVER conv-old-b');

    const clientUnverifiedHost = resolveProjectMatchedConversationClient({
      agyConversations: [{ id: 'conv-old-b', cwd: projB, workspacePaths: [projB] }],
      workspacePath: projB,
      currentHostConvId: 'conv-new-unverified',
      currentHostWorkspace: '',
      preferHostOnly: true,
    });
    assert.equal(clientUnverifiedHost, null, 'When "为本对话新建任务" cannot verify host workspace, MUST remain unbound instead of hijacking conv-old-b');

    // --- User's urgent pauseOnContextHigh switch ---
    const runCtx = await store.createRun({
      title: '上下文超阈自动压缩开关测试',
      workspacePath: ws,
      autoFlow: true,
      contextWarnPct: 70,
      participants: {
        designer: {
          id: 'designer',
          label: '设计对话 D',
          provider: 'agy',
          mode: 'existing',
          sessionId: 'conv-d-high',
          model: 'm1',
          defaultWritePolicy: 'workspace-write',
        },
      },
      steps: [
        { id: 's1', name: '实施', kind: 'execute', participants: ['designer'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    assert.equal(runCtx.pauseOnContextHigh, true, 'Default pauseOnContextHigh must be true');

    let turnCalls = 0;
    const runnerCtx = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, pct: 86, used: 172000, limit: 200000, health: 'warning' }),
      runTurn: async ({ onAttemptState }) => {
        turnCalls += 1;
        await onAttemptState?.({ deliveryState: 'terminal', processStopped: true, workCompletedEvidence: true, sessionId: 'conv-d-high' });
        return {
          sessionId: 'conv-d-high',
          workCompletedEvidence: true,
          replyText: fenceJson({
            summary: '未暂停直接执行完成',
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            decision_questions: [],
          }),
        };
      },
    });

    // With pauseOnContextHigh=true (default): MUST pause in paused_context_high without dispatching turn
    const pausedRes = await runnerCtx.executeWorkflow(runCtx.id);
    assert.equal(pausedRes.status, 'paused_context_high');
    assert.equal(turnCalls, 0);

    // Toggle pauseOnContextHigh=false (must even be permitted while running!) -> MUST NOT pause, executes directly to completed!
    const patched = await store.mutateRun(runCtx.id, (cur) =>
      applyRunPatch(cur, { pauseOnContextHigh: false }, { isRunning: true }),
    );
    assert.equal(patched.pauseOnContextHigh, false);

    const completedRes = await runnerCtx.executeWorkflow(runCtx.id);
    assert.equal(completedRes.status, 'completed', 'With pauseOnContextHigh=false, high context MUST NOT pause');
    assert.equal(turnCalls, 1);

    // --- R2-10: orchestrator cleanup_conversations writes immutable ack BEFORE scheduling non-blocking coalesced LS refresh ---
    const orchSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'scripts', 'orchestrator.mjs'), 'utf8');
    const cleanBranchIdx = orchSrc.indexOf("if (action === 'cleanup_conversations')");
    const nextBranchIdx = orchSrc.indexOf("if (action === 'retry_cleanup_task')", cleanBranchIdx);
    const cleanBranch = orchSrc.slice(cleanBranchIdx, nextBranchIdx);
    assert.equal(
      cleanBranch.includes('await fetchAgyConversationsFromLS'),
      false,
      'cleanup_conversations MUST NOT synchronously block ack on 5-page fetchAgyConversationsFromLS',
    );
    const ackPos = cleanBranch.indexOf('writeImmutableCommandResult');
    const schedPos = cleanBranch.indexOf('scheduleLsCacheRefresh');
    assert.ok(ackPos > 0 && schedPos > ackPos, 'cleanup_conversations MUST publish ack BEFORE scheduling coalesced LS refresh');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
