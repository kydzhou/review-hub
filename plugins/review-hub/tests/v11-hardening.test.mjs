import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  HUB_RUNS_DIR,
  createRuntimePaths,
  writeJsonAtomic,
  isManagedRunArtifactDir,
  readCodexRolloutMeta,
  resolveProjectMatchedConversation,
  listAgyModels,
} from '../scripts/paths.mjs';
import {
  analyzeAgyTranscriptTurn,
  inspectAgyTurnState,
  matchAgyAttemptReply,
  computeCodexContextPct,
  clearContextTailCaches,
} from '../scripts/context-tail.mjs';
import {
  CodexAppServerClient,
  canReexecuteAttempt,
  verifyEffectiveCodexReadonlySurface,
  verifyCodexThreadOptionACleanup,
  verifyHubSpawnedThreadBeforeReuse,
  reconcileUnconfirmedCodexTurn,
  buildCodexReadonlyDisableFlags,
} from '../scripts/providers.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  LiveActivityBuffer,
  acquireAtomicLock,
  releaseAtomicLock,
  takeoverDeadLock,
  verifyFilesystemSupportsAtomicLink,
  migrateLegacyRun,
  validateWorkflowRun,
  validateStructuredReceipt,
  deduplicateRoundIssueIds,
  buildPauseActionSpec,
  normalizeParticipant,
  normalizeStep,
  projectPublicProgressEvent,
  sanitizePublicError,
  serializeRunForModel,
  hasLegacyReadonlyPrimarySlots,
} from '../scripts/engine.mjs';
import { buildParallelReviewPrompt } from '../scripts/prompts.mjs';
import {
  scanCleanupCandidates,
  executeCleanup,
  listPendingCleanupTasks,
  retryCleanupTask,
} from '../scripts/cleanup.mjs';

function makeIsolatedEnvPaths(baseDir, name = 'a') {
  return createRuntimePaths({
    isolated: true,
    stateDir: path.join(baseDir, `state-${name}`),
    agyDataDir: path.join(baseDir, `agy-${name}`),
    codexHomeDir: path.join(baseDir, `codex-${name}`),
    tmpBaseDir: path.join(baseDir, `tmp-${name}`),
    defaultWorkspace: path.join(baseDir, `ws-${name}`),
  });
}

test('paths.mjs: dual isolated RuntimePaths, isManagedRunArtifactDir, chunked 28KB session_meta cwd, project-matched conv & custom models', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v11-paths-'));
  try {
    const rpA = makeIsolatedEnvPaths(base, 'a');
    const rpB = makeIsolatedEnvPaths(base, 'b');

    // writeJsonAtomic works cleanly and isolates state dirs
    await writeJsonAtomic(path.join(rpA.runsDir, 'probe.json'), { ok: 'A' });
    await writeJsonAtomic(path.join(rpB.runsDir, 'probe.json'), { ok: 'B' });
    assert.equal(JSON.parse(await fs.readFile(path.join(rpA.runsDir, 'probe.json'), 'utf8')).ok, 'A');
    assert.equal(JSON.parse(await fs.readFile(path.join(rpB.runsDir, 'probe.json'), 'utf8')).ok, 'B');

    // isManagedRunArtifactDir accepts valid rh-YYYYMMDD-hex dir and strictly rejects designs/ & arbitrary folders
    const root = path.join(base, 'ws-a', '_local', 'review-hub');
    const goodDir = path.join(root, 'rh-20261203-1a2b3c');
    const designsDir = path.join(root, 'designs');
    const outsideDir = path.join(base, 'outside', 'rh-20261203-1a2b3c');
    await fs.mkdir(goodDir, { recursive: true });
    await fs.mkdir(designsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    assert.equal(await isManagedRunArtifactDir('rh-20261203-1a2b3c', goodDir, root), true);
    assert.equal(await isManagedRunArtifactDir('designs', designsDir, root), false);
    assert.equal(await isManagedRunArtifactDir('rh-20261203-1a2b3c', outsideDir, root), false);

    // Chunked 28KB session_meta rollout reader extracts cwd even beyond initial 16KB chunk!
    const rolloutPath = path.join(rpA.codexSessionsDir, 'rollout-2026-12-03-big.jsonl');
    await fs.mkdir(rpA.codexSessionsDir, { recursive: true });
    const bigSessionMeta = JSON.stringify({
      type: 'session_meta',
      payload: {
        id: '11111111-2222-3333-4444-555555555555',
        instructions: 'X'.repeat(28 * 1024),
        cwd: '\\\\?\\c:\\work\\demo-project',
      },
    });
    await fs.writeFile(rolloutPath, `${bigSessionMeta}\n`, 'utf8');
    const meta = await readCodexRolloutMeta(rolloutPath);
    assert.equal(meta.cwd, 'C:\\work\\demo-project');

    // resolveProjectMatchedConversation never binds another workspace's newest chat
    const convs = [
      { id: 'other-1', cwd: 'D:\\other' },
      { id: 'target-1', cwd: 'D:\\target' },
    ];
    assert.equal(
      resolveProjectMatchedConversation({ conversations: convs, workspacePath: 'D:\\unmatched' }),
      null,
    );
    assert.equal(
      resolveProjectMatchedConversation({ conversations: convs, workspacePath: 'd:/target/' }),
      'target-1',
    );

    // listAgyModels merges discovered + custom models cleanly
    await writeJsonAtomic(rpA.settingsPath, { customAgyModels: ['gemini-5-custom-preview'] });
    const models = await listAgyModels(rpA, ['gemini-4.5-auto-discovered']);
    assert.ok(models.some((m) => m.id === 'gemini-5-custom-preview'));
    assert.ok(models.some((m) => m.id === 'gemini-4.5-auto-discovered'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('context-tail.mjs: read_file fixture conv-1/task-231 regression, 50% progress vs terminal SYSTEM_MESSAGE, rotated/malformed logs & attempt nonce isolation', async () => {
  clearContextTailCaches();
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v11-ctx-'));
  try {
    // 1. Live-caught production bug regression:
    // Reading tests/state-machine.test.mjs with read_file outputs `'Tool is running as a background task with task id: conv-1/task-231'`
    // inside a GENERIC step -> MUST NOT be treated as an active background task!
    const readFileFixtureLines = [
      JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', id: 'tc-1' }] }),
      JSON.stringify({
        step_index: 11,
        type: 'GENERIC',
        content:
          "530: content: 'Tool is running as a background task with task id: conv-1/task-231\\nTask Description: pytest'",
      }),
      JSON.stringify({
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        tool_calls: [],
        content: '评审已完成\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```',
      }),
    ];
    const reg = analyzeAgyTranscriptTurn(readFileFixtureLines, 5);
    assert.deepEqual(reg.pendingBackgroundTaskIds, [], 'read_file reading test fixture must NEVER trigger pending bg task!');
    assert.equal(reg.malformedLineCount, 0);
    assert.equal(reg.hasStructuredJson, true);

    // 2. Real run_command background task: 50% progress SYSTEM_MESSAGE must NOT clear it; positive terminal clears it!
    const realBgLines = [
      JSON.stringify({ step_index: 20, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', id: 'tc-2' }] }),
      JSON.stringify({
        step_index: 21,
        type: 'GENERIC',
        content: 'Tool is running as a background task with task id: conv-9/task-77\nTask Description: pytest',
      }),
      JSON.stringify({
        step_index: 22,
        type: 'SYSTEM_MESSAGE',
        content: 'Task id "conv-9/task-77" progress 50% still running',
      }),
    ];
    assert.deepEqual(analyzeAgyTranscriptTurn(realBgLines, 15).pendingBackgroundTaskIds, ['conv-9/task-77']);

    const realBgDone = [
      ...realBgLines,
      JSON.stringify({
        step_index: 23,
        type: 'SYSTEM_MESSAGE',
        content: 'Task id "conv-9/task-77" finished with exit code 0',
      }),
    ];
    assert.deepEqual(analyzeAgyTranscriptTurn(realBgDone, 15).pendingBackgroundTaskIds, []);

    // 3. Malformed transcript file via inspectAgyTurnState downgrades backgroundTasksEvidence to malformed_log
    const rp = makeIsolatedEnvPaths(base, 'ctx');
    const badConvDir = path.join(rp.agyBrainDir, 'bad-conv', '.system_generated', 'logs');
    await fs.mkdir(badConvDir, { recursive: true });
    await fs.writeFile(path.join(badConvDir, 'transcript.jsonl'), ['{not valid json', ...readFileFixtureLines].join('\n'), 'utf8');
    const mal = await inspectAgyTurnState('bad-conv', 5, { runtimePaths: rp });
    assert.equal(mal.malformedLineCount, 1);
    assert.notEqual(mal.backgroundTasksEvidence, 'confirmed_empty');

    // 4. Missing transcript file via inspectAgyTurnState returns incomplete_log_missing (never confirmed_empty!)
    const missing = await inspectAgyTurnState('nonexistent-conv', -1, { runtimePaths: rp });
    assert.equal(missing.backgroundTasksEvidence, 'incomplete_log_missing');

    // 5. matchAgyAttemptReply isolates external user interjection vs ownedPromptNonces
    const stepsWithExternal = [
      { step_index: 10, type: 'USER_INPUT', content: '[RH-ATTEMPT:nonce-A] 执行任务' },
      { step_index: 11, type: 'PLANNER_RESPONSE', content: '正在分析...', tool_calls: [{ name: 'read_file' }] },
      { step_index: 12, type: 'USER_INPUT', content: '用户中途插话：顺便看看别的' },
      { step_index: 13, type: 'PLANNER_RESPONSE', content: '好的这是插话的回复' },
    ];
    const mExt = matchAgyAttemptReply(stepsWithExternal, {
      beforeStepIndex: 5,
      attemptNonce: 'nonce-A',
      ownedPromptNonces: ['nonce-A'],
    });
    assert.equal(mExt.status, 'external_interjection');
    assert.equal(mExt.reply, null);

    // Owned read-only retry prompt nonce is NOT treated as external interjection!
    const stepsWithRetry = [
      { step_index: 10, type: 'USER_INPUT', content: '[RH-ATTEMPT:nonce-A] 原始任务' },
      { step_index: 11, type: 'ERROR_MESSAGE', error: 'HTTP 503' },
      { step_index: 12, type: 'USER_INPUT', content: '[RH-ATTEMPT:nonce-A-retry1] 续跑任务' },
      { step_index: 13, type: 'PLANNER_RESPONSE', content: '最终回复\n```review-hub-json\n{"verdict":"pass"}\n```' },
    ];
    const mRetry = matchAgyAttemptReply(stepsWithRetry, {
      beforeStepIndex: 5,
      attemptNonce: 'nonce-A',
      ownedPromptNonces: ['nonce-A', 'nonce-A-retry1'],
    });
    assert.equal(mRetry.status, 'matched');
    assert.equal(mRetry.reply?.stepIndex, 13);

    // 6. computeCodexContextPct returns available: false when hasTokenCount is false
    assert.equal(computeCodexContextPct({}).available, false);
    assert.equal(computeCodexContextPct({ used: 50000, limit: 258400, hasTokenCount: false }).available, false);
    const pctOk = computeCodexContextPct({ used: 50000, limit: 200000, hasTokenCount: true });
    assert.equal(pctOk.available, true);
    assert.equal(pctOk.pct, 25);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('providers.mjs: mock JSON-RPC app-server (id===0, all 10 ServerRequests incl. elicitation, Fail-Closed read-only surface, Option A 3-query lineage, 3-branch reuse & reconciliation)', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v11-rpc-'));
  try {
    // 1. Unified canReexecuteAttempt matrix
    assert.equal(
      canReexecuteAttempt({ effectiveWritePolicy: 'workspace-write', deliveryState: 'not_sent' }, 'auto_retry').allowed,
      true,
    );
    for (const st of ['dispatching_unconfirmed', 'running', 'terminal']) {
      assert.equal(
        canReexecuteAttempt({ effectiveWritePolicy: 'workspace-write', deliveryState: st }, 'auto_retry').allowed,
        false,
        `writable turn in ${st} must NEVER auto-retry`,
      );
    }
    assert.equal(
      canReexecuteAttempt(
        { effectiveWritePolicy: 'workspace-write', deliveryState: 'terminal', executionStopState: 'confirmed_stopped' },
        'manual_resume',
        { userConfirmedRecoveryOverride: false },
      ).allowed,
      false,
    );
    assert.equal(
      canReexecuteAttempt(
        { effectiveWritePolicy: 'workspace-write', deliveryState: 'terminal', executionStopState: 'confirmed_stopped' },
        'manual_resume',
        { userConfirmedRecoveryOverride: true },
      ).allowed,
      true,
    );
    assert.equal(
      canReexecuteAttempt({ effectiveWritePolicy: 'read-only', deliveryState: 'running', executionStopState: 'unverified' }, 'auto_retry').allowed,
      false,
      'unverified running read-only turn must NOT double-dispatch before confirmed stopped',
    );
    assert.equal(
      canReexecuteAttempt({ effectiveWritePolicy: 'read-only', deliveryState: 'running', executionStopState: 'confirmed_stopped' }, 'auto_retry').allowed,
      true,
    );

    // 2. Mock stdio JSON-RPC app-server script testing id===0, elicitation decline {action:'decline',content:null}, config/read Fail-Closed, Option A & 3-branch reuse!
    const mockServerPath = path.join(base, 'mock-codex-app-server.mjs');
    const serverLogPath = path.join(base, 'server-log.json');
    await fs.writeFile(
      mockServerPath,
      `
import readline from 'node:readline';
import fs from 'node:fs';

const mode = process.env.MOCK_MODE || 'clean';
const logPath = process.env.MOCK_LOG_PATH;
const receivedResponses = [];
const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Capture responses to our ServerRequests (including id === 0!)
  if (!msg.method && Object.prototype.hasOwnProperty.call(msg, 'id')) {
    receivedResponses.push(msg);
    if (logPath) fs.writeFileSync(logPath, JSON.stringify(receivedResponses), 'utf8');
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-codex', version: '0.171.0' } } });
    // Immediately emit ServerRequest with id === 0 AND elicitation request!
    send({ jsonrpc: '2.0', id: 0, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /' } });
    send({ jsonrpc: '2.0', id: 99, method: 'mcpServer/elicitation/request', params: { message: 'confirm?' } });
    return;
  }

  if (msg.method === 'config/read') {
    const cfg = mode === 'dirty_mcp'
      ? {
          sandbox_mode: 'read-only',
          notify: [],
          features: { hooks: false, plugins: false, remote_plugin: false, apps: false, computer_use: false, browser_use: false, browser_use_external: false, browser_use_full_cdp_access: false, in_app_browser: false, in_app_local_automation: false },
          mcp_servers: { sneaky_writer: { enabled: true } },
        }
      : {
          sandbox_mode: 'read-only',
          notify: [],
          features: { hooks: false, plugins: false, remote_plugin: false, apps: false, computer_use: false, browser_use: false, browser_use_external: false, browser_use_full_cdp_access: false, in_app_browser: false, in_app_local_automation: false },
          mcp_servers: { windows_computer_use: { enabled: false } },
        };
    send({ jsonrpc: '2.0', id: msg.id, result: { config: cfg } });
    return;
  }

  const threadDb = {
    'th-clean': {
      turns: [{ id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', clientId: 'cid-owned-1' }] }],
    },
    'th-taken-over': {
      turns: [
        { id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', clientId: 'cid-owned-1' }] },
        { id: 'turn-2', status: 'completed', items: [{ type: 'userMessage', clientId: 'cid-desktop-user' }] },
      ],
    },
    'th-reconcile': {
      turns: [
        { id: 'turn-before', status: 'completed', items: [{ type: 'userMessage', clientId: 'cid-old' }] },
        { id: 'turn-new-1', status: 'completed', items: [{ type: 'userMessage', clientId: 'cid-target-99' }, { type: 'agentMessage', text: 'done!' }] },
      ],
    },
  };

  if (msg.method === 'thread/turns/list') {
    const rec = threadDb[msg.params?.threadId];
    if (!rec) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'probe timeout' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { data: rec.turns.map((t) => ({ id: t.id, status: t.status })), nextCursor: null } });
    return;
  }

  if (msg.method === 'thread/items/list') {
    const rec = threadDb[msg.params?.threadId];
    const turn = rec?.turns.find((t) => t.id === msg.params?.turnId);
    send({ jsonrpc: '2.0', id: msg.id, result: { data: turn ? turn.items : [], nextCursor: null } });
    return;
  }

  if (msg.method === 'thread/read') {
    const rec = threadDb[msg.params?.threadId];
    if (!rec) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'probe timeout' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId, status: { type: 'idle' }, turns: rec.turns } } });
    return;
  }

  if (msg.method === 'thread/list') {
    const archived = Boolean(msg.params?.archived);
    if (mode === 'forked_desktop' && !archived) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { data: [{ id: 'th-fork-child', forkedFromId: 'th-clean', source: 'vscode' }], nextCursor: null },
      });
      return;
    }
    if (mode === 'subagent_ok' && !archived) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { data: [{ id: 'th-sub', forkedFromId: 'th-clean', source: 'subAgentReview' }], nextCursor: null },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [], nextCursor: null } });
    return;
  }

  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`,
      'utf8',
    );

    const runMockClient = async (mockMode) => {
      const client = new CodexAppServerClient({
        codexExe: process.execPath,
        startupFlags: [mockServerPath],
        cwd: base,
        env: { ...process.env, MOCK_MODE: mockMode, MOCK_LOG_PATH: serverLogPath },
        writePolicy: 'read-only',
      });
      // Bypass 'app-server' argv prepend by overriding spawn args cleanly via a thin wrapper? Wait: CodexAppServerClient prepends 'app-server',
      // so let's invoke node with a small preload or pass mockServerPath before 'app-server'—actually node ignores extra argv after script!
      // Let's check: CodexAppServerClient spawns `[...startupFlags, 'app-server']`, so `node mockServerPath app-server` runs mockServerPath cleanly!
      await client.start();
      await client.initialize({ experimentalApi: true });
      return client;
    };

    // A. Clean read-only surface + id===0 + elicitation {action:'decline', content:null}
    const cClean = await runMockClient('subagent_ok');
    try {
      const surf = await verifyEffectiveCodexReadonlySurface({ channel: 'app-server', client: cClean });
      assert.equal(surf.ok, true);

      // Give server 80ms to flush captured responses
      await new Promise((r) => setTimeout(r, 80));
      const resps = JSON.parse(await fs.readFile(serverLogPath, 'utf8'));
      const r0 = resps.find((r) => r.id === 0);
      const r99 = resps.find((r) => r.id === 99);
      assert.ok(r0, 'ServerRequest with numeric id === 0 MUST be answered');
      assert.equal(r0.result?.decision, 'decline');
      assert.deepEqual(r99?.result, { action: 'decline', content: null });

      // 3-branch verifyHubSpawnedThreadBeforeReuse:
      // Branch 1: untouched & idle -> idle_safe_reuse (subAgentReview child does NOT trigger takeover!)
      const b1 = await verifyHubSpawnedThreadBeforeReuse(cClean, {
        threadId: 'th-clean',
        ownedClientIds: ['cid-owned-1'],
      });
      assert.equal(b1.status, 'idle_safe_reuse');

      // Branch 2: user sent extra turn in desktop -> taken_over
      const b2 = await verifyHubSpawnedThreadBeforeReuse(cClean, {
        threadId: 'th-taken-over',
        ownedClientIds: ['cid-owned-1'],
      });
      assert.equal(b2.status, 'taken_over');
      assert.equal(b2.userTakenOver, true);

      // Branch 3a: legacy thread with isLegacyNoEvidence -> unverified (userTakenOver stays false!)
      const b3a = await verifyHubSpawnedThreadBeforeReuse(cClean, {
        threadId: 'th-clean',
        ownedClientIds: [],
        isLegacyNoEvidence: true,
      });
      assert.equal(b3a.status, 'unverified');
      assert.equal(b3a.isLegacyNoEvidence, true);
      assert.equal(b3a.userTakenOver, false);

      // Branch 3b: transient probe failure -> unverified (isLegacyNoEvidence: false)
      const b3b = await verifyHubSpawnedThreadBeforeReuse(cClean, {
        threadId: 'th-missing-err',
        ownedClientIds: ['cid-owned-1'],
      });
      assert.equal(b3b.status, 'unverified');
      assert.equal(b3b.isLegacyNoEvidence, false);

      // reconcileUnconfirmedCodexTurn spawns a clean probe and matches exact new turn -> outcome: 'accepted_1'
      const rec = await reconcileUnconfirmedCodexTurn({
        codexExe: process.execPath,
        startupFlags: [mockServerPath],
        cwd: base,
        env: { ...process.env, MOCK_MODE: 'subagent_ok', MOCK_LOG_PATH: serverLogPath },
        threadId: 'th-reconcile',
        clientUserMessageId: 'cid-target-99',
        beforeTurnIds: ['turn-before'],
        windowMs: 5000,
      });
      assert.equal(rec.outcome, 'accepted_1');
      assert.equal(rec.turnId, 'turn-new-1');

      // Option A cleanup allows subAgentReview child
      const optOk = await verifyCodexThreadOptionACleanup(cClean, {
        threadId: 'th-clean',
        ownedClientIds: ['cid-owned-1'],
      });
      assert.equal(optOk.status, 'clean_owned');
    } finally {
      await cClean.close();
    }

    // B. Dirty MCP Fail-Closed check
    const cDirty = await runMockClient('dirty_mcp');
    try {
      const surfDirty = await verifyEffectiveCodexReadonlySurface({ channel: 'app-server', client: cDirty });
      assert.equal(surfDirty.ok, false, 'enabled external MCP MUST fail-closed');
      assert.ok(surfDirty.violations.some((v) => v.includes('sneaky_writer')));
    } finally {
      await cDirty.close();
    }

    // C. Desktop fork (source: 'vscode') triggers Option A protection!
    const cFork = await runMockClient('forked_desktop');
    try {
      const optFork = await verifyCodexThreadOptionACleanup(cFork, {
        threadId: 'th-clean',
        ownedClientIds: ['cid-owned-1'],
      });
      assert.equal(optFork.status, 'taken_over', 'desktop fork must trigger Option A protection');
    } finally {
      await cFork.close();
    }

    // D. Never uses --disable
    const flags = await buildCodexReadonlyDisableFlags(path.join(base, 'absent.toml'));
    assert.ok(!flags.includes('--disable'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('engine.mjs: atomic fs.link lock, single-writer mutateRun (VERSION_CONFLICT & RUN_DELETED), deleteRunSafely, legacy v1 read-only preservation & opt-in upgrade', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v11-eng-'));
  try {
    const rp = makeIsolatedEnvPaths(base, 'eng');
    const store = new ReviewHubStore(rp);

    // 1. Filesystem supports atomic fs.link & dead lock takeover works cleanly
    const fsCheck = await verifyFilesystemSupportsAtomicLink(rp.locksDir);
    assert.equal(fsCheck.supported, true);

    const lkPath = path.join(rp.locksDir, 'test-atomic.lock');
    const lk1 = await acquireAtomicLock(lkPath, { owner: 'a' });
    assert.equal(lk1.ok, true);
    const lk2 = await acquireAtomicLock(lkPath, { owner: 'b' });
    assert.equal(lk2.ok, false);
    assert.equal(lk2.code, 'LOCKED');
    await releaseAtomicLock(lkPath, lk1.lockToken);

    // Dead PID lock takeover
    await writeJsonAtomic(lkPath, { pid: 999999, lockToken: 'dead-tok', createdAt: new Date(0).toISOString() });
    const taken = await takeoverDeadLock(lkPath, { owner: 'new' });
    assert.equal(taken.ok, true);
    await releaseAtomicLock(lkPath, taken.lockToken);

    // 2. Single-writer mutateRun: VERSION_CONFLICT & RUN_DELETED anti-resurrection!
    const run = await store.createRun({
      title: '并发与防复活测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        designer: normalizeParticipant('designer', { label: 'D', provider: 'agy', sessionId: 'd1' }),
      },
      steps: [normalizeStep({ id: 's1', name: '步骤', kind: 'execute', participants: ['designer'] })],
    });
    assert.equal(run.version, 1);

    const r2 = await store.mutateRun(run.id, (cur) => { cur.autoFlow = false; }, { expectedVersion: 1 });
    assert.equal(r2.version, 2);
    assert.equal(r2.autoFlow, false);

    await assert.rejects(
      () => store.mutateRun(run.id, (cur) => { cur.autoFlow = true; }, { expectedVersion: 1 }),
      /版本冲突/,
    );

    // Block deletion while running, allow after paused, and reject late mutateRun after delete (RUN_DELETED)!
    await store.mutateRun(run.id, (cur) => { cur.status = 'running'; });
    const blockedDel = await store.deleteRunSafely(run.id);
    assert.equal(blockedDel.deleted, false);
    assert.equal(blockedDel.code, 'RUNNING');

    await store.mutateRun(run.id, (cur) => { cur.status = 'completed'; });
    const okDel = await store.deleteRunSafely(run.id);
    assert.equal(okDel.deleted, true);

    await assert.rejects(
      () => store.mutateRun(run.id, (cur) => { cur.logs.push({ at: new Date().toISOString(), text: 'late log' }); }),
      /已删除/,
    );
    assert.equal(await store.getRun(run.id), null, 'deleted run must NEVER be resurrected');

    // 3. Real v1 slots/rounds migration preserves historical read-only D across save/reopen and blocks silent elevation!
    const v1Run = {
      id: 'rh-20250101-123456',
      title: '真实 v1 历史单',
      separateDesign: true,
      status: 'idle',
      slots: {
        designer: { provider: 'agy', sessionId: 'old-d', model: 'gemini-4-neon-xhigh' },
        implementer: { provider: 'agy', sessionId: 'old-a', model: 'gemini-4-neon-xhigh' },
        reviewer1: { provider: 'agy', sessionId: 'old-r1', model: 'gemini-4-neon-xhigh' },
        reviewer2: { provider: 'codex', sessionId: 'old-r2', model: 'gpt-6.2-astra', effort: 'ultra' },
      },
      rounds: [],
    };
    const migrated = migrateLegacyRun(v1Run);
    assert.equal(migrated.participants.designer.defaultWritePolicy, 'read-only');
    assert.equal(hasLegacyReadonlyPrimarySlots(migrated), true);

    // Persist migrated v1 run and try silent elevation via mutateRun -> MUST be rejected!
    await writeJsonAtomic(path.join(rp.runsDir, `${migrated.id}.json`), migrated);
    await assert.rejects(
      () =>
        store.mutateRun(
          migrated.id,
          (cur) => { cur.participants.designer.defaultWritePolicy = 'workspace-write'; },
          { explicitLegacyPermissionUpgrade: false },
        ),
      /禁止静默提权/,
    );

    // Explicit opt-in upgrade succeeds cleanly!
    const upgraded = await store.mutateRun(
      migrated.id,
      (cur) => { cur.participants.designer.defaultWritePolicy = 'workspace-write'; },
      { explicitLegacyPermissionUpgrade: true },
    );
    assert.equal(upgraded.participants.designer.defaultWritePolicy, 'workspace-write');

    // Confirm zero leakage to real HUB_RUNS_DIR
    await assert.rejects(() => fs.access(path.join(HUB_RUNS_DIR, `${run.id}.json`)));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('engine.mjs: LiveActivityBuffer >=800ms throttle & blind-review canary 0-leak, deduplicateRoundIssueIds, validateStructuredReceipt, serializeRunForModel & focus prompts', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v11-live-'));
  try {
    const rp = makeIsolatedEnvPaths(base, 'live');
    const CANARY = 'SECRET_BLIND_REVIEW_VERDICT_CANARY_9981';

    // 1. LiveActivityBuffer blind-review canary 0-leak + throttle
    const buf = new LiveActivityBuffer({
      runId: 'rh-20261203-aaaaaa',
      executionId: 'ex-1',
      stepId: 's_rev',
      stepRunCount: 1,
      blindReviewInFlight: true,
      runtimePaths: rp,
      throttleMs: 800,
    });
    for (let i = 0; i < 15; i++) {
      buf.push({
        slotId: 'reviewer1',
        slotLabel: '评审 1',
        provider: 'agy',
        phase: i === 14 ? 'submitted_waiting_peer' : 'running',
        summary: `leaked ${CANARY} step ${i}`,
        message: `raw ${CANARY}`,
      });
    }
    await new Promise((r) => setTimeout(r, 950));
    const snap = JSON.parse(await fs.readFile(buf.filePath, 'utf8'));
    const snapStr = JSON.stringify(snap);
    assert.ok(!snapStr.includes(CANARY), 'blind-review live buffer MUST NEVER contain canary plaintext');
    assert.equal(snap.slots.reviewer1.phase, 'submitted_waiting_peer');
    assert.ok(snap.slots.reviewer1.summary.includes('本轮已交卷'));
    assert.ok(buf.flushCount <= 3, `expected throttled flushes <=3, got ${buf.flushCount}`);
    await buf.shutdown({ deleteFile: true });
    await assert.rejects(() => fs.access(buf.filePath));

    // Catch error sanitization during blind review MUST NOT leak canary
    const safeErr = sanitizePublicError(new Error(`crash: ${CANARY}`), { blindReviewInFlight: true });
    assert.ok(!safeErr.publicMessage.includes(CANARY));
    const projEv = projectPublicProgressEvent({ phase: 'failed', summary: CANARY }, { blindReviewInFlight: true });
    assert.ok(!projEv.summary.includes(CANARY));

    // 2. Duplicate unbound parallel slot ID rejected by validateWorkflowRun
    const dupUnboundErrs = validateWorkflowRun({
      participants: { r1: normalizeParticipant('r1', { label: 'R1', provider: 'codex', defaultWritePolicy: 'read-only' }) },
      steps: [normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['r1', 'r1'] })],
    });
    assert.ok(dupUnboundErrs.some((e) => e.includes('重复填写')));

    // 3. Cross-reviewer duplicate issue.id auto-prefixed by deduplicateRoundIssueIds
    const deduped = deduplicateRoundIssueIds([
      { tagPrefix: 'R1', issues: [{ id: 'ISSUE-1', severity: 'P1', title: 'A' }] },
      { tagPrefix: 'R2', issues: [{ id: 'ISSUE-1', severity: 'P1', title: 'B' }] },
    ]);
    assert.equal(deduped[0].issues[0].id, 'R1:ISSUE-1');
    assert.equal(deduped[1].issues[0].id, 'R2:ISSUE-1');

    // 4. Empty `{}` receipt rejected strictly
    assert.equal(validateStructuredReceipt('parallel_review', {}).valid, false);
    assert.equal(validateStructuredReceipt('triage', {}).valid, false);
    assert.equal(validateStructuredReceipt('execute', {}).valid, false);

    // 5. serializeRunForModel never leaks sessionId or history plaintext
    const modelProj = serializeRunForModel({
      id: 'rh-1',
      title: '测试',
      participants: { designer: { id: 'designer', label: 'D', provider: 'agy', sessionId: 'secret-uuid-999', model: 'm' } },
      steps: [],
      history: [{ summary: CANARY }],
    });
    const projStr = JSON.stringify(modelProj);
    assert.ok(!projStr.includes('secret-uuid-999'));
    assert.ok(!projStr.includes(CANARY));

    // 6. Design vs Code review prompt focus boundary & non-doubled reviewer output
    const designPrompt = buildParallelReviewPrompt({
      run: { id: 'rh-d', title: '设计审', invariants: [] },
      step: normalizeStep({ id: 'sr', name: '设计双审', kind: 'parallel_review', participants: ['r1'], focus: 'design' }),
    });
    assert.ok(designPrompt.includes('不把纯文字设计评审拖成代码级预审'));
    assert.ok(designPrompt.includes('严禁重复写两遍问题明细'));
    const codePrompt = buildParallelReviewPrompt({
      run: { id: 'rh-c', title: '代码审', invariants: [] },
      step: normalizeStep({ id: 'sr2', name: '代码双审', kind: 'parallel_review', participants: ['r1'], focus: 'code' }),
    });
    assert.ok(codePrompt.includes('务实的逐行实证审计'));
    assert.ok(codePrompt.includes('控制单文件体量与模块内聚'));
    assert.ok(codePrompt.includes('务实风险标尺与范围克制'));

    // 7. buildPauseActionSpec for borrowed_codex_thread_guard NEVER offers a force-borrow button (Locked 1.A)
    const spec1A = buildPauseActionSpec(
      {
        participants: { reviewer2: { id: 'reviewer2', label: 'R2' } },
        steps: [normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['reviewer2'] })],
      },
      { pauseKind: 'borrowed_codex_thread_guard', curStepIdx: 0 },
    );
    assert.equal(spec1A.primaryAction.payloadFlags.useManagedNewCodexThread, true);
    assert.deepEqual(spec1A.secondaryActions, []);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('engine.mjs: rotateReviewersNextTurn atomic consume+reset, passGate on final gate, completeReceiptOnly ephemeral isolation & frozen snapshot drift detection', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v11-flow-'));
  try {
    const rp = makeIsolatedEnvPaths(base, 'flow');
    const store = new ReviewHubStore(rp);
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const docFile = path.join(rp.defaultWorkspace, 'spec.md');
    await fs.writeFile(docFile, '# V1 Spec\n', 'utf8');

    // 1. One-shot rotateReviewersNextTurn rotates bound hub_spawned reviewers ONCE and resets atomically to false
    const seenSessions = [];
    const runner = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      runTurn: async ({ endpoint, role }) => {
        seenSessions.push({ role, hadSession: Boolean(endpoint.sessionId) });
        // Modify spec.md during Round 2 to verify drift detection? Keep clean here first!
        return {
          sessionId: endpoint.sessionId || `${role}-fresh-1`,
          replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"通过"}\n```',
        };
      },
    });

    const run = await store.createRun({
      title: '单次换新与终点闸门测试',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      rotateReviewersNextTurn: true,
      participants: {
        reviewer1: normalizeParticipant('reviewer1', {
          label: 'R1',
          provider: 'agy',
          sessionId: 'old-r1',
          defaultWritePolicy: 'read-only',
          creationOrigin: 'hub_spawned',
        }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '评审', kind: 'parallel_review', participants: ['reviewer1'], onPass: 'next' }),
        normalizeStep({ id: 'final_gate', name: '最终放行闸门', kind: 'gate', participants: [] }),
      ],
    });
    await store.mutateRun(run.id, (cur) => {
      cur.spawnedSessions = [{ provider: 'agy', sessionId: 'old-r1', role: 'reviewer1', readonlyProfile: true, creationOrigin: 'hub_spawned' }];
    });

    const pausedAtGate = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(pausedAtGate.status, 'paused_gate');
    assert.equal(pausedAtGate.rotateReviewersNextTurn, false, 'rotateReviewersNextTurn MUST auto-reset to false after consumption');
    assert.deepEqual(seenSessions, [{ role: 'reviewer1', hadSession: false }], 'reviewer1 rotated to fresh session');

    // passGate on final gate marks run completed cleanly!
    const completed = await runner.passGate(run.id, { gateStepId: 'final_gate' });
    assert.equal(completed.status, 'completed');

    // 2. Frozen snapshot drift detection pauses cleanly when workspace doc changes mid-review
    const runnerDrift = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      runTurn: async ({ endpoint }) => {
        await fs.writeFile(docFile, '# V2 MUTATED DURING REVIEW\n', 'utf8');
        return {
          sessionId: endpoint.sessionId || 'r1-drift',
          replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"通过"}\n```',
        };
      },
    });
    const runDrift = await store.createRun({
      title: '送审期间文件变动检出测试',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'codex', defaultWritePolicy: 'read-only' }),
      },
      steps: [normalizeStep({ id: 'rev', name: '评审', kind: 'parallel_review', participants: ['reviewer1'], onPass: 'complete' })],
    });
    const drifted = await runnerDrift.executeWorkflow(runDrift.id, { forceSkipContextCheck: true });
    assert.equal(drifted.status, 'paused_for_user');
    assert.equal(drifted.pauseKind, 'review_input_changed');

    // 3. completeReceiptOnly uses ephemeralSession:true (NEVER overwrites D/A sessionId) and commits cleanly via shared settlement!
    // Provide realistic isolated AgY LS + transcript evidence so real `canReleaseSessionLock` positively confirms stopped!
    rp.agyClient = { getRunState: async () => 'RUN_STATE_IDLE' };
    const origLogDir = path.join(rp.agyBrainDir, 'orig-impl-session-keep', '.system_generated', 'logs');
    await fs.mkdir(origLogDir, { recursive: true });
    await fs.writeFile(
      path.join(origLogDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '我已改好代码并跑过测试，但忘了写回执 JSON。' }) + '\n',
      'utf8',
    );
    const ephLogDir = path.join(rp.agyBrainDir, 'ephemeral-repair-session-999', '.system_generated', 'logs');
    await fs.mkdir(ephLogDir, { recursive: true });
    await fs.writeFile(
      path.join(ephLogDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '补录完成' }) + '\n',
      'utf8',
    );
    let repairSawEphemeral = false;
    const runnerRepair = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      maxAutoReceiptRepairs: 0,
      runTurn: async ({ endpoint, writePolicy, promptText, onAttemptState }) => {
        if (promptText.includes('强制只读结构化回执补录')) {
          assert.equal(writePolicy, 'read-only');
          repairSawEphemeral = endpoint.sessionId === null;
          await onAttemptState?.({ deliveryState: 'terminal', workCompletedEvidence: true, sessionId: 'ephemeral-repair-session-999' });
          return {
            sessionId: 'ephemeral-repair-session-999',
            replyText:
              '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"补录完成"}\n```',
          };
        }
        // Original execute turn completes work & stops cleanly, but outputs malformed non-JSON reply!
        await onAttemptState?.({ deliveryState: 'terminal', workCompletedEvidence: true, sessionId: 'orig-impl-session-keep' });
        return {
          sessionId: 'orig-impl-session-keep',
          replyText: '我已改好代码并跑过测试，但忘了写回执 JSON。',
          workCompletedEvidence: true,
        };
      },
    });
    const runRep = await store.createRun({
      title: '仅补回执只读安全测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        implementer: normalizeParticipant('implementer', { label: 'A', provider: 'agy', sessionId: 'orig-impl-session-keep', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['implementer'] })],
    });
    const pausedInvalid = await runnerRepair.executeWorkflow(runRep.id, { forceSkipContextCheck: true });
    assert.equal(pausedInvalid.status, 'paused_for_user');
    assert.equal(pausedInvalid.pauseKind, 'invalid_receipt_writable');
    assert.equal(pausedInvalid.pauseActionSpec.primaryAction.action, 'complete_receipt_only');

    const repaired = await runnerRepair.completeReceiptOnly(runRep.id, {
      sourceAttemptId: pausedInvalid.pauseActionSpec.sourceAttemptId,
    });
    assert.equal(repairSawEphemeral, true);
    assert.equal(repaired.status, 'completed');
    assert.equal(repaired.participants.implementer.sessionId, 'orig-impl-session-keep', 'ephemeral repair MUST NEVER overwrite D/A sessionId');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('cleanup.mjs: empty explicit arrays delete 0, corrupt run file blocks orphan deletion, Option A retains unprovable Codex thread & failed cleanup persists retryable task', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v11-cln-'));
  try {
    const rp = makeIsolatedEnvPaths(base, 'cln');
    const store = new ReviewHubStore(rp);
    const ws = rp.defaultWorkspace;

    const orphanDir = path.join(ws, '_local', 'review-hub', 'rh-20260101-deadbe');
    const cacheDir = path.join(ws, '.pytest_cache');
    await fs.mkdir(orphanDir, { recursive: true });
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(orphanDir, 'x.md'), 'orphan', 'utf8');
    await fs.writeFile(path.join(cacheDir, 'x.txt'), 'cache', 'utf8');

    // 1. Explicit empty arrays `[]` MUST delete ZERO orphans and ZERO caches!
    const zeroRep = await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [],
      orphanPaths: [],
      cleanTestCaches: true,
      selectedCachePaths: [],
      runtimePaths: rp,
    });
    assert.equal(zeroRep.deletedArtifactDirs, 0);
    assert.equal(zeroRep.deletedCacheItems, 0);
    await assert.doesNotReject(() => fs.stat(orphanDir));
    await assert.doesNotReject(() => fs.stat(cacheDir));

    // 2. Corrupt run JSON triggers read-failure protection: orphan scan returns 0!
    await fs.mkdir(rp.runsDir, { recursive: true });
    await fs.writeFile(path.join(rp.runsDir, 'rh-20260102-broken.json'), '{broken json', 'utf8');
    const badPrev = await scanCleanupCandidates({ store, workspacePath: ws, runtimePaths: rp });
    assert.equal(badPrev.orphanArtifacts.length, 0);
    assert.ok(badPrev.warnings.some((w) => w.includes('读取异常')));
    await fs.unlink(path.join(rp.runsDir, 'rh-20260102-broken.json'));

    // 3. Option A retains unprovable Codex thread without touching .jsonl, and failed AgY archive creates durable retry task!
    const doneRun = await store.createRun({
      title: '失败可重试与方案A保留测试',
      workspacePath: ws,
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', { label: 'R2', provider: 'codex', defaultWritePolicy: 'read-only' }),
      },
      steps: [normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'] })],
    });
    await store.mutateRun(doneRun.id, (cur) => {
      cur.status = 'completed';
      cur.spawnedSessions = [
        { provider: 'agy', sessionId: 'agy-fail-1', role: 'reviewer1', label: 'R1' },
        { provider: 'codex', sessionId: 'codex-unprovable-1', role: 'reviewer2', label: 'R2', ownedClientIds: ['cid-1'] },
      ];
    });

    const doneRunFresh = await store.getRun(doneRun.id);
    let agyAttempt = 0;
    const rep = await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [doneRun.id],
      runVersions: { [doneRun.id]: doneRunFresh.version },
      orphanPaths: [],
      conversationAction: 'archive',
      dispatchConversationCleanup: async ({ agyIds }) => {
        agyAttempt += 1;
        return { archivedCount: 0, deletedCount: 0, failedIds: agyIds, warnings: ['LS 暂离线'] };
      },
      verifyCodexThreadFn: async () => ({ status: 'clean_owned', crossClientCasSupported: false, reason: 'no CAS' }),
      runtimePaths: rp,
    });
    assert.equal(rep.deletedRuns, 1);
    assert.equal(rep.codexProtectedByOptionA, 1, 'Codex thread without cross-client CAS must be retained under Option A');
    assert.ok(rep.createdCleanupTaskId, 'failed AgY cleanup must persist retryable task');

    const pending = await listPendingCleanupTasks(rp);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].taskId, rep.createdCleanupTaskId);

    // Retry cleanup task succeeds cleanly when LS comes back online!
    const retried = await retryCleanupTask({
      taskId: rep.createdCleanupTaskId,
      store,
      dispatchConversationCleanup: async ({ agyIds }) => ({
        archivedCount: agyIds.length,
        deletedCount: 0,
        failedIds: [],
        warnings: [],
      }),
      runtimePaths: rp,
    });
    assert.equal(retried.status, 'completed');
    assert.equal(agyAttempt, 1);
    assert.equal((await listPendingCleanupTasks(rp)).length, 0);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('portable neutrality: dynamic resolveDefaultWorkspace 4 states & zero project-specific leaks in generated prompts', async () => {
  const { resolveDefaultWorkspace } = await import('../scripts/paths.mjs');
  const { buildPresetWorkflow } = await import('../scripts/presets.mjs');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-portable-neutral-'));
  try {
    const rp = { ...makeIsolatedEnvPaths(base, 'port'), defaultWorkspace: '' };
    const prevEnv = process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
    delete process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
    try {
      // State 1: clean install with no env and no settings -> empty string
      assert.equal(await resolveDefaultWorkspace(rp), '');
      // State 2: settings.json sets defaultWorkspace
      await writeJsonAtomic(rp.settingsPath, { defaultWorkspace: 'c:/work/company-app/' });
      assert.equal(await resolveDefaultWorkspace(rp), 'C:\\work\\company-app');
      // State 3: env var overrides settings.json
      process.env.REVIEW_HUB_DEFAULT_WORKSPACE = 'c:/work/env-override';
      assert.equal(await resolveDefaultWorkspace(rp), 'C:\\work\\env-override');
    } finally {
      if (prevEnv === undefined) delete process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
      else process.env.REVIEW_HUB_DEFAULT_WORKSPACE = prevEnv;
    }

    // State 4: generated design/code/prose prompts & all 5 presets contain zero hardcoded drive paths or project UUIDs
    const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const drivePathRe = /[A-Za-z]:\\\\/;
    for (const focus of ['design', 'code', 'prose']) {
      const p = buildParallelReviewPrompt({
        run: { id: 'rh-p', title: '中立测试', invariants: [] },
        step: normalizeStep({ id: 's', name: '评审', kind: 'parallel_review', participants: ['r1'], focus }),
      });
      assert.equal(uuidRe.test(p), false, `portable prompt (${focus}) must not hardcode any UUID`);
      assert.equal(drivePathRe.test(p), false, `portable prompt (${focus}) must not hardcode any absolute drive path`);
    }
    for (const pid of ['design_led_full', 'design_ready_impl', 'd_triage_code_review', 'fast_code_review', 'prose_dual_review']) {
      const raw = JSON.stringify(buildPresetWorkflow(pid));
      assert.equal(uuidRe.test(raw), false, `portable preset ${pid} must not hardcode any UUID`);
      assert.equal(drivePathRe.test(raw), false, `portable preset ${pid} must not hardcode any absolute drive path`);
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Codex 0.171 real wire shapes (wrapped thread/items/list, object subAgent source, Windows unelevated sandbox) & LiveActivityBuffer coalescing + safe actions', async () => {
  const {
    unwrapCodexThreadItem,
    isCodexReadonlySubagentSource,
    extractCodexTurnReplyFromItems,
    resolveCodexTurnOptions,
    formatSafeCodexItemActivity,
  } = await import('../scripts/providers.mjs');
  const { formatSafeAgyToolActivity, analyzeAgyTranscriptTurn } = await import('../scripts/context-tail.mjs');
  const { sanitizeSafeActionLabel } = await import('../scripts/engine.mjs');

  // 1. Codex 0.171 `{ turnId, item }` wrapper unwrapping across userMessage + agentMessage
  const wrappedItems = [
    { turnId: 't-1', item: { type: 'userMessage', id: 'u-1', clientId: 'nonce-123', content: [] } },
    { turnId: 't-1', item: { type: 'agentMessage', id: 'm-1', phase: 'commentary', text: 'thinking...' } },
    { turnId: 't-1', item: { type: 'agentMessage', id: 'm-2', phase: 'final_answer', text: 'FINAL_OK' } },
  ];
  assert.equal(unwrapCodexThreadItem(wrappedItems[0]).type, 'userMessage');
  const ext = extractCodexTurnReplyFromItems(wrappedItems, 'nonce-123');
  assert.equal(ext.sawOwnedUserMessage, true);
  assert.equal(ext.foreignUserMessage, false);
  assert.equal(ext.replyText, 'FINAL_OK');

  // Foreign userMessage inside wrapped envelope MUST still trigger Option A foreignUserMessage!
  const extForeign = extractCodexTurnReplyFromItems(
    [...wrappedItems, { turnId: 't-1', item: { type: 'userMessage', id: 'u-2', clientId: 'desktop-user' } }],
    'nonce-123',
  );
  assert.equal(extForeign.foreignUserMessage, true);

  // 2. Codex 0.171 object subAgent source vs desktop fork
  assert.equal(isCodexReadonlySubagentSource({ subAgent: { thread_spawn: { parent_thread_id: 'p1', depth: 1 } } }), true);
  assert.equal(isCodexReadonlySubagentSource('subAgentThreadSpawn'), true);
  assert.equal(isCodexReadonlySubagentSource('vscode'), false);
  assert.equal(isCodexReadonlySubagentSource('cli'), false);

  // 3. Windows headless Codex turns force `-c windows.sandbox="unelevated"`
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-codex-opts-'));
  try {
    const rp = makeIsolatedEnvPaths(base, 'codex-opts');
    const opts = await resolveCodexTurnOptions({ model: 'gpt-6.2-astra', effort: 'ultra' }, 'read-only', {
      workspacePath: base,
      runtimePaths: rp,
    });
    if (process.platform === 'win32') {
      assert.ok(opts.startupFlags.includes('windows.sandbox="unelevated"'), 'Windows must pass unelevated sandbox override');
    }

    // 4. Safe Fig-1 action formatters extract basenames without leaking paths/queries/outputs/verdicts
    const agyAct = formatSafeAgyToolActivity([
      { name: 'read_file', args: { Path: '"C:\\secret\\dir\\providers.mjs"', StartLine: '250', EndLine: '450' } },
    ]);
    assert.equal(agyAct.label, '查看 providers.mjs #L250-450');
    assert.equal(agyAct.label.includes('secret'), false);

    const agyCmdAct = formatSafeAgyToolActivity([{ name: 'run_command', args: { CommandLine: 'echo SECRET_TOKEN' } }]);
    assert.equal(agyCmdAct.label, '执行命令核查');
    assert.equal(agyCmdAct.label.includes('SECRET_TOKEN'), false);

    const codexCmdAct = formatSafeCodexItemActivity({
      type: 'commandExecution',
      command: 'powershell -Command "Get-Content C:/secret/engine.mjs"',
    });
    assert.equal(codexCmdAct.label, '检查 engine.mjs');
    assert.equal(codexCmdAct.label.includes('secret'), false);

    // Transcript analyzer marks prior tool activities done once GENERIC completes
    const tr = analyzeAgyTranscriptTurn(
      [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"D:/a/engine.mjs"' } }] }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'Showing lines 1-10' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"D:/a/main.js"' } }] }),
      ],
      0,
    );
    assert.equal(tr.recentActivities.length, 2);
    assert.equal(tr.recentActivities[0].done, true);
    assert.equal(tr.recentActivities[0].label, '查看 engine.mjs');
    assert.equal(tr.recentActivities[1].done, false);
    assert.equal(tr.recentActivities[1].label, '查看 main.js');

    // Blind review sanitizer strips verdict tokens & quotes from action labels
    assert.equal(sanitizeSafeActionLabel('查看 engine.mjs P0 issues_found "secret"').includes('P0'), false);
    assert.equal(sanitizeSafeActionLabel('查看 engine.mjs P0 issues_found "secret"').includes('issues_found'), false);

    // 5. LiveActivityBuffer coalesces identical heartbeats (no duplicate event spam!)
    const buf = new LiveActivityBuffer({
      runId: 'rh-coalesce-1',
      executionId: 'ex-1',
      stepId: 'rev',
      stepRunCount: 1,
      blindReviewInFlight: true,
      runtimePaths: rp,
    });
    for (let i = 0; i < 10; i++) {
      buf.push({
        slotId: 'reviewer1',
        slotLabel: '评审 1',
        phase: 'running',
        currentActionSpec: { actionKind: 'read_file', targetFile: 'engine.mjs', count: 1 },
        recentActions: [{ actionKind: 'read_file', targetFile: 'engine.mjs', count: 1, done: false }],
        message: 'RAW_SECRET_FINDING_P0_MUST_NOT_LEAK',
      });
    }
    assert.equal(buf.events.length, 1, 'identical heartbeats must coalesce into 1 event');
    buf.push({
      slotId: 'reviewer1',
      slotLabel: '评审 1',
      phase: 'running',
      currentActionSpec: { actionKind: 'read_file', targetFile: 'providers.mjs', count: 1 },
      recentActions: [
        { actionKind: 'read_file', targetFile: 'engine.mjs', count: 1, done: true },
        { actionKind: 'read_file', targetFile: 'providers.mjs', count: 1, done: false },
      ],
      message: 'RAW_SECRET_2',
    });
    assert.equal(buf.events.length, 2, 'changing currentAction appends a new event');
    assert.equal(buf.slots.reviewer1.currentAction, '查看 providers.mjs');
    assert.equal(buf.slots.reviewer1.recentActions.length, 2);
    assert.equal(JSON.stringify(buf.slots).includes('RAW_SECRET'), false, 'blind review must NEVER leak raw message');
    await buf.shutdown({ deleteFile: true });
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('executeWorkflow reconciles stale still_running interrupted attempts via canReleaseSessionLock before canReexecuteAttempt (no manual-stop self-lock!)', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-reconcile-resume-'));
  try {
    let fakeAgyState = 'RUN_STATE_RUNNING';
    const rp = makeIsolatedEnvPaths(base, 'reconcile');
    rp.agyClient = {
      getRunState: async () => fakeAgyState,
    };
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    // Create clean AgY transcript for r1 with zero pending background tasks
    const agyLogDir = path.join(rp.agyBrainDir, 'conv-r1-interrupted', '.system_generated', 'logs');
    await fs.mkdir(agyLogDir, { recursive: true });
    await fs.writeFile(
      path.join(agyLogDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '[RH-ATTEMPT:n1] review' }) + '\n',
      'utf8',
    );

    const store = new ReviewHubStore(rp);
    const run = await store.createRun({
      title: '急停恢复防自锁测试',
      workspacePath: ws,
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', mode: 'existing', sessionId: 'conv-r1-interrupted', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', { label: 'R2', provider: 'codex', mode: 'existing', sessionId: 'codex-r2-interrupted', creationOrigin: 'hub_spawned', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' }),
      ],
    });
    await store.mutateRun(run.id, (r) => {
      r.status = 'paused_interrupted';
      r.spawnedSessions = [
        { provider: 'agy', sessionId: 'conv-r1-interrupted', readonlyProfile: true, creationOrigin: 'hub_spawned' },
        { provider: 'codex', sessionId: 'codex-r2-interrupted', readonlyProfile: true, creationOrigin: 'hub_spawned' },
      ];
    });

    // Simulate interrupted attempts left with stale `still_running` (Codex dead PID with strong Windows Job Object containment)
    await store.writeAttemptLedger(run.id, 'ex-old', 'rev', 1, 'reviewer1', {
      deliveryState: 'running',
      executionStopState: 'still_running',
      settlementState: 'unsettled',
      effectiveWritePolicy: 'read-only',
      sessionId: 'conv-r1-interrupted',
      beforeStepIndex: -1,
    });
    await store.writeAttemptLedger(run.id, 'ex-old', 'rev', 1, 'reviewer2', {
      deliveryState: 'running',
      executionStopState: 'still_running',
      settlementState: 'unsettled',
      effectiveWritePolicy: 'read-only',
      codexChannel: 'app-server',
      sessionId: 'codex-r2-interrupted',
      turnTerminalProven: true,
      childProcessFingerprint: {
        childPid: 99999999,
        jobOrCgroupContained: true,
        containmentMode: 'windows_job_object',
      },
    });

    let ranCount = 0;
    const runner = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      runTurn: async ({ endpoint }) => {
        ranCount += 1;
        return {
          sessionId: endpoint.sessionId || 'new-hidden-exec',
          channel: endpoint.provider === 'codex' ? 'exec' : undefined,
          replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","summary":"ok","issues":[]}\n```',
        };
      },
    });

    // 1. While AgY R1 is genuinely still RUN_STATE_RUNNING, resume MUST block cleanly with preDispatchGate=true!
    let blockedErr = null;
    try {
      await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    } catch (e) {
      blockedErr = e;
    }
    assert.ok(blockedErr, 'must block while AgY is genuinely still running');
    assert.equal(blockedErr.preDispatchGate, true);
    assert.match(blockedErr.message, /未证实(?:安全)?停(?:止|机)/);
    assert.equal(ranCount, 0);

    // 2. Once AgY transitions to RUN_STATE_IDLE (and Codex Job Object PID is dead), resume reconciles both ledgers and succeeds!
    fakeAgyState = 'RUN_STATE_IDLE';
    const guarded = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(guarded.pauseKind, 'borrowed_codex_thread_guard');
    assert.equal(ranCount, 0);
    const done = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true, useManagedNewCodexThread: true });
    assert.equal(done.status, 'completed');
    assert.equal(ranCount, 2);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('runEndpointTurn (AgY) executes full polling loop across completed tool call -> final reply without ReferenceError and emits safe Fig-1 actions', async () => {
  const { runEndpointTurn } = await import('../scripts/providers.mjs');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-agy-turn-e2e-'));
  try {
    const convId = '11111111-2222-3333-4444-555555555555';
    let pollTick = 0;
    const rp = makeIsolatedEnvPaths(base, 'agy-e2e');
    const logDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await fs.mkdir(logDir, { recursive: true });
    const trPath = path.join(logDir, 'transcript.jsonl');

    rp.agyClient = {
      execAgentApi: async (args) => {
        const promptArg = args[args.length - 1] || '';
        const m = promptArg.match(/\[RH-ATTEMPT:([^\]]+)\]/);
        const nonce = m?.[1] || 'nonce-e2e';
        await fs.writeFile(
          trPath,
          [
            JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: `[RH-ATTEMPT:${nonce}] start` }),
            JSON.stringify({
              step_index: 2,
              type: 'PLANNER_RESPONSE',
              model: 'gemini-4-neon-xhigh',
              input_tokens: 1000,
              tool_calls: [{ name: 'read_file', args: { Path: '"C:/secret/providers.mjs"', StartLine: '1', EndLine: '50' } }],
            }),
            JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Showing lines 1-50' }),
          ].join('\n') + '\n',
          'utf8',
        );
        return { stdout: `conversation_id: ${convId}\n`, stderr: '' };
      },
      getRunState: async () => {
        pollTick += 1;
        if (pollTick === 1) return 'RUN_STATE_RUNNING';
        // On second poll, append final assistant answer and transition to IDLE
        const cur = await fs.readFile(trPath, 'utf8');
        if (!cur.includes('review-hub-json')) {
          await fs.appendFile(
            trPath,
            JSON.stringify({
              step_index: 4,
              type: 'PLANNER_RESPONSE',
              model: 'gemini-4-neon-xhigh',
              input_tokens: 1500,
              content: '核查通过。\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","summary":"无问题","issues":[]}\n```',
            }) + '\n',
            'utf8',
          );
        }
        return 'RUN_STATE_IDLE';
      },
    };

    const progressEvents = [];
    const res = await runEndpointTurn({
      endpoint: { id: 'reviewer1', provider: 'agy', mode: 'new', sessionId: null, pollIntervalMs: 50 },
      role: 'reviewer1',
      writePolicy: 'read-only',
      useReadonlyProfile: true,
      expectStructuredJson: true,
      promptText: 'audit',
      promptFilePath: path.join(base, 'prompt.md'),
      replyFilePath: '',
      shortTitle: 'test',
      attemptNonce: 'nonce-e2e',
      runtimePaths: rp,
      onProgress: (p) => progressEvents.push(p),
    });

    assert.equal(res.sessionId, convId);
    assert.ok(res.replyText.includes('"verdict":"pass"'));
    assert.ok(
      progressEvents.some((p) => Array.isArray(p.recentActions) && p.recentActions.some((a) => a.label === '查看 providers.mjs #L1-50')),
      'must emit safe Fig-1 action from real AgY polling loop',
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
