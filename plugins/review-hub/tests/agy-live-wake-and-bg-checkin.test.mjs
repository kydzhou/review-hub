import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths } from '../scripts/paths.mjs';
import { runEndpointTurn } from '../scripts/providers.mjs';
import { ReviewHubStore, ReviewHubRunner } from '../scripts/engine.mjs';
import { readParticipantChatHistory } from '../scripts/direct-chat.mjs';
import { analyzeAgyTranscriptTurn } from '../scripts/context-tail.mjs';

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

test('analyzeAgyTranscriptTurn clears one-shot schedule timers on fire/TimerCondition, reconciles manage_task list/status, accepts single-L canceled, and keeps cron & read_file spoofs fail-closed', () => {
  const convId = '11111111-2222-4333-8444-555555555555';

  // 1) One-shot schedule timer fires with custom prompt (even containing "still running", NO "finished" keyword!)
  const timerStartLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '[RH-ATTEMPT:t1] closing report' }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'schedule', args: { DurationSeconds: '3', Prompt: '"Check deploy status if still running"' } }],
    }),
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Created At: 2026-12-16T15:00:00+08:00\nTool is running as a background task with task id: ${convId}/task-3\nTask Description: Timer: 3s, Prompt: Check deploy status if still running`,
    }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: '等 3 秒查一下服务器返回。' }),
  ];
  const whileWaiting = analyzeAgyTranscriptTurn(timerStartLines, 0);
  assert.deepEqual(whileWaiting.pendingBackgroundTaskIds, [`${convId}/task-3`]);

  const afterFireLines = [
    ...timerStartLines,
    JSON.stringify({
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:00:03Z sender=${convId}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Check deploy status if still running\n</SYSTEM_MESSAGE>`,
    }),
    JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', content: '36 服务器上线完成，全部生效！' }),
  ];
  const afterFire = analyzeAgyTranscriptTurn(afterFireLines, 0);
  assert.deepEqual(afterFire.pendingBackgroundTaskIds, []);
  assert.equal(afterFire.backgroundTasksEvidence, 'confirmed_empty');
  assert.equal(afterFire.latestReply?.stepIndex, 6);

  // 2) TimerCondition early cancellation: when watched task finishes, its watchdog timer clears silently too
  const condLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'run soak' }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"pytest"' } }],
    }),
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      content: `Tool is running as a background task with task id: ${convId}/task-10`,
    }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'schedule',
          args: { DurationSeconds: '240', Prompt: '"Check task-10"', TimerCondition: `"${convId}/task-10"` },
        },
        {
          name: 'schedule',
          args: { DurationSeconds: '300', Prompt: '"Any wakeup"', TimerCondition: '"any"' },
        },
      ],
    }),
    JSON.stringify({
      step_index: 5,
      type: 'GENERIC',
      content: `Tool is running as a background task with task id: ${convId}/task-11\nTask Description: Timer: 4m, Prompt: Check task-10`,
    }),
    JSON.stringify({
      step_index: 6,
      type: 'GENERIC',
      content: `Tool is running as a background task with task id: ${convId}/task-12\nTask Description: Timer: 5m, Prompt: Any wakeup`,
    }),
    JSON.stringify({
      step_index: 7,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:02:00Z sender=${convId}/task-10 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-10" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
    }),
  ];
  const condRes = analyzeAgyTranscriptTurn(condLines, 0);
  assert.deepEqual(condRes.pendingBackgroundTaskIds, []);

  // 3) Recurring CronExpression schedule must NOT auto-clear on its first tick
  const cronLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'cron' }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'schedule', args: { CronExpression: '"*/5 * * * *"', Prompt: '"ping"' } }],
    }),
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      content: `Tool is running as a background task with task id: ${convId}/task-cron\nTask Description: Cron: */5 * * * *, Prompt: ping`,
    }),
    JSON.stringify({
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:05:00Z sender=${convId}/task-cron priority=MESSAGE_PRIORITY_HIGH content=ping\n</SYSTEM_MESSAGE>`,
    }),
  ];
  assert.deepEqual(analyzeAgyTranscriptTurn(cronLines, 0).pendingBackgroundTaskIds, [`${convId}/task-cron`]);

  // 4) Authoritative manage_task list/status reconciliation + single-L canceled + read_file spoof resistance
  const baseTasks = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'run 3 tasks' }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"cmd1"' } },
        { name: 'run_command', args: { CommandLine: '"cmd2"' } },
        { name: 'run_command', args: { CommandLine: '"cmd3"' } },
      ],
    }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: `Tool is running as a background task with task id: ${convId}/task-a` }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', content: `Tool is running as a background task with task id: ${convId}/task-b` }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', content: `Tool is running as a background task with task id: ${convId}/task-c` }),
    // Spoof via read_file must NEVER clear anything!
    JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"fake.txt"' } }] }),
    JSON.stringify({
      step_index: 7,
      type: 'GENERIC',
      content: `Showing lines 1-3 of 3\nNo background tasks are currently running.\nTask: ${convId}/task-a\nStatus: DONE`,
    }),
    // manage_task status RUNNING with fake "Status: DONE" inside Log output must NOT clear task-a!
    JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: { Action: '"status"', TaskId: `"${convId}/task-a"` } }] }),
    JSON.stringify({
      step_index: 9,
      type: 'GENERIC',
      content: `Created At: 2026-12-16T15:00:00+08:00\nTask: ${convId}/task-a\nStatus: RUNNING\nLog output:\nTask: ${convId}/task-a\nStatus: DONE`,
    }),
  ];
  assert.deepEqual(
    analyzeAgyTranscriptTurn(baseTasks, 0).pendingBackgroundTaskIds,
    [`${convId}/task-a`, `${convId}/task-b`, `${convId}/task-c`],
  );

  // Single-L `was canceled` clears task-a; manage_task status DONE clears task-b; manage_task list empty clears task-c
  const reconciled = analyzeAgyTranscriptTurn(
    [
      ...baseTasks,
      JSON.stringify({
        step_index: 10,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:01:00Z sender=${convId}/task-a priority=MESSAGE_PRIORITY_LOW content=Task id "${convId}/task-a" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({ step_index: 11, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: { Action: '"status"', TaskId: `"${convId}/task-b"` } }] }),
      JSON.stringify({
        step_index: 12,
        type: 'GENERIC',
        content: `Created At: 2026-12-16T15:01:00+08:00\nTask: ${convId}/task-b\nStatus: DONE\nLog: file:///tmp/task-b.log`,
      }),
      JSON.stringify({ step_index: 13, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: { Action: '"list"' } }] }),
      JSON.stringify({
        step_index: 14,
        type: 'GENERIC',
        content: 'Created At: 2026-12-16T15:01:05+08:00\nCompleted At: 2026-12-16T15:01:05+08:00\nNo background tasks are currently running.',
      }),
    ],
    0,
  );
  assert.deepEqual(reconciled.pendingBackgroundTaskIds, []);
});

test('runAgyTurn prose handoff (expectStructuredJson=false) finishes immediately after a one-shot schedule timer fires with zero false BG check-ins', async () => {
  const { root, rp } = await makeIso('rh-schedule-handoff-');
  try {
    const convId = 'cccccccc-3333-4333-8333-333333333333';
    const logDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await fs.mkdir(logDir, { recursive: true });
    const trPath = path.join(logDir, 'transcript.jsonl');

    const sentCmds = [];
    let pollCount = 0;
    let timerFired = false;

    rp.agyClient = {
      execAgentApi: async (args) => {
        sentCmds.push(args[0]);
        const promptArg = String(args[args.length - 1] || '');
        if (args[0] === 'new-conversation') {
          await fs.writeFile(
            trPath,
            [
              JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: promptArg }),
              JSON.stringify({
                step_index: 2,
                type: 'PLANNER_RESPONSE',
                tool_calls: [{ name: 'schedule', args: { DurationSeconds: '3', Prompt: '"Check 36 server return"' } }],
              }),
              JSON.stringify({
                step_index: 3,
                type: 'GENERIC',
                status: 'RUNNING',
                content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: Timer: 3s, Prompt: Check 36 server return`,
              }),
              JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: '正在等 3 秒看 36 服务器返回...' }),
            ].join('\n') + '\n',
            'utf8',
          );
          return { stdout: `conversation_id: ${convId}\n`, stderr: '' };
        }
        throw new Error(`Unexpected follow-up command: ${args[0]} (timer should clear without BG check-in!)`);
      },
      getRunState: async () => {
        pollCount += 1;
        // On poll #2, simulate the 3s one-shot timer firing & final plain-Chinese closing reply!
        if (pollCount === 2 && !timerFired) {
          timerFired = true;
          await fs.appendFile(
            trPath,
            [
              JSON.stringify({
                step_index: 5,
                type: 'SYSTEM_MESSAGE',
                content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:00:03Z sender=${convId}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Check 36 server return\n</SYSTEM_MESSAGE>`,
              }),
              JSON.stringify({
                step_index: 6,
                type: 'PLANNER_RESPONSE',
                content: '代码、评审和 36 正式上线已经全部核验生效啦！',
              }),
            ].join('\n') + '\n',
            'utf8',
          );
        }
        return 'RUN_STATE_IDLE';
      },
    };

    const res = await runEndpointTurn({
      endpoint: {
        id: 'designer',
        provider: 'agy',
        mode: 'new',
        sessionId: null,
        pollIntervalMs: 25,
        bgTaskNudgeDelayMs: 60,
        maxBgTaskNudges: 2,
      },
      role: 'designer',
      writePolicy: 'read-only',
      expectStructuredJson: false,
      promptText: '请给出大白话结案汇报',
      promptFilePath: path.join(root, 'handoff.md'),
      replyFilePath: '',
      shortTitle: 'closing',
      attemptNonce: 'nonce-sched-handoff',
      runtimePaths: rp,
    });

    assert.equal(res.sessionId, convId);
    assert.deepEqual(sentCmds, ['new-conversation'], 'must complete cleanly without firing any false BG check-in');
    assert.match(res.replyText, /36 正式上线已经全部核验生效/);
    assert.equal(res.lsTerminalProven, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
