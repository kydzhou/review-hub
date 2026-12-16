import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths } from '../scripts/paths.mjs';
import { runEndpointTurn } from '../scripts/providers.mjs';
import { ReviewHubStore, ReviewHubRunner } from '../scripts/engine.mjs';
import { readParticipantChatHistory } from '../scripts/direct-chat.mjs';

async function makeIso(prefix = 'rh-live-wake-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const ws = path.join(root, 'ws');
  await fs.mkdir(ws, { recursive: true });
  const rp = createRuntimePaths({
    stateDir: path.join(root, 'state'),
    agyDataDir: path.join(root, 'agy'),
    codexHomeDir: path.join(root, 'codex'),
    defaultWorkspace: ws,
    isolated: true,
  });
  return { root, ws, rp };
}

test('runAgyTurn automatically checks in after silent pending BG task timeout with managed sub-nonce and settles cleanly without false external_interjection', async () => {
  const { root, rp } = await makeIso('rh-bg-checkin-');
  try {
    const convId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const logDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await fs.mkdir(logDir, { recursive: true });
    const trPath = path.join(logDir, 'transcript.jsonl');

    const sentCommands = [];
    const persistedNoncesHistory = [];
    const progressLogs = [];
    let nextStepIdx = 1;

    rp.agyClient = {
      execAgentApi: async (args) => {
        const promptArg = String(args[args.length - 1] || '');
        sentCommands.push({ cmd: args[0], promptArg });
        if (args[0] === 'new-conversation') {
          await fs.writeFile(
            trPath,
            [
              JSON.stringify({ step_index: nextStepIdx++, type: 'USER_INPUT', content: promptArg }),
              JSON.stringify({
                step_index: nextStepIdx++,
                type: 'PLANNER_RESPONSE',
                tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
              }),
              JSON.stringify({
                step_index: nextStepIdx++,
                type: 'GENERIC',
                content: `Tool is running as a background task with task id: ${convId}/task-9001`,
              }),
            ].join('\n') + '\n',
            'utf8',
          );
          return { stdout: `conversation_id: ${convId}\n`, stderr: '' };
        }
        // When auto BG-task check-in arrives via send-message, append SYSTEM_MESSAGE + task completion + final reply!
        await fs.appendFile(
          trPath,
          [
            JSON.stringify({
              step_index: nextStepIdx++,
              type: 'SYSTEM_MESSAGE',
              content: `sender=system content=${promptArg}`,
            }),
            JSON.stringify({
              step_index: nextStepIdx++,
              type: 'SYSTEM_MESSAGE',
              content: `sender=${convId}/task-9001 content=Task id "${convId}/task-9001" finished with result: ok`,
            }),
            JSON.stringify({
              step_index: nextStepIdx++,
              type: 'PLANNER_RESPONSE',
              content:
                '已检查并收尾后台任务。\n```review-hub-json\n{"summary":"完成","changed_files":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true,"notes":"ok"},"needs_user_decision":false,"decision_questions":[]}\n```',
            }),
          ].join('\n') + '\n',
          'utf8',
        );
        return { stdout: 'OK', stderr: '' };
      },
      getRunState: async () => 'RUN_STATE_IDLE',
    };

    const res = await runEndpointTurn({
      endpoint: {
        id: 'implementer',
        provider: 'agy',
        mode: 'new',
        sessionId: null,
        pollIntervalMs: 30,
        bgTaskNudgeDelayMs: 70,
        maxBgTaskNudges: 2,
      },
      role: 'implementer',
      writePolicy: 'workspace-write',
      expectStructuredJson: true,
      promptText: 'implement feature',
      promptFilePath: path.join(root, 'prompt.md'),
      replyFilePath: '',
      shortTitle: 'impl',
      attemptNonce: 'nonce-bg-test',
      runtimePaths: rp,
      onAttemptState: async (patch) => {
        if (Array.isArray(patch?.ownedPromptNonces)) {
          persistedNoncesHistory.push([...patch.ownedPromptNonces]);
        }
      },
      onProgress: (p) => {
        if (p?.logText) progressLogs.push(p.logText);
      },
    });

    assert.equal(res.sessionId, convId);
    assert.ok(res.replyText.includes('已检查并收尾后台任务'));
    assert.equal(sentCommands.length, 2);
    assert.equal(sentCommands[1].cmd, 'send-message');
    assert.match(sentCommands[1].promptArg, /\[RH-ATTEMPT:nonce-bg-test:bg1\]/);
    assert.match(sentCommands[1].promptArg, /双评审总控台后台任务巡检 1\/2/);
    assert.match(sentCommands[1].promptArg, /严禁重复执行已完成的改码/);
    assert.ok(persistedNoncesHistory.some((arr) => arr.includes('nonce-bg-test:bg1')));
    assert.ok(progressLogs.some((l) => l.includes('自动提醒 AgY')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('runner.nudgeActiveAgyTurn wakes a stalled running AgY turn in place (non-blind free-text & blind-safe forced neutral) and parses cleanly in chat history', async () => {
  const { root, ws, rp } = await makeIso('rh-live-nudge-');
  try {
    const store = new ReviewHubStore(rp);
    const convId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const logDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await fs.mkdir(logDir, { recursive: true });
    const trPath = path.join(logDir, 'transcript.jsonl');

    const sentMessages = [];
    let nextStepIdx = 1;
    let woken = false;

    rp.agyClient = {
      execAgentApi: async (args) => {
        const promptArg = String(args[args.length - 1] || '');
        sentMessages.push({ cmd: args[0], promptArg });
        if (args[0] === 'new-conversation') {
          await fs.writeFile(
            trPath,
            [
              JSON.stringify({ step_index: nextStepIdx++, type: 'USER_INPUT', content: promptArg }),
              JSON.stringify({
                step_index: nextStepIdx++,
                type: 'GENERIC',
                content: `Tool is running as a background task with task id: ${convId}/task-77`,
              }),
            ].join('\n') + '\n',
            'utf8',
          );
          return { stdout: `conversation_id: ${convId}\n`, stderr: '' };
        }
        woken = true;
        await fs.appendFile(
          trPath,
          [
            JSON.stringify({
              step_index: nextStepIdx++,
              type: 'SYSTEM_MESSAGE',
              content: `sender=system content=${promptArg}`,
            }),
            JSON.stringify({
              step_index: nextStepIdx++,
              type: 'SYSTEM_MESSAGE',
              content: `sender=${convId}/task-77 content=Task id "${convId}/task-77" finished with result: killed`,
            }),
            JSON.stringify({
              step_index: nextStepIdx++,
              type: 'PLANNER_RESPONSE',
              content:
                '收到提醒，已清理卡住任务并完成。\n```review-hub-json\n{"summary":"唤醒后完成","changed_files":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true,"notes":"ok"},"needs_user_decision":false,"decision_questions":[]}\n```',
            }),
          ].join('\n') + '\n',
          'utf8',
        );
        return { stdout: 'OK', stderr: '' };
      },
      getRunState: async () => 'RUN_STATE_IDLE',
    };

    const run = await store.createRun({
      title: '运行中唤醒实测',
      workspacePath: ws,
      participants: {
        implementer: {
          id: 'implementer',
          label: '实施 A',
          provider: 'agy',
          mode: 'new',
          model: 'gemini-4-neon-high',
          defaultWritePolicy: 'workspace-write',
          pollIntervalMs: 30,
          bgTaskNudgeDelayMs: 60_000,
        },
      },
      steps: [
        {
          id: 'step_impl',
          name: '实施',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });

    const runner = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: runEndpointTurn,
    });

    const execPromise = runner.executeWorkflow(run.id);

    // Wait until runner registers live nudge handler for implementer
    const deadline = Date.now() + 4000;
    while (!runner.hasActiveAgyTurn(run.id, 'implementer') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(runner.hasActiveAgyTurn(run.id, 'implementer'), true);

    const nudgeRes = await runner.nudgeActiveAgyTurn(run.id, 'implementer', {
      message: '请 kill 掉卡住的 task-77 然后立刻交回执',
    });
    assert.equal(nudgeRes.ok, true);
    assert.equal(nudgeRes.mode, 'live_nudge');
    assert.equal(nudgeRes.blindSafeWake, false);

    const finalRun = await execPromise;
    assert.equal(woken, true);
    assert.equal(finalRun.status, 'completed');
    assert.equal(sentMessages.length, 2);
    assert.match(sentMessages[1].promptArg, /请 kill 掉卡住的 task-77 然后立刻交回执/);

    // Verify Direct Chat history renders the live wake-up cleanly as a user bubble!
    const hist = await readParticipantChatHistory({ run: finalRun, pid: 'implementer', runtimePaths: rp });
    assert.equal(hist.ok, true);
    const wakeMsg = hist.messages.find((m) => m.role === 'user' && m.tag === '运行中唤醒');
    assert.ok(wakeMsg, 'live wake message should appear cleanly in direct chat feed');
    assert.match(wakeMsg.text, /task-77/);

    // Server-side blind-review guard: even if caller sends free-text while blindReview=true, server forces blindSafeWake=true!
    let receivedBlindArgs = null;
    runner.activeAgyTurns.set('rh-blind-guard', new Map([
      [
        Symbol('r1'),
        {
          pid: 'r1',
          label: '评审1',
          sessionId: 'blind-sid',
          blindReview: true,
          nudgeFn: async (opts) => {
            receivedBlindArgs = opts;
            return { ok: true, sessionId: 'blind-sid' };
          },
        },
      ],
    ]));
    const blindRes = await runner.nudgeActiveAgyTurn('rh-blind-guard', 'r1', {
      message: '禁止泄露的跨评委自由文本',
      blindSafeWake: false,
    });
    assert.equal(blindRes.blindSafeWake, true);
    assert.equal(receivedBlindArgs.blindSafeWake, true);
    assert.equal(receivedBlindArgs.message, '');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('runAgyTurn deadborn read-only self-heal: respawns fresh conversation on 0-step stall, releases deadborn lock, and keeps same-session send-message when planner already ran', async () => {
  const { root, ws, rp } = await makeIso('rh-deadborn-heal-');
  try {
    const store = new ReviewHubStore(rp);
    const deadConvId = 'dddddddd-1111-4111-8111-111111111111';
    const liveConvId = 'eeeeeeee-2222-4222-8222-222222222222';
    const midConvId = 'ffffffff-3333-4333-8333-333333333333';

    const deadLogDir = path.join(rp.agyBrainDir, deadConvId, '.system_generated', 'logs');
    const liveLogDir = path.join(rp.agyBrainDir, liveConvId, '.system_generated', 'logs');
    const midLogDir = path.join(rp.agyBrainDir, midConvId, '.system_generated', 'logs');
    await fs.mkdir(deadLogDir, { recursive: true });
    await fs.mkdir(liveLogDir, { recursive: true });
    await fs.mkdir(midLogDir, { recursive: true });

    // Case 1: Brand-new read-only AgY reviewer stalls at step 0 (USER_INPUT only, 0 PLANNER_RESPONSE) -> MUST respawn via `new-conversation`!
    const calls1 = [];
    let spawnCount1 = 0;
    rp.agyClient = {
      execAgentApi: async (args) => {
        calls1.push([...args]);
        const promptArg = String(args[args.length - 1] || '');
        if (args[0] === 'new-conversation') {
          spawnCount1 += 1;
          if (spawnCount1 === 1) {
            await fs.writeFile(
              path.join(deadLogDir, 'transcript.jsonl'),
              JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: promptArg }) + '\n',
              'utf8',
            );
            return { stdout: `conversation_id: ${deadConvId}\n`, stderr: '' };
          }
          await fs.writeFile(
            path.join(liveLogDir, 'transcript.jsonl'),
            [
              JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: promptArg }),
              JSON.stringify({
                step_index: 1,
                type: 'PLANNER_RESPONSE',
                content: '通过。\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","summary":"新会话审校通过","issues":[]}\n```',
              }),
            ].join('\n') + '\n',
            'utf8',
          );
          return { stdout: `conversation_id: ${liveConvId}\n`, stderr: '' };
        }
        throw new Error('Deadborn 0-step read-only session should respawn via new-conversation, not send-message!');
      },
      getRunState: async () => 'RUN_STATE_IDLE',
    };

    const run = await store.createRun({
      title: '0 步哑火只读自愈测试',
      workspacePath: ws,
      participants: {
        reviewer1: {
          id: 'reviewer1',
          label: '评审 1 (AgY)',
          provider: 'agy',
          mode: 'new',
          model: 'gemini-4-neon-xhigh',
          defaultWritePolicy: 'read-only',
          pollIntervalMs: 25,
          retryDelaysMs: [30, 30, 30],
        },
      },
      steps: [
        {
          id: 'step_rev',
          name: '单评委快审',
          kind: 'parallel_review',
          participants: ['reviewer1'],
          writePolicy: 'read-only',
          focus: 'design',
          onPass: 'complete',
        },
      ],
    });

    // Inject fast stall confirmation threshold via endpoint options in a targeted runEndpointTurn test AND verify runner lock/ledger cleanup!
    const runner = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async (opts) =>
        runEndpointTurn({
          ...opts,
          endpoint: {
            ...opts.endpoint,
            pollIntervalMs: 25,
            retryDelaysMs: [30, 30, 30],
            silentCrashConfirmMs: 40,
            launchStallConfirmMs: 40,
          },
        }),
    });

    const completed = await runner.executeWorkflow(run.id);
    assert.equal(completed.status, 'completed');
    assert.equal(calls1.length, 2);
    assert.equal(calls1[0][0], 'new-conversation');
    assert.equal(calls1[1][0], 'new-conversation');
    assert.ok(calls1[1].includes('--profile=readonly-reviewer'));
    assert.equal(completed.participants.reviewer1.sessionId, liveConvId);
    const deadRec = (completed.spawnedSessions || []).find((s) => s.sessionId === deadConvId);
    const liveRec = (completed.spawnedSessions || []).find((s) => s.sessionId === liveConvId);
    assert.equal(deadRec?.rotatedOut, true);
    assert.equal(liveRec?.readonlyProfile, true);
    // Deadborn session lock MUST be released (zero leaked lock file!)
    await assert.rejects(() => fs.access(store.getSessionLockPath('agy', deadConvId)));
    await assert.rejects(() => fs.access(store.getSessionLockPath('agy', liveConvId)));

    // Case 2: Read-only session that ALREADY ran a PLANNER_RESPONSE before crashing mid-turn -> MUST continue via `send-message` on SAME session!
    const calls2 = [];
    rp.agyClient = {
      execAgentApi: async (args) => {
        calls2.push([...args]);
        const promptArg = String(args[args.length - 1] || '');
        if (args[0] === 'new-conversation') {
          await fs.writeFile(
            path.join(midLogDir, 'transcript.jsonl'),
            [
              JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: promptArg }),
              JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"a.js"' } }] }),
              JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'file contents' }),
            ].join('\n') + '\n',
            'utf8',
          );
          return { stdout: `conversation_id: ${midConvId}\n`, stderr: '' };
        }
        await fs.appendFile(
          path.join(midLogDir, 'transcript.jsonl'),
          [
            JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', content: `sender=system content=${promptArg}` }),
            JSON.stringify({
              step_index: 4,
              type: 'PLANNER_RESPONSE',
              content: '续跑通过。\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","summary":"同会话续跑通过","issues":[]}\n```',
            }),
          ].join('\n') + '\n',
          'utf8',
        );
        return { stdout: 'OK', stderr: '' };
      },
      getRunState: async () => 'RUN_STATE_IDLE',
    };

    const res2 = await runEndpointTurn({
      endpoint: {
        id: 'reviewer1',
        provider: 'agy',
        mode: 'new',
        sessionId: null,
        pollIntervalMs: 25,
        retryDelaysMs: [30, 30, 30],
        silentCrashConfirmMs: 40,
        launchStallConfirmMs: 40,
      },
      role: 'reviewer1',
      writePolicy: 'read-only',
      useReadonlyProfile: true,
      expectStructuredJson: true,
      promptText: 'audit',
      promptFilePath: path.join(root, 'p2.md'),
      replyFilePath: '',
      shortTitle: 'mid-crash',
      attemptNonce: 'nonce-mid-crash',
      runtimePaths: rp,
    });
    assert.equal(res2.sessionId, midConvId);
    assert.equal(calls2.length, 2);
    assert.equal(calls2[0][0], 'new-conversation');
    assert.equal(calls2[1][0], 'send-message');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
