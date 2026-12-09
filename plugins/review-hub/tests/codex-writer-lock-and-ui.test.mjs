import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRuntimePaths } from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  sanitizePublicError,
  projectPublicProgressEvent,
  buildPauseActionSpec,
} from '../scripts/engine.mjs';
import { isCodexThreadWriterConflictError } from '../scripts/providers.mjs';
import { runCodexTurn } from '../scripts/providers/codex-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeIsoPaths(base, name, extra = {}) {
  const root = path.join(base, name);
  return createRuntimePaths({
    stateDir: path.join(root, 'state'),
    agyDataDir: path.join(root, 'agy'),
    codexHomeDir: path.join(root, 'codex'),
    defaultWorkspace: path.join(root, 'ws'),
    isolated: true,
    ...extra,
  });
}

function fenceJson(obj) {
  return `大白话简报。\n\`\`\`review-hub-json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

test('Legacy desktop writer conflict remains classified, but legacy and user threads cannot enter the exec dispatch path', async () => {
  assert.equal(isCodexThreadWriterConflictError(new Error('RPC thread/resume failed (-32600): thread abc already has an active writer')), true);
  assert.equal(isCodexThreadWriterConflictError(new Error('other'), 'thread-store conflict: active writer'), true);
  assert.equal(isCodexThreadWriterConflictError(new Error('RPC timeout (15000ms): thread/resume')), false);
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-codex-wlock-'));
  try {
    const rp = makeIsoPaths(base, 'runner');
    const promptFilePath = path.join(base, 'prompt.md');
    const endpoint = { provider: 'codex', sessionId: 'legacy-desktop-thread' };
    for (const binding of [{ codexChannel: 'app-server' }, { codexChannel: 'exec', creationOrigin: 'user_existing' }]) {
      await assert.rejects(() => runCodexTurn({
        endpoint, ...binding, runtimePaths: rp, workspacePath: rp.defaultWorkspace,
        promptText: 'must never dispatch', promptFilePath,
      }), (err) => err?.pauseKind === 'borrowed_codex_thread_guard');
      await assert.rejects(() => fs.access(promptFilePath), { code: 'ENOENT' });
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Parallel review auto-rotates desktop-locked Codex reviewer thread cleanly without tainting userTakenOver; format nudge surfaces clear pauseKind', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-par-wlock-'));
  try {
    const rp = makeIsoPaths(base, 'par');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const docPath = path.join(rp.defaultWorkspace, 'design.md');
    await fs.writeFile(docPath, '# Design v2\n', 'utf8');
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: '并行评审写入锁自动换新验证',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: ['design.md'],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', {
          label: '评审 1 (AgY)',
          provider: 'agy',
          sessionId: 'agy-rev-1',
          defaultWritePolicy: 'read-only',
        }),
        reviewer2: normalizeParticipant('reviewer2', {
          label: '评审 2 (Codex)',
          provider: 'codex',
          sessionId: 'codex-rev-locked-1',
          defaultWritePolicy: 'read-only',
        }),
      },
      steps: [
        normalizeStep(
          {
            id: 'step_rev',
            name: '设计双评审',
            kind: 'parallel_review',
            participants: ['reviewer1', 'reviewer2'],
            onPass: 'complete',
          },
          0,
        ),
      ],
    });
    await store.mutateRun(run.id, (cur) => {
      cur.spawnedSessions = [
        {
          provider: 'agy',
          sessionId: 'agy-rev-1',
          role: 'reviewer1',
          creationOrigin: 'hub_spawned',
          readonlyProfile: true,
          userTakenOver: false,
          rotatedOut: false,
        },
        {
          provider: 'codex',
          sessionId: 'codex-rev-locked-1',
          role: 'reviewer2',
          creationOrigin: 'hub_spawned',
          codexChannel: 'exec',
          readonlyProfile: true,
          ownedClientIds: ['prev-cid'],
          userTakenOver: false,
          rotatedOut: false,
        },
      ];
      cur.history = [
        {
          seq: 1,
          stepId: 'step_rev',
          stepName: '设计双评审',
          kind: 'parallel_review',
          iteration: 1,
          completedAt: new Date(Date.now() - 60_000).toISOString(),
          reviewers: [
            {
              participantId: 'reviewer2',
              verdict: 'issues_found',
              patchRisk: 'none',
              summary: '首轮发现 1 项需核实',
              issues: [{ id: 'R2-1', severity: 'P1', title: '边界需补清', file_refs: ['design.md:1'] }],
            },
          ],
        },
      ];
    });

    const codexPrompts = [];
    const runner = new ReviewHubRunner({
      store,
      runTurn: async ({ endpoint, promptText, onAttemptState }) => {
        if (endpoint.provider === 'agy') {
          await onAttemptState?.({ deliveryState: 'terminal', workCompletedEvidence: true, sessionId: endpoint.sessionId });
          return {
            sessionId: endpoint.sessionId,
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              patch_notes: '',
              needs_user_decision: false,
              decision_questions: [],
              issues: [],
              summary: 'AgY 复审通过',
            }),
          };
        }
        codexPrompts.push({ sessionId: endpoint.sessionId, promptText });
        if (endpoint.sessionId === 'codex-rev-locked-1') {
          const err = new Error('Codex 对话 codex-re 当前正被另一进程占用写入锁');
          err.pauseKind = 'codex_thread_writer_locked';
          err.errorCode = 'CODEX_THREAD_WRITER_LOCKED';
          err.userTakenOver = false;
          err.writerLockedSessionId = 'codex-rev-locked-1';
          throw err;
        }
        await onAttemptState?.({
          deliveryState: 'terminal',
          sessionId: 'codex-rev-fresh-2',
          processStopped: true,
          rootStopped: true,
          jobReleased: true,
          turnTerminalProven: true,
          workCompletedEvidence: true,
        });
        return {
          provider: 'codex',
          channel: 'exec',
          sessionId: 'codex-rev-fresh-2',
          replyText: fenceJson({
            verdict: 'pass',
            patch_risk: 'none',
            patch_notes: '',
            needs_user_decision: false,
            decision_questions: [],
            issues: [],
            summary: 'Codex 换新复审通过',
          }),
          processStopped: true,
          rootStopped: true,
          jobReleased: true,
          turnTerminalProven: true,
          workCompletedEvidence: true,
        };
      },
    });

    const completed = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.participants.reviewer2.sessionId, 'codex-rev-fresh-2');
    assert.equal(codexPrompts.length, 2);
    assert.equal(codexPrompts[1].sessionId, null);
    assert.match(codexPrompts[1].promptText, /写入锁/);
    assert.match(codexPrompts[1].promptText, /首轮发现 1 项需核实/);

    const oldSpawned = completed.spawnedSessions.find((s) => s.sessionId === 'codex-rev-locked-1');
    assert.equal(oldSpawned?.rotatedOut, true);
    assert.equal(oldSpawned?.userTakenOver, false, 'Desktop read-only viewing lock MUST NOT falsely taint userTakenOver=true');
    assert.ok(completed.logs.some((l) => /占用写入锁.*自动切换新受管对话/.test(l.text)));

    // Format nudge hitting writer lock MUST surface codex_thread_writer_locked pauseKind + clear blind-safe message (NO PROVIDER_ERROR!)
    const runNudge = await store.createRun({
      title: '格式催补遇到写入锁透传暂停',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: ['design.md'],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', {
          label: '评审 1 (Codex)',
          provider: 'codex',
          sessionId: null,
          defaultWritePolicy: 'read-only',
        }),
      },
      steps: [
        normalizeStep(
          {
            id: 'step_rev',
            name: '设计评审',
            kind: 'parallel_review',
            participants: ['reviewer1'],
            onPass: 'complete',
          },
          0,
        ),
      ],
    });
    let nudgeStepCalls = 0;
    const nudgeRunner = new ReviewHubRunner({
      store,
      runTurn: async ({ requireSameSession, onAttemptState }) => {
        nudgeStepCalls += 1;
        if (!requireSameSession) {
          await onAttemptState?.({
            deliveryState: 'terminal',
            sessionId: 'codex-nudge-1',
            processStopped: true,
            rootStopped: true,
            jobReleased: true,
            turnTerminalProven: true,
            workCompletedEvidence: true,
          });
          return {
            provider: 'codex',
            channel: 'exec',
            sessionId: 'codex-nudge-1',
            replyText: '忘了贴 JSON 代码块',
            processStopped: true,
            rootStopped: true,
            jobReleased: true,
            turnTerminalProven: true,
            workCompletedEvidence: true,
          };
        }
        const err = new Error('SECRET_CANARY_SHOULD_NOT_LEAK active writer');
        err.pauseKind = 'codex_thread_writer_locked';
        err.errorCode = 'CODEX_THREAD_WRITER_LOCKED';
        err.userTakenOver = false;
        err.writerLockedSessionId = 'codex-nudge-1';
        throw err;
      },
    });
    const pausedNudge = await nudgeRunner.executeWorkflow(runNudge.id, { forceSkipContextCheck: true });
    assert.equal(nudgeStepCalls, 2);
    assert.equal(pausedNudge.status, 'paused_for_user');
    assert.equal(pausedNudge.pauseKind, 'codex_thread_writer_locked');
    assert.equal(pausedNudge.pauseReason.includes('SECRET_CANARY'), false);
    assert.equal(pausedNudge.pauseReason.includes('PROVIDER_ERROR'), false);
    assert.match(pausedNudge.pauseReason, /写入锁/);
    assert.equal(pausedNudge.pauseActionSpec?.secondaryActions?.[0]?.payloadFlags?.useManagedNewCodexThread, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Writable Codex step hitting codex_thread_writer_locked pauses with dual actions (retry same thread without override OR rotate with verified handoff)', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-exec-wlock-'));
  try {
    const rp = makeIsoPaths(base, 'exec');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: '可写实施阶段遇到 Codex 写入锁',
      workspacePath: rp.defaultWorkspace,
      participants: {
        implementer: normalizeParticipant('implementer', {
          label: '实施对话 A (Codex)',
          provider: 'codex',
          sessionId: 'codex-impl-1',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [
        normalizeStep(
          {
            id: 'step_impl',
            name: '实施改码',
            kind: 'execute',
            participants: ['implementer'],
            writePolicy: 'workspace-write',
            onPass: 'complete',
          },
          0,
        ),
      ],
    });
    await store.mutateRun(run.id, (cur) => {
      cur.spawnedSessions = [
        {
          provider: 'codex',
          sessionId: 'codex-impl-1',
          role: 'implementer',
          creationOrigin: 'hub_spawned',
          codexChannel: 'exec',
          ownedClientIds: ['impl-cid-1'],
          userTakenOver: false,
          rotatedOut: false,
        },
      ];
      cur.history = [
        {
          seq: 1,
          stepId: 'step_prior',
          stepName: '前置设计',
          kind: 'execute',
          iteration: 1,
          completedAt: new Date(Date.now() - 60_000).toISOString(),
          summary: '已敲定拆分边界',
        },
      ];
    });

    let locked = true;
    const seenPrompts = [];
    const runner = new ReviewHubRunner({
      store,
      runTurn: async ({ endpoint, promptText, onAttemptState }) => {
        seenPrompts.push({ sessionId: endpoint.sessionId, promptText });
        if (locked && endpoint.sessionId === 'codex-impl-1') {
          const err = new Error('Codex 对话 codex-im 当前正被另一进程占用写入锁');
          err.pauseKind = 'codex_thread_writer_locked';
          err.errorCode = 'CODEX_THREAD_WRITER_LOCKED';
          err.userTakenOver = false;
          err.writerLockedSessionId = 'codex-impl-1';
          throw err;
        }
        const sid = endpoint.sessionId || 'codex-impl-2';
        await onAttemptState?.({
          deliveryState: 'terminal',
          sessionId: sid,
          processStopped: true,
          rootStopped: true,
          jobReleased: true,
          turnTerminalProven: true,
          workCompletedEvidence: true,
        });
        return {
          provider: 'codex',
          channel: 'exec',
          sessionId: sid,
          replyText: fenceJson({
            invariants: ['保持单一入口'],
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: '已验证',
            },
            needs_user_decision: false,
            decision_questions: [],
            summary: '实施完成',
          }),
          processStopped: true,
          rootStopped: true,
          jobReleased: true,
          turnTerminalProven: true,
          workCompletedEvidence: true,
        };
      },
    });

    // 1. First run pauses cleanly with dual actions
    const paused = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'codex_thread_writer_locked');
    assert.equal(paused.pauseMeta?.targetParticipantId, 'implementer');
    assert.equal(paused.pauseMeta?.targetSessionId, 'codex-impl-1');
    assert.equal(paused.spawnedSessions[0].userTakenOver, false);
    assert.deepEqual(paused.pauseActionSpec?.primaryAction?.payloadFlags, {});
    assert.deepEqual(paused.pauseActionSpec?.secondaryActions?.[0]?.payloadFlags, { useManagedNewCodexThread: true });

    // 2. Clicking secondary ("改用新受管对话继续") rotates ONLY implementer, injects verified handoff, and completes WITHOUT needing userConfirmedRecoveryOverride
    const completed = await runner.executeWorkflow(run.id, {
      forceSkipContextCheck: true,
      useManagedNewCodexThread: true,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.participants.implementer.sessionId, 'codex-impl-2');
    const oldImpl = completed.spawnedSessions.find((s) => s.sessionId === 'codex-impl-1');
    assert.equal(oldImpl?.rotatedOut, true);
    assert.equal(oldImpl?.userTakenOver, false);
    assert.equal(seenPrompts.length, 2);
    assert.equal(seenPrompts[1].sessionId, null);
    assert.match(seenPrompts[1].promptText, /占用写入锁/);
    assert.match(seenPrompts[1].promptText, /已敲定拆分边界/);

    // 3. Also verify primary action (retry same thread once desktop lock is released) works without recovery override!
    const runRetry = await store.createRun({
      title: '可写实施阶段释放锁后重试原对话',
      workspacePath: rp.defaultWorkspace,
      participants: {
        implementer: normalizeParticipant('implementer', {
          label: '实施对话 A (Codex)',
          provider: 'codex',
          sessionId: 'codex-impl-1',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [
        normalizeStep(
          {
            id: 'step_impl',
            name: '实施改码',
            kind: 'execute',
            participants: ['implementer'],
            writePolicy: 'workspace-write',
            onPass: 'complete',
          },
          0,
        ),
      ],
    });
    await store.mutateRun(runRetry.id, (cur) => {
      cur.spawnedSessions = [
        {
          provider: 'codex',
          sessionId: 'codex-impl-1',
          role: 'implementer',
          creationOrigin: 'hub_spawned',
          codexChannel: 'exec',
          ownedClientIds: ['impl-cid-1'],
          userTakenOver: false,
          rotatedOut: false,
        },
      ];
    });
    locked = true;
    const paused2 = await runner.executeWorkflow(runRetry.id, { forceSkipContextCheck: true });
    assert.equal(paused2.pauseKind, 'codex_thread_writer_locked');
    locked = false;
    const completedSame = await runner.executeWorkflow(runRetry.id, { forceSkipContextCheck: true });
    assert.equal(completedSame.status, 'completed');
    assert.equal(completedSame.participants.implementer.sessionId, 'codex-impl-1');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Blind-review error sanitization uses static safe templates without leaking raw canary text, and mobile hero header CSS prevents title/button overlap', async () => {
  const CANARY = 'CANARY_PRIVATE_REVIEW_BODY_98765';
  const lockErr = new Error(`raw: ${CANARY}`);
  lockErr.pauseKind = 'codex_thread_writer_locked';
  lockErr.errorCode = 'CODEX_THREAD_WRITER_LOCKED';
  const sanLock = sanitizePublicError(lockErr, { blindReviewInFlight: true });
  assert.equal(sanLock.code, 'CODEX_THREAD_WRITER_LOCKED');
  assert.equal(sanLock.publicMessage.includes(CANARY), false);
  assert.match(sanLock.publicMessage, /写入锁/);

  const containErr = new Error(`job error ${CANARY}`);
  containErr.code = 'CONTAINMENT_FAILED';
  const sanContain = sanitizePublicError(containErr, { blindReviewInFlight: true });
  assert.equal(sanContain.code, 'CONTAINMENT_FAILED');
  assert.equal(sanContain.publicMessage.includes(CANARY), false);
  assert.match(sanContain.publicMessage, /收容/);

  const unknownErr = new Error(`boom ${CANARY}`);
  unknownErr.code = `weird_${CANARY}`;
  const sanUnknown = sanitizePublicError(unknownErr, { blindReviewInFlight: true });
  assert.equal(sanUnknown.code, 'PROVIDER_ERROR');
  assert.equal(sanUnknown.publicMessage.includes(CANARY), false);

  const liveEv = projectPublicProgressEvent(
    { phase: 'failed', statusCode: 'CODEX_THREAD_WRITER_LOCKED', summary: CANARY },
    { blindReviewInFlight: true },
  );
  assert.equal(liveEv.statusCode, 'CODEX_THREAD_WRITER_LOCKED');
  assert.equal(liveEv.summary.includes(CANARY), false);

  const spec = buildPauseActionSpec(
    {
      participants: { reviewer2: { label: '评审 2 (Codex)' } },
      steps: [{ id: 's1', name: '设计双评审', participants: ['reviewer2'] }],
    },
    { pauseKind: 'codex_thread_writer_locked', curStepIdx: 0 },
  );
  assert.equal(spec.primaryAction?.action, 'start_or_resume');
  assert.deepEqual(spec.primaryAction?.payloadFlags, {});
  assert.equal(spec.secondaryActions?.[0]?.payloadFlags?.useManagedNewCodexThread, true);

  // Mobile narrow-screen overlap guard: `.hero-top` must use `.hero-title-wrap` with wrap floor instead of `min-width:0;flex:1;`
  const renderMainSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'ui-src', 'render-main.mjs'), 'utf8');
  const stylesSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'ui-src', 'styles.css'), 'utf8');
  assert.match(renderMainSrc, /<div class="hero-top">\r?\n\s*<div class="hero-title-wrap">/);
  assert.match(stylesSrc, /\.hero-title-wrap\s*\{[\s\S]*flex:\s*1 1 220px;[\s\S]*min-width:\s*min\(220px,\s*100%\);/);
  assert.match(stylesSrc, /\.hero-title\s*\{[\s\S]*overflow-wrap:\s*anywhere;/);
});
