import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths } from '../scripts/paths.mjs';
import {
  normalizeCodexRateLimitsPayload,
  readLatestCodexSessionRateLimits,
  createCodexQuotaMonitor,
} from '../scripts/codex-quota.mjs';
import {
  formatCodexQuotaView,
  buildInitialUiState,
  acceptHubState,
} from '../ui-src/ui-logic.mjs';

test('Codex quota normalizer parses app-server & jsonl shapes, computes health, and strips accountId UUIDs', () => {
  const secretUuid = 'e109957e-ba1c-4937-a60d-7209469f1bbc';
  const appServerRaw = {
    ordinaryUsageAllowed: true,
    accountId: secretUuid,
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 19, windowDurationMins: 10080, resetsAt: 1797670907 },
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '384.0995800000' },
      spendControlReached: false,
      planType: 'pro',
    },
  };
  const normLive = normalizeCodexRateLimitsPayload(appServerRaw, {
    source: 'app-server',
    fetchedAtMs: 1797155926000,
  });
  assert.equal(normLive.available, true);
  assert.equal(normLive.source, 'app-server');
  assert.equal(normLive.planType, 'pro');
  assert.equal(normLive.health, 'healthy');
  assert.equal(normLive.primary.usedPercent, 19);
  assert.equal(normLive.primary.remainingPercent, 81);
  assert.equal(normLive.primary.windowDurationMins, 10080);
  assert.equal(normLive.primary.resetsAtMs, 1797670907000);
  assert.equal(normLive.credits.balance, '384.10');
  assert.ok(!JSON.stringify(normLive).includes(secretUuid), 'MUST strip accountId UUID from public quota payload');

  // Snake-case session jsonl payload + warning/critical thresholds
  const jsonlRaw = {
    timestamp: '2026-12-13T03:36:23.933Z',
    payload: {
      rate_limits: {
        primary: { used_percent: 42, window_minutes: 10080, resets_at: 1797670907 },
        secondary: { used_percent: 82.5, window_minutes: 300, resets_at: 1797170000 },
        credits: { has_credits: false, unlimited: false, balance: null },
        plan_type: 'plus',
      },
    },
  };
  const normJsonl = normalizeCodexRateLimitsPayload(jsonlRaw, { source: 'session_jsonl' });
  assert.equal(normJsonl.health, 'warning');
  assert.equal(normJsonl.secondary.usedPercent, 82.5);
  assert.equal(normJsonl.secondary.remainingPercent, 17.5);
  assert.equal(normJsonl.secondary.windowDurationMins, 300);

  const crit = normalizeCodexRateLimitsPayload({
    ordinaryUsageAllowed: false,
    rateLimits: {
      primary: { usedPercent: 95, windowDurationMins: 10080, resetsAt: 1797670907 },
      spendControlReached: true,
    },
  });
  assert.equal(crit.health, 'critical');
});

test('Codex quota monitor: isolated jsonl fallback, non-blocking cache, forceRefresh dedup, and graceful error fallback', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-codex-quota-'));
  try {
    const rp = createRuntimePaths({ baseDir: base, isolated: true });
    const dayDir = path.join(rp.codexSessionsDir, '2026', '12', '13');
    await fs.mkdir(dayDir, { recursive: true });
    const jsonlPath = path.join(dayDir, 'rollout-sample.jsonl');
    await fs.writeFile(
      jsonlPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'sess-1' } }),
        JSON.stringify({
          timestamp: '2026-12-13T03:36:23.933Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              primary: { used_percent: 14, window_minutes: 10080, resets_at: 1797670907 },
              plan_type: 'pro',
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 1. Standalone jsonl tail reader
    const snap = await readLatestCodexSessionRateLimits(rp);
    assert.equal(snap.available, true);
    assert.equal(snap.source, 'session_jsonl');
    assert.equal(snap.primary.usedPercent, 14);

    // 2. Monitor without liveFetcher in isolated mode NEVER spawns real codex.exe
    const isoMonitor = createCodexQuotaMonitor({ runtimePaths: rp });
    const isoRes = await isoMonitor.getQuota({ codexExe: 'nonexistent-codex.exe', forceRefresh: true });
    assert.equal(isoRes.available, true);
    assert.equal(isoRes.source, 'session_jsonl');
    assert.equal(isoRes.primary.usedPercent, 14);

    // 3. Monitor with injected liveFetcher: non-blocking cold start -> cached live -> forceRefresh -> error fallback
    let fetchCalls = 0;
    let shouldFail = false;
    let resolvePending = null;
    const liveMonitor = createCodexQuotaMonitor({
      runtimePaths: rp,
      ttlMs: 60_000,
      errorBackoffMs: 1000,
      liveFetcher: async () => {
        fetchCalls += 1;
        if (resolvePending) {
          await new Promise((r) => {
            const orig = resolvePending;
            resolvePending = () => {
              orig();
              r();
            };
          });
        }
        if (shouldFail) throw new Error('offline');
        return {
          rateLimits: {
            primary: { usedPercent: 20 + fetchCalls, windowDurationMins: 10080, resetsAt: 1797670907 },
            planType: 'pro',
          },
        };
      },
    });

    // Cold non-blocking poll returns jsonl snapshot immediately while background fetch runs
    resolvePending = () => {};
    const first = await liveMonitor.getQuota({ codexExe: 'mock-codex', forceRefresh: false });
    assert.equal(first.source, 'session_jsonl');
    assert.equal(first.primary.usedPercent, 14);
    assert.equal(first.refreshing, true);
    assert.equal(fetchCalls, 1);

    // Complete background live fetch -> next poll returns cached live data with 0 extra fetches
    const release = resolvePending;
    resolvePending = null;
    release();
    await new Promise((r) => setTimeout(r, 20));

    const second = await liveMonitor.getQuota({ codexExe: 'mock-codex', forceRefresh: false });
    assert.equal(second.source, 'app-server');
    assert.equal(second.primary.usedPercent, 21);
    assert.equal(second.stale, false);
    assert.equal(fetchCalls, 1);

    // Explicit forceRefresh fetches fresh value
    const third = await liveMonitor.getQuota({ codexExe: 'mock-codex', forceRefresh: true });
    assert.equal(third.primary.usedPercent, 22);
    assert.equal(fetchCalls, 2);

    // Error during forceRefresh gracefully falls back to last cached snapshot with stale=true
    shouldFail = true;
    const fourth = await liveMonitor.getQuota({ codexExe: 'mock-codex', forceRefresh: true });
    assert.equal(fourth.available, true);
    assert.equal(fourth.stale, true);
    assert.equal(fourth.primary.usedPercent, 22);
    assert.match(fourth.error, /offline/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('UI formatCodexQuotaView & acceptHubState project topbar pill, countdown, dual windows, and live redraw triggers', () => {
  const nowMs = Date.UTC(2026, 11, 13, 10, 0, 0); // 2026-12-13 18:00 CST
  const reset7d = nowMs + (5 * 86400 + 23 * 3600 + 3 * 60) * 1000;
  const reset5h = nowMs + (2 * 3600 + 15 * 60) * 1000;

  const singleView = formatCodexQuotaView(
    {
      available: true,
      source: 'app-server',
      planType: 'pro',
      health: 'healthy',
      primary: { usedPercent: 19, remainingPercent: 81, windowDurationMins: 10080, resetsAtMs: reset7d },
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '384.10' },
      stale: false,
    },
    { codexAvailable: true, nowMs },
  );
  assert.equal(singleView.visible, true);
  assert.equal(singleView.dotCls, 'ok');
  assert.equal(singleView.pillText, 'Codex 剩 81% · 5天23时重置');
  assert.match(singleView.tooltip, /7天周期：剩余 81%（已用 19%）/);
  assert.match(singleView.tooltip, /额外积分余额：384\.10/);
  assert.match(singleView.toastText, /已刷新 Codex 额度：7天周期剩余 81%/);

  // Dual windows: pill highlights lower-remaining 5h window while tooltip lists BOTH
  const dualView = formatCodexQuotaView(
    {
      available: true,
      source: 'app-server',
      planType: 'pro',
      health: 'warning',
      primary: { usedPercent: 20, remainingPercent: 80, windowDurationMins: 10080, resetsAtMs: reset7d },
      secondary: { usedPercent: 84, remainingPercent: 16, windowDurationMins: 300, resetsAtMs: reset5h },
      credits: null,
      stale: false,
    },
    { codexAvailable: true, nowMs },
  );
  assert.equal(dualView.dotCls, 'warn');
  assert.equal(dualView.pillText, 'Codex 剩 16% · 2时15分重置');
  assert.match(dualView.tooltip, /7天周期：剩余 80%/);
  assert.match(dualView.tooltip, /5小时周期：剩余 16%/);

  // Hidden when Codex not installed and no quota
  assert.equal(formatCodexQuotaView(null, { codexAvailable: false }).visible, false);

  // `acceptHubState` marks structuralChanged=true when background poll upgrades codexQuota!
  const uiState = buildInitialUiState();
  const baseRun = { id: 'rh-q1', version: 1, status: 'idle', title: 'Test', steps: [], participants: {} };
  acceptHubState(
    uiState,
    {
      serverEpoch: 'ep1',
      hubStateSeq: 1,
      system: {
        sidecarOnline: true,
        codexAvailable: true,
        codexQuota: { available: true, source: 'session_jsonl', primary: { usedPercent: 14, resetsAtMs: reset7d }, health: 'healthy' },
      },
      runs: [{ id: 'rh-q1', version: 1, status: 'idle', title: 'Test' }],
      selectedRunId: 'rh-q1',
      selectedRun: baseRun,
    },
    { source: 'manual', requestSeq: 1 },
  );
  const bgRes = acceptHubState(
    uiState,
    {
      serverEpoch: 'ep1',
      hubStateSeq: 2,
      system: {
        sidecarOnline: true,
        codexAvailable: true,
        codexQuota: { available: true, source: 'app-server', primary: { usedPercent: 19, resetsAtMs: reset7d }, health: 'healthy' },
      },
      runs: [{ id: 'rh-q1', version: 1, status: 'idle', title: 'Test' }],
      selectedRunId: 'rh-q1',
      selectedRunUnchanged: true,
      selectedRunVersion: 1,
    },
    { source: 'background', requestSeq: 1 },
  );
  assert.equal(bgRes.accepted, true);
  assert.equal(bgRes.structuralChanged, true);
  assert.equal(uiState.hub.system.codexQuota.primary.usedPercent, 19);
});
