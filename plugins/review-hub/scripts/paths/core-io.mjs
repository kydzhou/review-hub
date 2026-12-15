import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export const HOME_DIR = os.homedir();
export const AGY_DATA_DIR = path.join(HOME_DIR, '.gemini', 'antigravity');
export const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME_DIR, '.codex');
export const CODEX_SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');

export const DEFAULT_WORKSPACE = process.env.REVIEW_HUB_DEFAULT_WORKSPACE || '';
export const DEFAULT_PROJECT_ID = process.env.REVIEW_HUB_PROJECT_ID || '';

export const HUB_STATE_DIR = process.env.REVIEW_HUB_STATE_DIR
  ? path.resolve(process.env.REVIEW_HUB_STATE_DIR)
  : path.join(AGY_DATA_DIR, 'review-hub-state');
export const HUB_RUNS_DIR = path.join(HUB_STATE_DIR, 'runs');

export const MANAGED_RUN_ID_RE = /^rh-\d{8}-[a-f0-9]{6,}$/i;
export const SAFE_STORAGE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,95}$/;
export const SAFE_CLEANUP_TASK_ID_RE = /^cln-[a-zA-Z0-9_-]{4,80}$/;

/**
 * Single authoritative storage ID validator & child-path guard (R1-12, R2-1).
 * Rejects `../`, path separators, null bytes, and any path escaping `parentDir`.
 */
export function validateSafeStorageId(id, { label = 'ID', pattern = SAFE_STORAGE_ID_RE } = {}) {
  const s = String(id || '').trim();
  if (!s || s.includes('\0') || s.includes('/') || s.includes('\\') || s.includes('..') || !pattern.test(s)) {
    const err = new Error(`非法的 ${label} 格式：${String(id || '').slice(0, 48)}`);
    err.code = 'INVALID_STORAGE_ID';
    throw err;
  }
  return s;
}

export function resolveSafeChildJsonPath(parentDir, id, opts = {}) {
  const cleanId = validateSafeStorageId(id, opts);
  const absParent = path.resolve(parentDir);
  const resolved = path.resolve(absParent, `${cleanId}.json`);
  if (path.dirname(resolved) !== absParent) {
    const err = new Error(`路径越界拦截（${opts.label || 'ID'}）`);
    err.code = 'PATH_TRAVERSAL_BLOCKED';
    throw err;
  }
  return { cleanId, filePath: resolved };
}

export function resolveSafeChildDirPath(parentDir, id, opts = {}) {
  const cleanId = validateSafeStorageId(id, opts);
  const absParent = path.resolve(parentDir);
  const resolved = path.resolve(absParent, cleanId);
  if (path.dirname(resolved) !== absParent) {
    const err = new Error(`目录路径越界拦截（${opts.label || 'ID'}）`);
    err.code = 'PATH_TRAVERSAL_BLOCKED';
    throw err;
  }
  return { cleanId, dirPath: resolved };
}

/**
 * Full dependency-injection container for ALL local filesystem roots, default workspace,
 * and optional mock LS client (zero leakage into real home directories during tests).
 */
export function createRuntimePaths(overrides = {}) {
  const isIsolated = Boolean(
    overrides.baseDir ||
      overrides.stateDir ||
      overrides.codexHomeDir ||
      overrides.agyDataDir ||
      overrides.defaultWorkspace !== undefined ||
      overrides.isolated,
  );
  const stateDir = overrides.stateDir
    ? path.resolve(overrides.stateDir)
    : overrides.baseDir
      ? path.join(path.resolve(overrides.baseDir), 'state')
      : overrides.agyDataDir
        ? path.join(path.resolve(overrides.agyDataDir), 'review-hub-state')
        : HUB_STATE_DIR;
  if (isIsolated && !overrides.allowHostStateDir && workspacePathsEqual(stateDir, HUB_STATE_DIR)) {
    throw new Error(
      'createRuntimePaths({ isolated: true }) 必须提供 stateDir / baseDir / agyDataDir，禁止静默回落真实 review-hub-state',
    );
  }
  // Derive ALL unspecified sub-roots inside the isolated sandbox when isolated (R2-39),
  // preventing partial object overrides like `{ stateDir }` from falling back to real host paths!
  const isoRoot = isIsolated ? path.join(stateDir, '__isolated_roots__') : '';
  const agyDataDir = overrides.agyDataDir
    ? path.resolve(overrides.agyDataDir)
    : isIsolated
      ? path.join(isoRoot, 'agy')
      : AGY_DATA_DIR;
  const codexHomeDir = overrides.codexHomeDir
    ? path.resolve(overrides.codexHomeDir)
    : isIsolated
      ? path.join(isoRoot, 'codex')
      : CODEX_HOME;
  const defaultSystemCodexDir =
    process.platform === 'win32'
      ? path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'codex')
      : '/etc/codex';
  const systemCodexDir =
    overrides.systemCodexDir !== undefined
      ? overrides.systemCodexDir
        ? path.resolve(overrides.systemCodexDir)
        : ''
      : isIsolated
        ? path.join(codexHomeDir, '__system_codex__')
        : defaultSystemCodexDir;
  const contextMeterStateDir = overrides.contextMeterStateDir
    ? path.resolve(overrides.contextMeterStateDir)
    : path.join(agyDataDir, 'context-meter-state');
  const contextMeterDataDir = overrides.contextMeterDataDir
    ? path.resolve(overrides.contextMeterDataDir)
    : path.join(agyDataDir, 'plugin_data', 'context-meter');
  const settingsDir = overrides.settingsDir ? path.resolve(overrides.settingsDir) : stateDir;
  const tmpBaseDir = overrides.tmpBaseDir
    ? path.resolve(overrides.tmpBaseDir)
    : isIsolated
      ? path.join(isoRoot, 'tmp')
      : os.tmpdir();
  const defaultWorkspace =
    overrides.defaultWorkspace !== undefined
      ? String(overrides.defaultWorkspace || '')
      : isIsolated
        ? path.join(isoRoot, 'workspace')
        : DEFAULT_WORKSPACE;
  const defaultProjectId =
    overrides.defaultProjectId !== undefined
      ? String(overrides.defaultProjectId || '')
      : isIsolated
        ? ''
        : DEFAULT_PROJECT_ID;

  return {
    isIsolated,
    defaultWorkspace,
    defaultProjectId,
    stateDir,
    runsDir: path.join(stateDir, 'runs'),
    commandsDir: path.join(stateDir, 'commands'),
    commandsClaimedDir: path.join(stateDir, 'commands', 'claimed'),
    commandResultsDir: path.join(stateDir, 'command-results'),
    locksDir: path.join(stateDir, 'locks'),
    attemptsDir: path.join(stateDir, 'attempts'),
    liveDir: path.join(stateDir, 'live'),
    cleanupTasksDir: path.join(stateDir, 'cleanup-tasks'),
    heartbeatPath: path.join(stateDir, 'heartbeat.json'),
    settingsDir,
    settingsPath: path.join(settingsDir, 'settings.json'),
    lsCachePath: path.join(stateDir, 'ls-cache.json'),
    codexHomeDir,
    systemCodexDir,
    codexSessionsDir: path.join(codexHomeDir, 'sessions'),
    codexIndexPath: path.join(codexHomeDir, 'session_index.jsonl'),
    codexModelsCachePath: path.join(codexHomeDir, 'models_cache.json'),
    codexConfigPath: path.join(codexHomeDir, 'config.toml'),
    agyDataDir,
    agyBrainDir: path.join(agyDataDir, 'brain'),
    agyBinDir: path.join(agyDataDir, 'bin'),
    contextMeterStateDir,
    contextMeterDataDir,
    tmpBaseDir,
    codexExe: overrides.codexExe ?? null,
    agentApiBin: overrides.agentApiBin ?? null,
    agyClient: overrides.agyClient ?? null,
    isolated: isIsolated,
  };
}

export const DEFAULT_RUNTIME_PATHS = createRuntimePaths();

export function resolveRuntimePaths(rp) {
  if (!rp) return DEFAULT_RUNTIME_PATHS;
  if (rp.runtimePaths && typeof rp.runtimePaths === 'object') {
    return resolveRuntimePaths(rp.runtimePaths);
  }
  if (rp.runsDir && rp.locksDir && rp.agyBrainDir && rp.codexSessionsDir) return rp;
  return createRuntimePaths(rp);
}

/**
 * Normalizes a workspace path consistently across platforms (strips Win32 `\\?\` prefix,
 * normalizes Windows drive letter to uppercase for reliable comparison & Codex `cwd` matching).
 */
export function isAbsoluteWorkspacePath(raw) {
  const s = String(raw || '').trim().replace(/^\\\\\?\\/, '');
  if (!s) return false;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^\\\\[^\\]+\\[^\\]+/.test(s)) return true;
  if (process.platform !== 'win32' && s.startsWith('/')) return true;
  return false;
}

export function normalizeWorkspacePath(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let stripped = s.replace(/^\\\\\?\\/, '');
  if (process.platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(stripped)) {
    stripped = stripped.replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[a-z]:/.test(stripped)) {
      stripped = stripped[0].toUpperCase() + stripped.slice(1);
    }
    return stripped;
  }
  return path.resolve(stripped).replace(/\/+$/, '');
}

export function workspacePathsEqual(a, b) {
  const na = normalizeWorkspacePath(a);
  const nb = normalizeWorkspacePath(b);
  if (!na || !nb) return false;
  if (process.platform === 'win32' || /^[A-Z]:\\/.test(na) || /^[A-Z]:\\/.test(nb)) {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return na === nb;
}

export function isPathInsideDir(targetPath, rootDir) {
  const nt = normalizeWorkspacePath(targetPath);
  const nr = normalizeWorkspacePath(rootDir);
  if (!nt || !nr) return false;
  if (process.platform === 'win32' || /^[A-Z]:\\/.test(nr)) {
    const tl = nt.toLowerCase();
    const rl = nr.toLowerCase();
    return tl === rl || tl.startsWith(`${rl}\\`);
  }
  return nt === nr || nt.startsWith(`${nr}/`);
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Crash-safe atomic JSON write: writes complete content + fsync to unique `.tmp`,
 * then atomically renames with 5-attempt exponential backoff (20-320ms) on transient
 * Windows EPERM/EBUSY/EACCES. Always cleans `.tmp` on failure and NEVER falls back
 * to truncating `copyFile`.
 */
export async function writeTextAtomic(filePath, textPayload) {
  await ensureDir(path.dirname(filePath));
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${filePath}.${nonce}.tmp`;
  const payload = String(textPayload ?? '');

  let fh;
  try {
    fh = await fs.open(tmp, 'w', 0o600);
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  await fh.close();

  const delays = [20, 40, 80, 160, 320];
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      await fs.rename(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt >= delays.length) {
        break;
      }
      await sleepMs(delays[attempt]);
    }
  }
  await fs.unlink(tmp).catch(() => {});
  throw lastErr;
}

export async function writeJsonAtomic(filePath, data) {
  return writeTextAtomic(filePath, JSON.stringify(data, null, 2));
}

/**
 * Atomic non-overwriting JSON publish (`write + fsync + fs.link`, R2-25):
 * Guarantees immutable terminal command results & exclusive command claims can NEVER be overwritten.
 */
export async function writeJsonExclusiveAtomic(filePath, data) {
  await ensureDir(path.dirname(filePath));
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${filePath}.${nonce}.tmp`;
  const payload = JSON.stringify(data, null, 2);

  let fh;
  try {
    fh = await fs.open(tmp, 'w', 0o600);
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  await fh.close();

  try {
    await fs.link(tmp, filePath);
    return { written: true, alreadyExists: false };
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { written: false, alreadyExists: true };
    }
    throw err;
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

/**
 * Shared realpath containment guard (R2-28):
 * Prevents Windows directory junctions or symlinks on intermediate directories (e.g. `_local`)
 * from redirecting destructive deletions outside the authorized workspace or state root.
 */
export async function resolveRealPathInsideRoot(candidatePath, authorizedRoot, { allowFile = false } = {}) {
  if (!candidatePath || !authorizedRoot) return { ok: false, reason: 'missing_path' };
  try {
    const lst = await fs.lstat(candidatePath);
    if (lst.isSymbolicLink()) return { ok: false, reason: 'target_is_symlink' };
    if (!allowFile && !lst.isDirectory()) return { ok: false, reason: 'target_not_dir' };
    const realRoot = await fs.realpath(authorizedRoot);
    const realTarget = await fs.realpath(candidatePath);
    if (!isPathInsideDir(realTarget, realRoot)) {
      return { ok: false, reason: 'realpath_outside_authorized_root', realTarget, realRoot };
    }
    return { ok: true, realTarget, realRoot };
  } catch (err) {
    return { ok: false, reason: err?.code || 'stat_failed' };
  }
}

/**
 * Shared single-entry ownership guard for managed Review Hub artifact directories.
 * Strictly requires `^rh-YYYYMMDD-<hex>$` naming (never matches `designs/` or arbitrary folders)
 * and prevents symlink/Windows-junction escape when verifying against an authorized root (R2-28).
 */
export async function isManagedRunArtifactDir(dirName, fullPath, expectedParentDir = null, authorizedRoot = null) {
  const name = String(dirName || '').trim();
  if (!MANAGED_RUN_ID_RE.test(name)) return false;
  if (!fullPath) return false;
  try {
    const lst = await fs.lstat(fullPath);
    if (!lst.isDirectory() || lst.isSymbolicLink()) return false;
    if (expectedParentDir) {
      const checkParent = await resolveRealPathInsideRoot(fullPath, expectedParentDir);
      if (!checkParent.ok) return false;
    }
    if (authorizedRoot) {
      const checkRoot = await resolveRealPathInsideRoot(fullPath, authorizedRoot);
      if (!checkRoot.ok) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function readHubSettings(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const raw = await readJsonSafe(rp.settingsPath, {});
  return raw && typeof raw === 'object' ? raw : {};
}

export async function updateHubSettings(patch, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const prev = await readHubSettings(rp);
  const next = { ...prev, ...(patch || {}), updatedAt: new Date().toISOString() };
  await writeJsonAtomic(rp.settingsPath, next);
  return next;
}

export function getRunArtifactsDir(workspacePath, runId, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (workspacePath) {
    return path.join(workspacePath, '_local', 'review-hub', runId);
  }
  return path.join(rp.stateDir, 'artifacts', runId);
}

export async function resolveDefaultWorkspace(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (process.env.REVIEW_HUB_DEFAULT_WORKSPACE) {
    return normalizeWorkspacePath(process.env.REVIEW_HUB_DEFAULT_WORKSPACE);
  }
  const rp = resolveRuntimePaths(runtimePaths);
  const settings = await readJsonSafe(rp.settingsPath, null);
  if (settings?.defaultWorkspace && typeof settings.defaultWorkspace === 'string' && settings.defaultWorkspace.trim()) {
    return normalizeWorkspacePath(settings.defaultWorkspace.trim());
  }
  if (rp.defaultWorkspace && typeof rp.defaultWorkspace === 'string' && rp.defaultWorkspace.trim()) {
    return normalizeWorkspacePath(rp.defaultWorkspace.trim());
  }
  return '';
}

export async function resolveDefaultProjectId(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (process.env.REVIEW_HUB_PROJECT_ID) {
    return String(process.env.REVIEW_HUB_PROJECT_ID).trim();
  }
  const rp = resolveRuntimePaths(runtimePaths);
  const settings = await readJsonSafe(rp.settingsPath, null);
  if (settings?.defaultProjectId && typeof settings.defaultProjectId === 'string' && settings.defaultProjectId.trim()) {
    return settings.defaultProjectId.trim();
  }
  if (rp.defaultProjectId && typeof rp.defaultProjectId === 'string' && rp.defaultProjectId.trim()) {
    return rp.defaultProjectId.trim();
  }
  return '';
}
