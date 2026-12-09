import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntimePaths, updateHubSettings, readHubSettings } from '../scripts/paths.mjs';
import {
  readSoundNotifySettings,
  saveSoundNotifySettings,
  classifyReviewHubSoundEvent,
  shouldPlayAgyStopSound,
  ensureAmplifiedWavFileSync,
  playNotificationSound,
} from '../scripts/sound-notify.mjs';

async function makeIsolatedRp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-sound-test-'));
  const rp = createRuntimePaths({
    stateDir: path.join(root, 'state'),
    settingsDir: path.join(root, 'settings'),
    defaultWorkspace: path.join(root, 'ws'),
  });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return rp;
}

test('soundNotify settings default disabled and preserve sibling hub settings', async (t) => {
  const rp = await makeIsolatedRp(t);
  const initial = await readSoundNotifySettings(rp);
  assert.deepEqual(initial, { enabled: false, soundFile: '', gainDb: 8 });

  await updateHubSettings({ defaultWorkspace: '/tmp/ws', customAgyModels: ['m1'] }, rp);
  const saved = await saveSoundNotifySettings({ enabled: true, soundFile: '/tmp/chime.wav', gainDb: 10 }, rp);
  assert.deepEqual(saved, { enabled: true, soundFile: '/tmp/chime.wav', gainDb: 10 });

  const full = await readHubSettings(rp);
  assert.equal(full.defaultWorkspace, '/tmp/ws');
  assert.deepEqual(full.customAgyModels, ['m1']);
  assert.deepEqual(full.soundNotify, { enabled: true, soundFile: '/tmp/chime.wav', gainDb: 10 });
});

test('classifyReviewHubSoundEvent notifies on gate/decision/error/completed and stays silent on running/manual_stop', () => {
  assert.equal(classifyReviewHubSoundEvent({ status: 'running' }), null);
  assert.equal(classifyReviewHubSoundEvent({ status: 'draft' }), null);
  assert.equal(classifyReviewHubSoundEvent({ status: 'idle' }), null);
  assert.equal(classifyReviewHubSoundEvent({ status: 'paused_interrupted', pauseKind: 'manual_stop' }), null);

  assert.equal(classifyReviewHubSoundEvent({ status: 'completed' }), 'completed');
  assert.equal(classifyReviewHubSoundEvent({ status: 'paused_gate' }), 'attention');
  assert.equal(classifyReviewHubSoundEvent({ status: 'paused_decision' }), 'attention');
  assert.equal(classifyReviewHubSoundEvent({ status: 'paused_context_high' }), 'attention');
  assert.equal(classifyReviewHubSoundEvent({ status: 'paused_step' }), 'attention');
  assert.equal(classifyReviewHubSoundEvent({ status: 'paused_interrupted', pauseKind: 'restart_recovered' }), 'attention');
  assert.equal(classifyReviewHubSoundEvent({ status: 'error' }), 'attention');
});

test('shouldPlayAgyStopSound filters archived chats, active hub workflows, cancels, and pending tasks while alerting visible chats', async (t) => {
  const rp = await makeIsolatedRp(t);
  const nowMs = Date.now();
  const baseOpts = {
    runtimePaths: rp,
    nowMs,
    readHeartbeatFn: async () => ({ updatedAtMs: nowMs, activeRunIds: ['rh-active'] }),
    listRunsFn: async () => [
      {
        id: 'rh-active',
        status: 'running',
        participants: { designer: { provider: 'agy', sessionId: 'conv-active-d' } },
        spawnedSessions: [{ provider: 'agy', sessionId: 'conv-active-rev', autoArchived: true }],
      },
      {
        id: 'rh-done',
        status: 'completed',
        participants: { designer: { provider: 'agy', sessionId: 'conv-done-d' } },
        spawnedSessions: [{ provider: 'agy', sessionId: 'conv-done-rev', autoArchived: true, readonlyProfile: true }],
      },
    ],
    getConversationFn: async (id) => ({
      ok: true,
      data: { conversation: { annotations: { archived: id.includes('archived') || id.includes('-rev') } } },
    }),
  };

  // Disabled by default -> silent
  const off = await shouldPlayAgyStopSound({ ...baseOpts, payload: { conversationId: 'conv-normal', fullyIdle: true } });
  assert.equal(off.play, false);
  assert.equal(off.reason, 'disabled');

  await saveSoundNotifySettings({ enabled: true }, rp);

  // Pending background tasks or user cancel -> silent
  const bg = await shouldPlayAgyStopSound({ ...baseOpts, payload: { conversationId: 'conv-normal', fullyIdle: false } });
  assert.equal(bg.play, false);
  assert.equal(bg.reason, 'background_tasks_running');

  const canceled = await shouldPlayAgyStopSound({
    ...baseOpts,
    payload: { conversationId: 'conv-normal', fullyIdle: true, terminationReason: 'USER_CANCELED' },
  });
  assert.equal(canceled.play, false);
  assert.equal(canceled.reason, 'user_canceled');

  // Visible D inside an actively running Review Hub workflow -> silent (orchestrator owns single chime!)
  const activeD = await shouldPlayAgyStopSound({ ...baseOpts, payload: { conversationId: 'conv-active-d', fullyIdle: true } });
  assert.equal(activeD.play, false);
  assert.equal(activeD.reason, 'managed_by_active_review_hub_run');

  // Completed Review Hub workflow's visible D chatting normally afterwards -> plays!
  const doneD = await shouldPlayAgyStopSound({ ...baseOpts, payload: { conversationId: 'conv-done-d', fullyIdle: true } });
  assert.equal(doneD.play, true);
  assert.equal(doneD.reason, 'visible_conversation_completed');

  // Archived AgY conversation (reviewer or user-archived) -> silent
  const archived = await shouldPlayAgyStopSound({ ...baseOpts, payload: { conversationId: 'conv-archived-1', fullyIdle: true } });
  assert.equal(archived.play, false);
  assert.equal(archived.reason, 'conversation_archived');

  // LS unreachable fallback -> still silences known hub-archived reviewer, plays for normal visible chat
  const fallbackRev = await shouldPlayAgyStopSound({
    ...baseOpts,
    getConversationFn: async () => ({ ok: false }),
    payload: { conversationId: 'conv-done-rev', fullyIdle: true },
  });
  assert.equal(fallbackRev.play, false);
  assert.equal(fallbackRev.reason, 'hub_archived_fallback');

  const fallbackNormal = await shouldPlayAgyStopSound({
    ...baseOpts,
    getConversationFn: async () => ({ ok: false }),
    payload: { conversationId: 'conv-normal', fullyIdle: true },
  });
  assert.equal(fallbackNormal.play, true);
});

test('shouldPlayAgyStopSound uses fresh ls-cache & sidecar query when hook lacks LS env to silence external archived chats', async (t) => {
  const rp = await makeIsolatedRp(t);
  await saveSoundNotifySettings({ enabled: true }, rp);
  const nowMs = 1_800_000_050_000;
  const freshFetchedAt = nowMs - 5_000;
  const baseNoLs = {
    runtimePaths: rp,
    nowMs,
    readHeartbeatFn: async () => ({ updatedAtMs: nowMs - 2_000, hasLsEnv: true, activeRunIds: [] }),
    listRunsFn: async () => [
      {
        id: 'rh-done',
        status: 'completed',
        participants: {},
        spawnedSessions: [{ provider: 'agy', sessionId: 'conv-hub-hidden', autoArchived: true }],
      },
    ],
    getConversationFn: async () => ({ ok: false }),
  };

  // 1. Fresh ls-cache contains visible conversation -> play: true (0ms, no sidecar call)
  let sidecarCalls = 0;
  const visCache = await shouldPlayAgyStopSound({
    ...baseNoLs,
    readLsCacheFn: async () => ({
      fetchedAt: freshFetchedAt,
      conversations: { 'conv-visible-1': { id: 'conv-visible-1', archived: false } },
    }),
    querySidecarConversationFn: async () => {
      sidecarCalls += 1;
      return { ok: true, archived: false };
    },
    payload: { conversationId: 'conv-visible-1', fullyIdle: true },
  });
  assert.equal(visCache.play, true);
  assert.equal(visCache.reason, 'visible_conversation_ls_cache');
  assert.equal(sidecarCalls, 0);

  // 2. Fresh ls-cache omits external archived conversation created before fetchedAt -> play: false (0ms, no sidecar call)
  const extArchived = await shouldPlayAgyStopSound({
    ...baseNoLs,
    readLsCacheFn: async () => ({
      fetchedAt: freshFetchedAt,
      conversations: { 'conv-visible-1': { id: 'conv-visible-1', archived: false } },
    }),
    readConvCreatedAtMsFn: async () => freshFetchedAt - 10_000,
    querySidecarConversationFn: async () => {
      sidecarCalls += 1;
      return { ok: true, archived: false };
    },
    payload: { conversationId: 'conv-butler-archived', fullyIdle: true },
  });
  assert.equal(extArchived.play, false);
  assert.equal(extArchived.reason, 'conversation_archived_ls_cache');
  assert.equal(sidecarCalls, 0);

  // 3. Stale/missing ls-cache still silences known Review Hub hidden session via hub_archived_fallback
  const staleHubHidden = await shouldPlayAgyStopSound({
    ...baseNoLs,
    readLsCacheFn: async () => ({ fetchedAt: nowMs - 120_000, conversations: {} }),
    payload: { conversationId: 'conv-hub-hidden', fullyIdle: true },
  });
  assert.equal(staleHubHidden.play, false);
  assert.equal(staleHubHidden.reason, 'hub_archived_fallback');

  // 4a. Brand-new external hidden conversation (created AFTER fetchedAt - 1500) -> sidecar confirms archived: true -> silent!
  const brandNewButler = await shouldPlayAgyStopSound({
    ...baseNoLs,
    readLsCacheFn: async () => ({ fetchedAt: freshFetchedAt, conversations: {} }),
    readConvCreatedAtMsFn: async () => freshFetchedAt + 500,
    querySidecarConversationFn: async (id) => {
      assert.equal(id, 'conv-butler-turn1');
      return { ok: true, archived: true };
    },
    payload: { conversationId: 'conv-butler-turn1', fullyIdle: true },
  });
  assert.equal(brandNewButler.play, false);
  assert.equal(brandNewButler.reason, 'conversation_archived_sidecar');

  // 4b. Brand-new normal visible conversation -> sidecar confirms archived: false -> plays!
  const brandNewVisible = await shouldPlayAgyStopSound({
    ...baseNoLs,
    readLsCacheFn: async () => ({ fetchedAt: freshFetchedAt, conversations: {} }),
    readConvCreatedAtMsFn: async () => freshFetchedAt + 500,
    querySidecarConversationFn: async () => ({ ok: true, archived: false }),
    payload: { conversationId: 'conv-new-visible-turn1', fullyIdle: true },
  });
  assert.equal(brandNewVisible.play, true);
  assert.equal(brandNewVisible.reason, 'visible_conversation_sidecar');

  // 4c. Sidecar unreachable -> conservative fallback without throwing/hanging
  const sidecarDown = await shouldPlayAgyStopSound({
    ...baseNoLs,
    readLsCacheFn: async () => ({ fetchedAt: freshFetchedAt, conversations: {} }),
    readConvCreatedAtMsFn: async () => freshFetchedAt + 500,
    querySidecarConversationFn: async () => ({ ok: false, error: 'timeout' }),
    payload: { conversationId: 'conv-unknown-new', fullyIdle: true },
  });
  assert.equal(sidecarDown.play, true);
  assert.equal(sidecarDown.reason, 'visible_conversation_completed_fallback');

  // 5. Real on-disk isolated ls-cache.json + brain transcript birthtime integration
  const realConvId = 'ext-archived-real-disk';
  const transcriptPath = path.join(rp.agyBrainDir, realConvId, '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  await fs.writeFile(transcriptPath, '{"step":1}\n', 'utf8');
  const st = await fs.stat(transcriptPath);
  const diskNow = Math.max(Date.now(), Math.floor(st.birthtimeMs) + 5_000);
  await fs.mkdir(path.dirname(rp.lsCachePath), { recursive: true });
  await fs.writeFile(
    rp.lsCachePath,
    JSON.stringify({ fetchedAt: diskNow - 1_000, conversations: { 'other-visible': { id: 'other-visible', archived: false } } }),
    'utf8',
  );
  const diskVerdict = await shouldPlayAgyStopSound({
    runtimePaths: rp,
    nowMs: diskNow,
    readHeartbeatFn: async () => ({ updatedAtMs: diskNow - 1_000, hasLsEnv: false, activeRunIds: [] }),
    listRunsFn: async () => [],
    getConversationFn: async () => ({ ok: false }),
    payload: { conversationId: realConvId, fullyIdle: true },
  });
  assert.equal(diskVerdict.play, false);
  assert.equal(diskVerdict.reason, 'conversation_archived_ls_cache');
});

test('playNotificationSound spawns detached non-blocking OS player without shell injection', () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    let unrefCalled = false;
    calls.push({ cmd, args, opts, get unrefCalled() { return unrefCalled; } });
    return { on() {}, unref() { unrefCalled = true; } };
  };

  // Windows with custom file containing quotes/spaces passed safely via env var
  const winCustom = "C:\\Users\\demo\\My 'Sound' (1).wav";
  const winRes = playNotificationSound({
    kind: 'attention',
    soundFile: winCustom,
    platform: 'win32',
    existsFn: (p) => p === winCustom,
    spawnFn: fakeSpawn,
  });
  assert.equal(winRes.played, true);
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.env.RH_SOUND_FILE, winCustom);
  assert.equal(calls[0].args.join(' ').includes(winCustom), false, 'path must be passed via env, never interpolated');
  assert.equal(calls[0].unrefCalled, true);

  // macOS default attention chime
  const macRes = playNotificationSound({
    kind: 'attention',
    platform: 'darwin',
    existsFn: (p) => p.endsWith('Ping.aiff'),
    spawnFn: fakeSpawn,
  });
  assert.equal(macRes.played, true);
  assert.equal(calls[1].cmd, 'afplay');
  assert.deepEqual(calls[1].args, ['/System/Library/Sounds/Ping.aiff']);
});

test('playNotificationSound with wait=true awaits child close without detaching', async () => {
  let spawnArgs = null;
  const waited = await playNotificationSound({
    kind: 'completed',
    platform: 'win32',
    wait: true,
    existsFn: () => false,
    spawnFn: (cmd, args, opts) => {
      spawnArgs = { cmd, args, opts };
      const listeners = new Map();
      queueMicrotask(() => listeners.get('close')?.(0));
      return {
        on(ev, fn) { listeners.set(ev, fn); },
        kill() {},
      };
    },
  });
  assert.equal(waited.played, true);
  assert.equal(waited.code, 0);
  assert.equal(spawnArgs.opts.detached, false);
  assert.equal(spawnArgs.opts.windowsHide, true);
});

test('ensureAmplifiedWavFileSync boosts quiet 16-bit PCM WAV safely without clipping and caches result', async (t) => {
  const rp = await makeIsolatedRp(t);
  const srcWav = path.join(rp.tmpBaseDir, 'quiet.wav');
  await fs.mkdir(rp.tmpBaseDir, { recursive: true });
  const dataLen = 8;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(48000, 24);
  buf.writeUInt32LE(96000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  buf.writeInt16LE(4000, 44);
  buf.writeInt16LE(-4000, 46);
  buf.writeInt16LE(2000, 48);
  buf.writeInt16LE(-2000, 50);
  await fs.writeFile(srcWav, buf);

  const cacheDir = path.join(rp.stateDir, 'sound-cache');
  const boostedPath = ensureAmplifiedWavFileSync(srcWav, { gainDb: 8, cacheDir });
  assert.notEqual(boostedPath, srcWav);
  const boostedBuf = await fs.readFile(boostedPath);
  const boostedPeak = boostedBuf.readInt16LE(44);
  assert.ok(boostedPeak > 9500 && boostedPeak <= 10500, `expected ~10048 peak after +8 dB boost, got ${boostedPeak}`);
  assert.equal(boostedBuf.readInt16LE(46), -boostedPeak);

  // Extreme gain is peak-limited below 0.94 FS (no clipping!)
  const limitedPath = ensureAmplifiedWavFileSync(srcWav, { gainDb: 12, cacheDir });
  const limitedBuf = await fs.readFile(limitedPath);
  assert.ok(limitedBuf.readInt16LE(44) <= Math.floor(32767 * 0.94));
});
