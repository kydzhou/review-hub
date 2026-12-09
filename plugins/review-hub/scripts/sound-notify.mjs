import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  ensureDir,
  readJsonSafe,
  writeJsonAtomic,
  resolveSafeChildDirPath,
  resolveSafeChildJsonPath,
  readHubSettings,
  updateHubSettings,
  callAgyConversationService,
} from './paths.mjs';

export const DEFAULT_SOUND_NOTIFY_SETTINGS = Object.freeze({
  enabled: false,
  soundFile: '',
  gainDb: 8,
});

const WINDOWS_MEDIA_CANDIDATES = Object.freeze({
  completed: [
    'C:\\Windows\\Media\\Windows Notify Messaging.wav',
    'C:\\Windows\\Media\\Windows Notify System Generic.wav',
    'C:\\Windows\\Media\\chimes.wav',
  ],
  attention: [
    'C:\\Windows\\Media\\Windows Notify Calendar.wav',
    'C:\\Windows\\Media\\Windows Notify System Generic.wav',
    'C:\\Windows\\Media\\notify.wav',
  ],
});

const MACOS_SOUND_CANDIDATES = Object.freeze({
  completed: ['/System/Library/Sounds/Glass.aiff', '/System/Library/Sounds/Pop.aiff'],
  attention: ['/System/Library/Sounds/Ping.aiff', '/System/Library/Sounds/Submarine.aiff'],
});

const LINUX_SOUND_CANDIDATES = Object.freeze({
  completed: ['/usr/share/sounds/freedesktop/stereo/complete.oga', '/usr/share/sounds/freedesktop/stereo/message.oga'],
  attention: ['/usr/share/sounds/freedesktop/stereo/dialog-information.oga', '/usr/share/sounds/freedesktop/stereo/bell.oga'],
});

export function normalizeSoundNotifySettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawGain = Number(src.gainDb);
  const gainDb = Number.isFinite(rawGain) ? Math.max(0, Math.min(12, Math.round(rawGain * 10) / 10)) : DEFAULT_SOUND_NOTIFY_SETTINGS.gainDb;
  return {
    enabled: Boolean(src.enabled === true),
    soundFile: typeof src.soundFile === 'string' ? src.soundFile.trim() : '',
    gainDb,
  };
}

export async function readSoundNotifySettings(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const full = await readHubSettings(rp);
  return normalizeSoundNotifySettings(full?.soundNotify);
}

export async function saveSoundNotifySettings(patch = {}, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const existing = await readHubSettings(rp);
  const current = normalizeSoundNotifySettings(existing.soundNotify);
  const next = normalizeSoundNotifySettings({
    ...current,
    ...(typeof patch?.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
    ...(typeof patch?.soundFile === 'string' ? { soundFile: patch.soundFile } : {}),
    ...(typeof patch?.gainDb === 'number' && Number.isFinite(patch.gainDb) ? { gainDb: patch.gainDb } : {}),
  });
  await updateHubSettings({ soundNotify: next }, rp);
  return next;
}

/**
 * Single authoritative classification for Review Hub workflow sound notifications:
 *  - Silent on running / draft / idle / explicit user `manual_stop`.
 *  - `'completed'` when a workflow finishes cleanly.
 *  - `'attention'` when a workflow pauses for user action (gate / decision / context high / step pause / error / interruption).
 */
export function classifyReviewHubSoundEvent(run) {
  if (!run || typeof run !== 'object') return null;
  const st = String(run.status || '');
  if (!st || st === 'running' || st === 'draft' || st === 'idle') return null;
  if (run.pauseKind === 'manual_stop') return null;
  if (st === 'completed') return 'completed';
  if (st === 'error' || st.startsWith('paused_')) return 'attention';
  return null;
}

function runReferencesAgySession(run, convId) {
  if (!run || !convId) return false;
  if (Object.values(run.participants || {}).some((ep) => ep?.provider === 'agy' && ep.sessionId === convId)) {
    return true;
  }
  return (run.spawnedSessions || []).some((s) => s?.provider === 'agy' && s.sessionId === convId);
}

function runMarksAgySessionHidden(run, convId) {
  if (!run || !convId) return false;
  return (run.spawnedSessions || []).some(
    (s) =>
      s?.provider === 'agy' &&
      s.sessionId === convId &&
      s.preserveVisiblePrimary !== true &&
      (s.autoArchived === true || s.ephemeral === true || s.readonlyProfile === true),
  );
}

async function listRunsBestEffort(rp) {
  try {
    const files = (await fs.readdir(rp.runsDir)).filter((f) => f.endsWith('.json'));
    const out = [];
    for (const f of files) {
      const r = await readJsonSafe(path.join(rp.runsDir, f), null);
      if (r && typeof r === 'object') out.push(r);
    }
    return out;
  } catch {
    return [];
  }
}

const LS_CACHE_FRESH_MAX_AGE_MS = 35_000;
const NEW_CONV_GRACE_MS = 1_500;
const MIN_VALID_EPOCH_MS = 1_000_000_000_000; // year 2001+ guard against Linux birthtimeMs=0

async function readFreshestLsCache(rp) {
  const [hubCache, cmCache] = await Promise.all([
    readJsonSafe(rp.lsCachePath, null),
    rp.contextMeterStateDir
      ? readJsonSafe(path.join(rp.contextMeterStateDir, 'ls-cache.json'), null)
      : Promise.resolve(null),
  ]);
  const hubAt = typeof hubCache?.fetchedAt === 'number' ? hubCache.fetchedAt : 0;
  const cmAt = typeof cmCache?.fetchedAt === 'number' ? cmCache.fetchedAt : 0;
  if (hubCache && hubAt >= cmAt && hubAt > 0) return hubCache;
  if (cmCache && cmAt > 0) return cmCache;
  return null;
}

async function readAgyConvCreatedAtMs(convId, rp) {
  if (!convId || !rp?.agyBrainDir) return null;
  let convBrainDir = '';
  try {
    convBrainDir = resolveSafeChildDirPath(rp.agyBrainDir, convId, { label: 'conversationId' }).dirPath;
  } catch {
    return null;
  }
  const candidates = [
    path.join(convBrainDir, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(convBrainDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
    convBrainDir,
  ];
  for (const fp of candidates) {
    try {
      const st = await fs.stat(fp);
      if (Number.isFinite(st.birthtimeMs) && st.birthtimeMs >= MIN_VALID_EPOCH_MS) {
        return st.birthtimeMs;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function queryConversationStatusViaSidecar(convId, rp, { timeoutMs = 1500 } = {}) {
  if (!convId || !rp?.commandsDir || !rp?.commandResultsDir) return { ok: false, error: 'missing_paths' };
  const cmdId = `sndq-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let cmdPath = '';
  let resPath = '';
  try {
    cmdPath = resolveSafeChildJsonPath(rp.commandsDir, cmdId, { label: 'cmdId' }).filePath;
    resPath = resolveSafeChildJsonPath(rp.commandResultsDir, cmdId, { label: 'cmdId' }).filePath;
    await ensureDir(rp.commandsDir);
    await writeJsonAtomic(cmdPath, {
      id: cmdId,
      action: 'query_conversation_status',
      payload: { conversationId: convId },
      createdAt: new Date().toISOString(),
    });
    const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 1500);
    while (Date.now() < deadline) {
      const res = await readJsonSafe(resPath, null);
      if (res && typeof res === 'object') {
        await fs.unlink(resPath).catch(() => {});
        return res;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    return { ok: false, error: 'timeout' };
  } catch (err) {
    return { ok: false, error: err?.message || 'sidecar_query_failed' };
  } finally {
    if (cmdPath) await fs.unlink(cmdPath).catch(() => {});
    if (resPath) await fs.unlink(resPath).catch(() => {});
  }
}

/**
 * Single authoritative decision gate for Antigravity `Stop` hook sound playback:
 *  - Respects persisted `soundNotify.enabled`.
 *  - Silences user-canceled turns and turns with still-running background tasks.
 *  - Silences any conversation currently driven by an active running Review Hub workflow
 *    (so auto-flow intermediate turns stay quiet and Review Hub itself owns the single end-of-run chime).
 *  - Silences archived AgY conversations (reviewers, separated implementer A, ephemeral sessions,
 *    external plugin hidden sessions, and user-archived chats) using AgY's true `archived` state:
 *    direct LS -> known hub hidden sessions -> fresh `ls-cache.json` -> live sidecar query -> fallback.
 *  - Plays for normal non-archived visible conversations upon completion.
 */
export async function shouldPlayAgyStopSound({
  payload = {},
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  nowMs = Date.now(),
  readSettingsFn = null,
  readHeartbeatFn = null,
  listRunsFn = null,
  getConversationFn = null,
  readLsCacheFn = null,
  readConvCreatedAtMsFn = null,
  querySidecarConversationFn = null,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths);
  const settings = readSettingsFn
    ? normalizeSoundNotifySettings(await readSettingsFn(rp))
    : await readSoundNotifySettings(rp);
  if (!settings.enabled) {
    return { play: false, reason: 'disabled', soundFile: settings.soundFile, gainDb: settings.gainDb };
  }
  if (payload?.fullyIdle === false) {
    return { play: false, reason: 'background_tasks_running', soundFile: settings.soundFile, gainDb: settings.gainDb };
  }
  if (String(payload?.terminationReason || '') === 'USER_CANCELED') {
    return { play: false, reason: 'user_canceled', soundFile: settings.soundFile, gainDb: settings.gainDb };
  }

  const convId = String(payload?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (!convId) {
    return { play: false, reason: 'missing_conversation_id', soundFile: settings.soundFile, gainDb: settings.gainDb };
  }

  const [hb, runs] = await Promise.all([
    readHeartbeatFn ? readHeartbeatFn(rp).catch(() => null) : readJsonSafe(rp.heartbeatPath, null),
    listRunsFn ? listRunsFn(rp).catch(() => []) : listRunsBestEffort(rp),
  ]);
  const sidecarAlive = Boolean(hb?.updatedAtMs && nowMs - Number(hb.updatedAtMs) < 30_000);
  const activeIdSet = new Set(Array.isArray(hb?.activeRunIds) ? hb.activeRunIds : []);
  if (sidecarAlive) {
    for (const run of runs) {
      if ((run?.status === 'running' || activeIdSet.has(run?.id)) && runReferencesAgySession(run, convId)) {
        return { play: false, reason: 'managed_by_active_review_hub_run', soundFile: settings.soundFile, gainDb: settings.gainDb };
      }
    }
  }

  const convRes = getConversationFn
    ? await getConversationFn(convId, rp).catch(() => ({ ok: false }))
    : await callAgyConversationService('GetConversation', { conversationId: convId }, 2500, rp).catch(() => ({ ok: false }));
  if (convRes?.ok) {
    const conv = convRes.data?.conversation || convRes.data || {};
    const archived = Boolean(conv?.annotations?.archived ?? conv?.archived);
    if (archived) {
      return { play: false, reason: 'conversation_archived', soundFile: settings.soundFile, gainDb: settings.gainDb };
    }
    return { play: true, reason: 'visible_conversation_completed', soundFile: settings.soundFile, gainDb: settings.gainDb };
  }

  // Known hub-archived/hidden sessions stay silent immediately even before ls-cache refreshes.
  if (runs.some((run) => runMarksAgySessionHidden(run, convId))) {
    return { play: false, reason: 'hub_archived_fallback', soundFile: settings.soundFile, gainDb: settings.gainDb };
  }

  // Layer 1 (0ms local): check fresh AgY unarchived conversation cache maintained by sidecar.
  const lsCache = readLsCacheFn
    ? await readLsCacheFn(rp).catch(() => null)
    : await readFreshestLsCache(rp);
  const lsCacheFresh = Boolean(
    lsCache &&
      typeof lsCache.fetchedAt === 'number' &&
      Number.isFinite(lsCache.fetchedAt) &&
      nowMs - lsCache.fetchedAt < LS_CACHE_FRESH_MAX_AGE_MS &&
      lsCache.conversations &&
      typeof lsCache.conversations === 'object',
  );
  if (lsCacheFresh) {
    const cachedEntry = lsCache.conversations[convId];
    if (cachedEntry && typeof cachedEntry === 'object') {
      if (Boolean(cachedEntry.archived)) {
        return { play: false, reason: 'conversation_archived_ls_cache', soundFile: settings.soundFile, gainDb: settings.gainDb };
      }
      return { play: true, reason: 'visible_conversation_ls_cache', soundFile: settings.soundFile, gainDb: settings.gainDb };
    }
    const createdAtMs = readConvCreatedAtMsFn
      ? await readConvCreatedAtMsFn(convId, rp).catch(() => null)
      : await readAgyConvCreatedAtMs(convId, rp);
    if (
      typeof createdAtMs === 'number' &&
      Number.isFinite(createdAtMs) &&
      createdAtMs + NEW_CONV_GRACE_MS < lsCache.fetchedAt
    ) {
      return { play: false, reason: 'conversation_archived_ls_cache', soundFile: settings.soundFile, gainDb: settings.gainDb };
    }
  }

  // Layer 2 (brand-new session or stale cache): ask live LS-enabled sidecar for exact `archived` status.
  if (sidecarAlive && (hb?.hasLsEnv === true || typeof querySidecarConversationFn === 'function')) {
    const sidecarRes = querySidecarConversationFn
      ? await querySidecarConversationFn(convId, rp).catch(() => ({ ok: false }))
      : await queryConversationStatusViaSidecar(convId, rp, { timeoutMs: 1500 });
    if (sidecarRes?.ok) {
      if (Boolean(sidecarRes.archived)) {
        return { play: false, reason: 'conversation_archived_sidecar', soundFile: settings.soundFile, gainDb: settings.gainDb };
      }
      return { play: true, reason: 'visible_conversation_sidecar', soundFile: settings.soundFile, gainDb: settings.gainDb };
    }
  }

  return { play: true, reason: 'visible_conversation_completed_fallback', soundFile: settings.soundFile, gainDb: settings.gainDb };
}

/**
 * Pure-Node peak-safe 16-bit PCM WAV amplifier cached under `stateDir/sound-cache`:
 * boosts quiet system chimes (e.g. -12 dBFS Windows defaults) without clipping or copying copyrighted audio into the repo.
 */
export function ensureAmplifiedWavFileSync(srcPath, { gainDb = 0, cacheDir = '' } = {}) {
  const safeGain = Number.isFinite(Number(gainDb)) ? Math.max(0, Math.min(12, Number(gainDb))) : 0;
  if (!srcPath || safeGain <= 0 || !cacheDir || !String(srcPath).toLowerCase().endsWith('.wav')) {
    return srcPath;
  }
  try {
    const st = statSync(srcPath);
    if (!st.isFile() || st.size < 44 || st.size > 10 * 1024 * 1024) return srcPath;
    const tag = crypto
      .createHash('sha256')
      .update(`${srcPath}|${st.size}|${Math.floor(st.mtimeMs)}|${safeGain}`)
      .digest('hex')
      .slice(0, 16);
    const outPath = path.join(cacheDir, `boost-${tag}.wav`);
    if (existsSync(outPath)) return outPath;

    const buf = Buffer.from(readFileSync(srcPath));
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return srcPath;
    let off = 12;
    let audioFmt = 0;
    let bitsPerSample = 0;
    let dataOff = -1;
    let dataLen = 0;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const sz = buf.readUInt32LE(off + 4);
      if (id === 'fmt ' && off + 24 <= buf.length) {
        audioFmt = buf.readUInt16LE(off + 8);
        bitsPerSample = buf.readUInt16LE(off + 22);
      } else if (id === 'data') {
        dataOff = off + 8;
        dataLen = Math.min(sz, buf.length - dataOff);
        break;
      }
      off += 8 + sz + (sz & 1);
    }
    if (audioFmt !== 1 || bitsPerSample !== 16 || dataOff < 0 || dataLen < 2) return srcPath;

    let peak = 0;
    for (let i = dataOff; i + 1 < dataOff + dataLen; i += 2) {
      const mag = Math.abs(buf.readInt16LE(i));
      if (mag > peak) peak = mag;
    }
    if (peak <= 0) return srcPath;
    const targetScale = Math.pow(10, safeGain / 20);
    const maxSafeScale = Math.floor(32767 * 0.94) / peak;
    const scale = Math.min(targetScale, maxSafeScale);
    if (scale <= 1.02) return srcPath;

    for (let i = dataOff; i + 1 < dataOff + dataLen; i += 2) {
      const scaled = Math.round(buf.readInt16LE(i) * scale);
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i);
    }
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(outPath, buf);
    return outPath;
  } catch {
    return srcPath;
  }
}

export function resolveNotificationSoundFile({
  kind = 'completed',
  soundFile = '',
  platform = process.platform,
  existsFn = existsSync,
} = {}) {
  const custom = String(soundFile || '').trim();
  if (custom && existsFn(custom)) return custom;
  const normalizedKind = kind === 'attention' ? 'attention' : 'completed';
  const candidates =
    platform === 'win32'
      ? WINDOWS_MEDIA_CANDIDATES[normalizedKind]
      : platform === 'darwin'
        ? MACOS_SOUND_CANDIDATES[normalizedKind]
        : LINUX_SOUND_CANDIDATES[normalizedKind];
  for (const candidate of candidates || []) {
    if (existsFn(candidate)) return candidate;
  }
  return '';
}

/**
 * Cross-platform notification sound player (zero console flash, zero shell injection).
 *  - `wait: false` (default, for long-lived daemons): detached fire-and-forget.
 *  - `wait: true` (for short-lived CLI hooks like AgY `Stop`): awaits playback completion
 *    with a bounded timeout so parent Job Objects / process-tree reapers cannot kill audio early.
 */
export function playNotificationSound({
  kind = 'completed',
  soundFile = '',
  gainDb = DEFAULT_SOUND_NOTIFY_SETTINGS.gainDb,
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  platform = process.platform,
  existsFn = existsSync,
  spawnFn = spawn,
  wait = false,
  timeoutMs = 3500,
} = {}) {
  const rawResolved = resolveNotificationSoundFile({ kind, soundFile, platform, existsFn });
  const rp = resolveRuntimePaths(runtimePaths);
  const resolved =
    platform === 'win32' && rawResolved && existsFn === existsSync
      ? ensureAmplifiedWavFileSync(rawResolved, { gainDb, cacheDir: path.join(rp.stateDir, 'sound-cache') })
      : rawResolved;
  const normalizedKind = kind === 'attention' ? 'attention' : 'completed';
  try {
    let child = null;
    const spawnOpts = {
      detached: !wait,
      stdio: 'ignore',
      windowsHide: true,
    };
    if (platform === 'win32') {
      const psScript = resolved
        ? '$p = New-Object System.Media.SoundPlayer $env:RH_SOUND_FILE; $p.PlaySync()'
        : normalizedKind === 'attention'
          ? '[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 600'
          : '[System.Media.SystemSounds]::Asterisk.Play(); Start-Sleep -Milliseconds 600';
      child = spawnFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        {
          ...spawnOpts,
          env: { ...process.env, ...(resolved ? { RH_SOUND_FILE: resolved } : {}) },
        },
      );
    } else if (platform === 'darwin') {
      if (!resolved) return wait ? Promise.resolve({ played: false, reason: 'no_sound_file' }) : { played: false, reason: 'no_sound_file' };
      child = spawnFn('afplay', [resolved], spawnOpts);
    } else {
      if (!resolved) return wait ? Promise.resolve({ played: false, reason: 'no_sound_file' }) : { played: false, reason: 'no_sound_file' };
      child = spawnFn('paplay', [resolved], spawnOpts);
    }
    if (!wait) {
      child?.on?.('error', () => {});
      child?.unref?.();
      return { played: true, soundFile: resolved, kind: normalizedKind };
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        try { child?.kill?.(); } catch {}
        done({ played: false, reason: 'timeout', soundFile: resolved, kind: normalizedKind, timedOut: true });
      }, Math.max(500, Number(timeoutMs) || 3500));
      child?.on?.('error', (err) => done({ played: false, reason: err?.message || 'spawn_error', soundFile: resolved, kind: normalizedKind }));
      child?.on?.('close', (code) => done({ played: code === 0, code, soundFile: resolved, kind: normalizedKind }));
      if (!child?.on) done({ played: true, soundFile: resolved, kind: normalizedKind });
    });
  } catch (err) {
    const fail = { played: false, reason: err?.message || 'spawn_failed' };
    return wait ? Promise.resolve(fail) : fail;
  }
}
