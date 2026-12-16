import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn } from 'node:child_process';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  buildCodexSpawnSpec,
  normalizeWorkspacePath,
  isAbsoluteWorkspacePath,
  normalizeCodexServiceTier,
  listCodexModels,
} from '../paths.mjs';
import {
  execFileAsync,
  CODEX_READONLY_DISABLED_FEATURES,
  getProcessFingerprint,
  killProcessTree,
  attachWindowsJobContainment,
} from './process-guard.mjs';

// =============================================================================
// Codex Read-Only Surface Proof & Official `app-server` JSON-RPC v2
// =============================================================================

/**
 * Emits Codex CLI `-c` disable flags for a table section (`plugins` or `mcp_servers`) (R1-7).
 * Empirically verified against real `codex.exe`:
 *  - `-c path=toml_value` splits `path` literally on `.` WITHOUT TOML unquoting (so `plugins."a@b".enabled=false`
 *    creates a bogus quoted key and leaves `a@b` enabled!).
 *  - For keys containing no `.` / `=` / `"` / `\` / newline (including `@`, spaces, `:`, `/`), unquoted
 *    `section.<key>.enabled=false` works cleanly.
 *  - When ANY key in the section contains `.` / `=` / `"` / `\` / newline, emit ONE merged inline TOML table
 *    override (`section={ "k1" = { enabled = false }, ... }`) whose RHS is parsed by Codex's full TOML parser
 *    and deep-merges cleanly without clobbering allowlisted sibling entries or existing server commands.
 */
function appendCodexSectionDisableFlags(flags, sectionName, keys) {
  const uniqueKeys = Array.from(new Set((keys || []).map((k) => String(k || '').trim()).filter(Boolean)));
  if (uniqueKeys.length === 0) return;
  const needsInlineTable = uniqueKeys.some((k) => /[.=\\"\r\n]/.test(k));
  if (needsInlineTable) {
    const entries = uniqueKeys.map((k) => `${JSON.stringify(k)} = { enabled = false }`).join(', ');
    flags.push('-c', `${sectionName}={ ${entries} }`);
    return;
  }
  for (const k of uniqueKeys) {
    flags.push('-c', `${sectionName}.${k}.enabled=false`);
  }
}

function parseTomlLeadingKey(str) {
  const s = String(str || '').trimStart();
  if (!s) return null;
  if (s[0] === '"') {
    const m = s.match(/^"((?:\\.|[^"\\])+)"(.*)$/);
    if (!m) return null;
    try {
      return { key: JSON.parse(`"${m[1]}"`), rest: m[2] };
    } catch {
      return { key: m[1], rest: m[2] };
    }
  }
  if (s[0] === "'") {
    const m = s.match(/^'([^']+)'(.*)$/);
    if (!m) return null;
    return { key: m[1], rest: m[2] };
  }
  const m = s.match(/^([A-Za-z0-9_-]+)(.*)$/);
  if (!m) return null;
  return { key: m[1], rest: m[2] };
}

function stripTomlInlineComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

export function collectTomlExternalSurface(rawToml = '') {
  const mcps = new Set();
  const plugins = new Set();
  let hasNotify = false;
  let unparseableExternalSurface = false;
  let currentRootSection = '';

  for (const rawLine of String(rawToml || '').split(/\r?\n/)) {
    const line = stripTomlInlineComment(rawLine);
    if (!line) continue;

    // Table header `[...]` or array-of-tables `[[...]]`
    const tblMatch = line.match(/^\[\[?\s*(.+?)\s*\]\]?$/);
    if (tblMatch) {
      const inner = tblMatch[1].trim();
      const first = parseTomlLeadingKey(inner);
      if (!first) {
        if (/\b(?:mcp_servers|plugins)\b/.test(inner)) unparseableExternalSurface = true;
        currentRootSection = '';
        continue;
      }
      if (first.key === 'plugins' || first.key === 'mcp_servers') {
        const rest = first.rest.trim();
        if (!rest) {
          currentRootSection = first.key;
        } else if (rest.startsWith('.')) {
          const second = parseTomlLeadingKey(rest.slice(1));
          if (second?.key) {
            if (first.key === 'plugins') plugins.add(second.key);
            else mcps.add(second.key);
          } else {
            unparseableExternalSurface = true;
          }
          currentRootSection = `${first.key}.__sub__`;
        } else {
          unparseableExternalSurface = true;
          currentRootSection = '';
        }
      } else {
        currentRootSection = first.key;
      }
      continue;
    }

    // Key-value assignment (top-level ONLY for root `notify`, `mcp_servers`, `plugins` — NEVER match `[features]\nplugins = true/false`! R1-3)
    if (currentRootSection === '' && /^notify\s*=/.test(line) && !/^notify\s*=\s*\[\s*\]/.test(line)) {
      hasNotify = true;
    }
    const first = parseTomlLeadingKey(line);
    if (!first) {
      if (
        currentRootSection === 'mcp_servers' ||
        currentRootSection === 'plugins' ||
        (currentRootSection === '' && /\b(?:mcp_servers|plugins)\b/.test(line))
      ) {
        unparseableExternalSurface = true;
      }
      continue;
    }

    // Direct entries inside `[mcp_servers]` or `[plugins]` root tables (R1-7, R2-7)
    if (currentRootSection === 'mcp_servers' || currentRootSection === 'plugins') {
      if (first.rest.trimStart().startsWith('=') || first.rest.trimStart().startsWith('.')) {
        if (currentRootSection === 'plugins') plugins.add(first.key);
        else mcps.add(first.key);
      } else {
        unparseableExternalSurface = true;
      }
      continue;
    }

    // Dotted keys or inline tables at top level ONLY: `mcp_servers.foo = { ... }`, `plugins."a@b".enabled = true` (R1-3, R2-24)
    if (currentRootSection === '' && (first.key === 'mcp_servers' || first.key === 'plugins')) {
      const rest = first.rest.trimStart();
      if (rest.startsWith('.')) {
        const second = parseTomlLeadingKey(rest.slice(1));
        if (second?.key) {
          if (first.key === 'plugins') plugins.add(second.key);
          else mcps.add(second.key);
        } else {
          unparseableExternalSurface = true;
        }
      } else if (rest.startsWith('=')) {
        const val = rest.slice(1).trim();
        if (val !== '{}' && val !== '{ }') {
          // Inline table `mcp_servers = { foo = { ... }, "bar" = { ... } }` with TOML string-aware delimiter tracking (R1-3, R2-24)
          if (val.startsWith('{') && val.endsWith('}')) {
            const cursor = val.slice(1, -1).trim();
            let extractedAny = false;
            let depth = 0;
            let inDouble = false;
            let inSingle = false;
            let escaped = false;
            let tokenStart = 0;
            const entries = [];
            for (let i = 0; i <= cursor.length; i++) {
              const ch = cursor[i];
              if (i < cursor.length) {
                if (inDouble) {
                  if (escaped) escaped = false;
                  else if (ch === '\\') escaped = true;
                  else if (ch === '"') inDouble = false;
                  continue;
                }
                if (inSingle) {
                  if (ch === "'") inSingle = false;
                  continue;
                }
                if (ch === '"') {
                  inDouble = true;
                  continue;
                }
                if (ch === "'") {
                  inSingle = true;
                  continue;
                }
                if (ch === '{' || ch === '[') {
                  depth++;
                  continue;
                }
                if (ch === '}' || ch === ']') {
                  depth--;
                  if (depth < 0) {
                    unparseableExternalSurface = true;
                    break;
                  }
                  continue;
                }
              }
              if ((ch === ',' || i === cursor.length) && depth === 0 && !inDouble && !inSingle) {
                const seg = cursor.slice(tokenStart, i).trim();
                if (seg) entries.push(seg);
                tokenStart = i + 1;
              }
            }
            if (inDouble || inSingle || depth !== 0) {
              unparseableExternalSurface = true;
            }
            for (const seg of entries) {
              const segKey = parseTomlLeadingKey(seg);
              if (segKey?.key) {
                extractedAny = true;
                if (first.key === 'plugins') plugins.add(segKey.key);
                else mcps.add(segKey.key);
              } else {
                unparseableExternalSurface = true;
              }
            }
            if (!extractedAny && cursor.length > 0) unparseableExternalSurface = true;
          } else {
            unparseableExternalSurface = true;
          }
        }
      } else {
        unparseableExternalSurface = true;
      }
    }
  }
  return { mcps: Array.from(mcps), plugins: Array.from(plugins), hasNotify, unparseableExternalSurface };
}

export async function collectCodexConfigLayers({ codexHomeDir, workspacePath, systemCodexDir = '' }) {
  const configPaths = [];
  const hooksPaths = [];
  if (systemCodexDir) {
    configPaths.push(path.join(systemCodexDir, 'config.toml'));
    hooksPaths.push(path.join(systemCodexDir, 'hooks.json'));
  }
  if (codexHomeDir) {
    configPaths.push(path.join(codexHomeDir, 'config.toml'));
    hooksPaths.push(path.join(codexHomeDir, 'hooks.json'));
  }

  if (workspacePath) {
    // Walk ALL ancestor directories up to filesystem root (no artificial 6-level cap! R2-7)
    let cur = path.resolve(workspacePath);
    const visited = new Set();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      configPaths.push(path.join(cur, '.codex', 'config.toml'));
      hooksPaths.push(path.join(cur, '.codex', 'hooks.json'));
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  const mcps = new Set();
  const plugins = new Set();
  let hasNotify = false;
  let unparseableExternalSurface = false;
  const existingHooksFiles = [];
  const readErrors = [];

  for (const cp of configPaths) {
    try {
      const raw = await fs.readFile(cp, 'utf8');
      const parsed = collectTomlExternalSurface(raw);
      for (const m of parsed.mcps) mcps.add(m);
      for (const p of parsed.plugins) plugins.add(p);
      if (parsed.hasNotify) hasNotify = true;
      if (parsed.unparseableExternalSurface) {
        unparseableExternalSurface = true;
        readErrors.push(`配置文件存在无法静态穷举的外部插件/MCP写法：${cp}`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        readErrors.push(`读取配置文件失败 ${cp} (${err?.code || err?.message || 'IO_ERROR'})`);
      }
    }
  }
  for (const hp of hooksPaths) {
    try {
      await fs.access(hp);
      existingHooksFiles.push(hp);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        readErrors.push(`检查 hooks.json 失败 ${hp} (${err?.code || err?.message || 'IO_ERROR'})`);
      }
    }
  }
  return {
    mcps: Array.from(mcps),
    plugins: Array.from(plugins),
    hasNotify,
    unparseableExternalSurface,
    existingHooksFiles,
    readErrors,
  };
}

/**
 * Shared read-only override flag builder for BOTH `app-server` and `exec` channels (R1-1, R2-44).
 * Strictly uses `-c` overrides (NEVER `--disable`, which crashes older Codex CLIs with exit 1!).
 * Disables ALL non-allowlisted external MCP servers (default allowlist `[]`), ALL plugins,
 * `notify=[]`, `hooks=false`, `remote_plugin=false`, `apps=false`, `computer_use=false`, `browser_use*=false`.
 */
export async function buildCodexReadonlyDisableFlags(
  configPathOrOpts = {},
  { readonlyMcpAllowlist = [] } = {},
) {
  let codexHomeDir = DEFAULT_RUNTIME_PATHS.codexHomeDir;
  let systemCodexDir = DEFAULT_RUNTIME_PATHS.systemCodexDir;
  let workspacePath = '';
  let allowlist = readonlyMcpAllowlist;

  if (typeof configPathOrOpts === 'string') {
    codexHomeDir = path.dirname(configPathOrOpts);
    systemCodexDir = '';
  } else if (configPathOrOpts && typeof configPathOrOpts === 'object') {
    if (configPathOrOpts.codexHomeDir) codexHomeDir = configPathOrOpts.codexHomeDir;
    if (configPathOrOpts.systemCodexDir !== undefined) systemCodexDir = configPathOrOpts.systemCodexDir;
    else if (configPathOrOpts.codexHomeDir && configPathOrOpts.codexHomeDir !== DEFAULT_RUNTIME_PATHS.codexHomeDir) {
      systemCodexDir = path.join(configPathOrOpts.codexHomeDir, '__system_codex__');
    }
    if (configPathOrOpts.workspacePath) workspacePath = configPathOrOpts.workspacePath;
    if (Array.isArray(configPathOrOpts.readonlyMcpAllowlist)) allowlist = configPathOrOpts.readonlyMcpAllowlist;
  }

  const allowSet = new Set((allowlist || []).map((s) => String(s || '').trim()).filter(Boolean));
  const flags = ['-c', 'notify=[]'];
  for (const feat of CODEX_READONLY_DISABLED_FEATURES) {
    flags.push('-c', `features.${feat}=false`);
  }

  const layers = await collectCodexConfigLayers({ codexHomeDir, systemCodexDir, workspacePath });
  appendCodexSectionDisableFlags(flags, 'plugins', layers.plugins);
  appendCodexSectionDisableFlags(
    flags,
    'mcp_servers',
    (layers.mcps || []).filter((mcpName) => !allowSet.has(mcpName)),
  );
  return flags;
}

/**
 * Single authoritative read-only startup flags builder shared across ALL read-only
 * `CodexAppServerClient` instances (turns, CLI probes, cleanup Option A checks, & thread archive) (R1-3, R2-3).
 */
export async function buildCodexReadonlyStartupFlags({
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  workspacePath = '',
  readonlyMcpAllowlist = [],
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths);
  const disableFlags = await buildCodexReadonlyDisableFlags(
    {
      codexHomeDir: rp.codexHomeDir,
      systemCodexDir: rp.systemCodexDir,
      workspacePath,
      readonlyMcpAllowlist,
    },
    { readonlyMcpAllowlist },
  );
  return [
    '-c',
    'sandbox_mode="read-only"',
    '-c',
    'approval_policy="never"',
    ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
    ...disableFlags,
  ];
}

/**
 * Reads top-level `sandbox_mode` EXCLUSIVELY from the user's global `${codexHomeDir}/config.toml`
 * (NEVER from repo-local `.codex/config.toml`!).
 * Used ONLY on explicitly writable (`workspace-write`) turns so users who opted into
 * `sandbox_mode = "danger-full-access"` on desktop don't hit Windows `unelevated` restricted-token
 * `spawn EPERM` / ACL `PermissionError` during project checks; `read-only` turns NEVER consult this!
 */
export async function readUserGlobalCodexSandboxMode(codexHomeDir = DEFAULT_RUNTIME_PATHS.codexHomeDir) {
  if (!codexHomeDir) return '';
  const cfgPath = path.join(codexHomeDir, 'config.toml');
  let raw = '';
  try {
    raw = await fs.readFile(cfgPath, 'utf8');
  } catch {
    return '';
  }
  for (const rawLine of String(raw || '').split(/\r?\n/)) {
    const line = stripTomlInlineComment(rawLine);
    if (!line) continue;
    // Stop at first `[table]` header: only top-level `sandbox_mode` is authoritative
    if (line.startsWith('[')) break;
    const m = line.match(/^sandbox_mode\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/);
    if (m) {
      const val = String(m[1] || m[2] || '').trim();
      if (val === 'danger-full-access' || val === 'workspace-write' || val === 'read-only') {
        return val;
      }
    }
  }
  return '';
}

/**
 * Unified slot option resolver shared across `app-server` and `exec` channels.
 */
export async function resolveCodexTurnOptions(
  endpoint,
  effectiveWritePolicy = 'read-only',
  { workspacePath = '', runtimePaths = DEFAULT_RUNTIME_PATHS, readonlyMcpAllowlist = [] } = {},
) {
  const rp = resolveRuntimePaths(runtimePaths);
  const isWritable = effectiveWritePolicy === 'workspace-write';
  let model = String(endpoint?.model || '').trim();
  if (!model) {
    const discovered = await listCodexModels(rp).catch(() => []);
    model = discovered[0]?.slug || 'gpt-6.3-astra';
  }
  const effort = endpoint?.effort || 'ultra';
  const serviceTier = normalizeCodexServiceTier(endpoint?.serviceTier);
  const explicitWs = isAbsoluteWorkspacePath(workspacePath || '') ? normalizeWorkspacePath(workspacePath) : '';
  if (isWritable && !explicitWs) {
    const err = new Error('可写 Codex 任务必须先指定明确的绝对工作区目录，已拒绝空路径、相对路径或回落到后台进程默认目录');
    err.pauseKind = 'workspace_required';
    err.code = 'WORKSPACE_REQUIRED';
    throw err;
  }
  const cwd = explicitWs || normalizeWorkspacePath(rp.defaultWorkspace || process.cwd());
  const userGlobalSandboxMode = isWritable ? await readUserGlobalCodexSandboxMode(rp.codexHomeDir) : '';
  const useDangerFullAccess = isWritable && userGlobalSandboxMode === 'danger-full-access';
  const sandboxMode = !isWritable ? 'read-only' : useDangerFullAccess ? 'danger-full-access' : 'workspace-write';
  const readonlyFlags =
    sandboxMode === 'read-only'
      ? await buildCodexReadonlyDisableFlags(
          {
            codexHomeDir: rp.codexHomeDir,
            systemCodexDir: rp.systemCodexDir,
            workspacePath: cwd,
            readonlyMcpAllowlist,
          },
          { readonlyMcpAllowlist },
        )
      : [];
  const startupFlags = [
    '-c',
    `sandbox_mode="${sandboxMode}"`,
    '-c',
    'approval_policy="never"',
    '-c',
    `model_reasoning_effort="${effort}"`,
    ...(serviceTier ? ['-c', `service_tier="${serviceTier}"`] : []),
    // On Windows headless app-server/exec runs under restricted sandboxes (`read-only` / `workspace-write`),
    // desktop `[windows] sandbox = "elevated"` cannot display UAC without sandbox service and fails with
    // `orchestrator_helper_exit_nonzero`; force `"unelevated"` there. When a writable turn explicitly honors
    // user's global `sandbox_mode = "danger-full-access"`, no Windows sandbox wrapper is needed.
    ...(process.platform === 'win32' && !useDangerFullAccess ? ['-c', 'windows.sandbox="unelevated"'] : []),
    ...readonlyFlags,
  ];
  const sandboxPolicy =
    sandboxMode === 'read-only'
      ? { type: 'readOnly', networkAccess: false }
      : sandboxMode === 'danger-full-access'
        ? { type: 'dangerFullAccess' }
        : { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false };

  return {
    sandboxMode,
    sandboxPolicy,
    model,
    effort,
    serviceTier,
    cwd,
    readonlyFlags,
    startupFlags,
    readonlyMcpAllowlist,
  };
}

/**
 * Strict JSON-RPC v2 stdio client for `codex app-server`:
 *  - Handles `id === 0` via `hasOwnProperty(msg, 'id')` (NEVER truthy `if (msg.id)`)
 *  - Flushes trailing `lineBuf` on `close`/EOF
 *  - Complete `initialize(experimentalApi: true)` -> `initialized` handshake
 *  - Version-adapted declines for all 10 ServerRequests (including `elicitation` `{ action: 'decline', content: null }`)
 */
export class CodexAppServerClient {
  constructor({
    codexExe,
    startupFlags = [],
    cwd,
    env = process.env,
    approvalStyle = 'v2_object_denied',
    onNotification = null,
    onServerRequest = null,
    onExit = null,
  }) {
    this.codexExe = codexExe;
    this.startupFlags = startupFlags;
    this.cwd = cwd;
    this.env = env;
    this.approvalStyle = approvalStyle;
    this.onNotification = onNotification;
    this.onServerRequest = onServerRequest;
    this.onExit = onExit;

    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.lineBuf = '';
    this.stderrTail = '';
    // Split transport-pipe closure vs actual OS process exit so EPIPE NEVER spoofs `rootStopped: true` (R2-15)!
    this.transportClosed = false;
    this.processExited = false;
    this.exitCode = null;
    this.jobContainment = null;
  }

  async start({ attachJobObject = false } = {}) {
    const spec = buildCodexSpawnSpec(this.codexExe, [...this.startupFlags, 'app-server']);
    this.child = spawn(spec.cmd, spec.args, {
      cwd: this.cwd || undefined,
      env: this.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.lineBuf += stdoutDecoder.write(chunk);
      const lines = this.lineBuf.split(/\r?\n/);
      this.lineBuf = lines.pop() || '';
      for (const line of lines) this._handleLine(line);
    });
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + stderrDecoder.write(chunk)).slice(-2500);
    });
    this.child.on('error', (err) => {
      if (err && typeof err === 'object') err.transportClosed = true;
      this.transportClosed = true;
      // Only mark processExited if spawn failed before an OS process existed
      if (!this.child?.pid) this.processExited = true;
      this._rejectAll(err);
    });
    // Handle broken-pipe / EPIPE on stdin so async stream errors NEVER crash the orchestrator via uncaughtException (R2-10),
    // while keeping `processExited` false until the OS child process actually terminates (R2-15)!
    this.child.stdin?.on('error', (err) => {
      if (err && typeof err === 'object') err.transportClosed = true;
      this.transportClosed = true;
      this._rejectAll(err);
    });
    this.child.on('exit', (code) => {
      this.processExited = true;
      if (this.exitCode === null && typeof code === 'number') this.exitCode = code;
    });
    this.child.on('close', (code) => {
      this.lineBuf += stdoutDecoder.end();
      this.stderrTail = (this.stderrTail + stderrDecoder.end()).slice(-2500);
      if (this.lineBuf.trim()) {
        this._handleLine(this.lineBuf);
        this.lineBuf = '';
      }
      this.transportClosed = true;
      this.processExited = true;
      this.exitCode = code;
      const closeErr = new Error(`codex app-server exited (code ${code}): ${this.stderrTail.trim().slice(0, 260)}`);
      closeErr.transportClosed = true;
      closeErr.exitCode = code;
      this._rejectAll(closeErr);
      this.onExit?.(code, this.stderrTail);
    });

    if (attachJobObject && process.platform === 'win32' && this.child.pid) {
      this.jobContainment = await attachWindowsJobContainment(this.child.pid);
    }

    const fp = this.child.pid ? await getProcessFingerprint(this.child.pid) : null;
    return {
      childPid: this.child.pid || 0,
      pgid: process.platform !== 'win32' ? this.child.pid || 0 : 0,
      processStartTimeMs: fp?.processStartTimeMs || Date.now(),
      exePath: fp?.exePath || this.codexExe,
      jobOrCgroupContained: Boolean(this.jobContainment?.contained),
      containmentMode: this.jobContainment?.mode || (process.platform === 'win32' ? 'windows_no_job_object' : 'uid_env_scan'),
    };
  }

  _handleLine(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || trimmed[0] !== '{') return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    const hasId =
      Object.prototype.hasOwnProperty.call(msg, 'id') &&
      (typeof msg.id === 'number' || typeof msg.id === 'string');
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;

    if (hasId && !hasMethod) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(
            `RPC ${entry.method} failed (${msg.error.code ?? 'err'}): ${msg.error.message || JSON.stringify(msg.error)}`,
          );
          err.rpcCode = msg.error.code;
          err.rpcMessage = String(msg.error.message || '');
          err.rpcData = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    if (hasId && hasMethod) {
      this._handleServerRequest(msg);
      return;
    }

    if (!hasId && hasMethod) {
      this.onNotification?.(msg.method, msg.params || {});
    }
  }

  _handleServerRequest(msg) {
    const { id, method, params } = msg;
    this.onServerRequest?.(method, params, id);

    const sendResult = (result) => {
      if (this.transportClosed || this.processExited || !this.child?.stdin?.writable) return;
      try {
        this.child.stdin.write(JSON.stringify({ id, result }) + '\n', (err) => {
          if (err) {
            err.transportClosed = true;
            this.transportClosed = true;
            this._rejectAll(err);
          }
        });
      } catch {}
    };
    const sendError = (code, message) => {
      if (this.transportClosed || this.processExited || !this.child?.stdin?.writable) return;
      try {
        this.child.stdin.write(JSON.stringify({ id, error: { code, message } }) + '\n', (err) => {
          if (err) {
            err.transportClosed = true;
            this.transportClosed = true;
            this._rejectAll(err);
          }
        });
      } catch {}
    };

    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return sendResult({ decision: 'decline' });
      case 'item/permissions/requestApproval':
        return sendResult({ permissions: {}, scope: 'turn' });
      case 'applyPatchApproval':
      case 'execCommandApproval':
        if (this.approvalStyle === 'legacy_string_denied') {
          return sendResult({ decision: 'denied' });
        }
        return sendResult({
          decision: { denied: { rejection: 'Review Hub unattended mode does not grant approvals' } },
        });
      case 'item/tool/requestUserInput':
        return sendResult({ answers: {} });
      case 'mcpServer/elicitation/request':
        // Official 0.171 schema includes nullable `content: null` (R2-68)
        return sendResult({ action: 'decline', content: null });
      case 'item/tool/call':
        return sendResult({
          success: false,
          contentItems: [
            { type: 'inputText', text: 'Review Hub unattended mode does not execute dynamic client tools.' },
          ],
        });
      case 'account/chatgptAuthTokens/refresh':
      default:
        return sendError(-32601, `Review Hub does not handle server request: ${method}`);
    }
  }

  _rejectAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  rpc(method, params = {}, timeoutMs = 15_000) {
    if (this.transportClosed || this.processExited || !this.child?.stdin?.writable) {
      const closedErr = new Error(`codex app-server pipe closed before ${method}`);
      closedErr.transportClosed = true;
      return Promise.reject(closedErr);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new Error(`RPC timeout (${timeoutMs}ms): ${method}`);
        err.isRpcTimeout = true;
        err.rpcMethod = method;
        reject(err);
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', (writeErr) => {
          if (!writeErr) return;
          writeErr.transportClosed = true;
          this.transportClosed = true;
          this._rejectAll(writeErr);
        });
      } catch (err) {
        if (err && typeof err === 'object') err.transportClosed = true;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    if (this.transportClosed || this.processExited || !this.child?.stdin?.writable) return;
    const payload = params === undefined ? { method } : { method, params };
    try {
      this.child.stdin.write(JSON.stringify(payload) + '\n', (writeErr) => {
        if (!writeErr) return;
        writeErr.transportClosed = true;
        this.transportClosed = true;
        this._rejectAll(writeErr);
      });
    } catch (err) {
      if (err && typeof err === 'object') err.transportClosed = true;
      this.transportClosed = true;
      this._rejectAll(err);
    }
  }

  async initialize({ experimentalApi = true, timeoutMs = 10_000 } = {}) {
    const effectiveTimeout = Math.max(100, Number(timeoutMs) || 10_000);
    const res = await this.rpc(
      'initialize',
      {
        clientInfo: { name: 'review-hub', title: 'Review Hub', version: '2.0.0' },
        capabilities: {
          experimentalApi: Boolean(experimentalApi),
          optOutNotificationMethods: [
            'item/commandExecution/outputDelta',
            'item/fileChange/outputDelta',
            'item/reasoning/textDelta',
          ],
        },
      },
      effectiveTimeout,
    );
    this.notify('initialized');
    return res;
  }

  async close({ killTree = true } = {}) {
    // Single-flight idempotent close (R2-11): concurrent abort & catch callers share ONE exact stop/jobReleased proof!
    if (this._closePromise) return this._closePromise;
    this._closePromise = (async () => {
      if (!this.child) return { stopped: true, rootStopped: true, jobReleased: true };
      try { this.child.stdin?.end?.(); } catch {}
      this.transportClosed = true;
      let rootStopped = Boolean(this.processExited);
      if (killTree && !this.processExited && this.child.pid) {
        const killRes = await killProcessTree(this.child, {
          pgid: process.platform !== 'win32' ? this.child.pid : null,
          timeoutMs: 3000,
        });
        rootStopped = Boolean(killRes?.stopped);
      }
      let jobReleased = true;
      if (this.jobContainment?.release) {
        const holder = this.jobContainment;
        this.jobContainment = null;
        const rel = await holder.release().catch(() => ({ released: false }));
        jobReleased = Boolean(rel?.released ?? false);
      }
      const finalRoot = rootStopped || Boolean(this.processExited);
      // Strict descendant-containment proof (R2-11, R2-15): `stopped` requires BOTH real OS process exit AND Job release!
      return { stopped: Boolean(finalRoot && jobReleased), rootStopped: finalRoot, jobReleased };
    })();
    return this._closePromise;
  }
}

// Layer 1: Binary-only protocol capability cache keyed by (exePath, mtimeMs, cliVersion)
const cliCapabilityCache = new Map();

export function clearCodexCliCapabilityCache() {
  cliCapabilityCache.clear();
}

export function getCodexRpcErrorMessage(err) {
  return String(err?.rpcMessage ?? String(err?.message || '').replace(/^RPC\s+\S+\s+failed\s+\([^)]*\):\s*/i, ''));
}

export function isCodexRpcMethodUnsupported(err) {
  return err?.rpcCode === -32601 || /method not found|unknown method/i.test(getCodexRpcErrorMessage(err));
}

export async function probeCodexCliCapabilities(codexExe, { runtimePaths = DEFAULT_RUNTIME_PATHS } = {}) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (!codexExe) return { available: false, supportsAppServer: false, supportsConfigRead: false, configReadSupport: 'unknown', reason: '未找到本机 Codex 可执行文件' };

  let stat;
  try {
    stat = await fs.stat(codexExe);
  } catch {
    return { available: false, supportsAppServer: false, supportsConfigRead: false, configReadSupport: 'unknown', reason: 'Codex 可执行文件不可访问' };
  }

  let versionText = '';
  try {
    const spec = buildCodexSpawnSpec(codexExe, ['--version']);
    const { stdout } = await execFileAsync(spec.cmd, spec.args, { timeout: 5000, windowsHide: true });
    versionText = stdout.trim();
  } catch {
    versionText = 'unknown';
  }

  const cacheKey = `${codexExe}|${stat.mtimeMs}|${versionText}`;
  const cachedEntry = cliCapabilityCache.get(cacheKey);
  if (cachedEntry) {
    if (!cachedEntry.expiresAtMs || Date.now() < cachedEntry.expiresAtMs) {
      return cachedEntry.value;
    }
    cliCapabilityCache.delete(cacheKey);
  }

  const verMatch = versionText.match(/(\d+)\.(\d+)\.(\d+)/);
  const major = verMatch ? Number(verMatch[1]) : 0;
  const minor = verMatch ? Number(verMatch[2]) : 0;
  const isLegacy0140 = major === 0 && minor > 0 && minor < 170;
  const approvalStyle = isLegacy0140 ? 'legacy_string_denied' : 'v2_object_denied';

  // Quick live handshake probe (zero model calls) — reuses full unified read-only startup flags (R1-3, R2-3)
  let supportsAppServer = false;
  let configReadSupport = 'unknown';
  let supportsExperimentalApi = false;
  let userAgent = '';
  const probeStartupFlags = await buildCodexReadonlyStartupFlags({
    runtimePaths: rp,
    workspacePath: rp.tmpBaseDir,
  });
  const client = new CodexAppServerClient({
    codexExe,
    startupFlags: probeStartupFlags,
    cwd: rp.tmpBaseDir,
    env: { ...process.env, CODEX_HOME: rp.codexHomeDir },
    approvalStyle,
  });
  try {
    await client.start();
    const init = await client.initialize({ experimentalApi: true });
    supportsAppServer = true;
    supportsExperimentalApi = true;
    userAgent = init?.userAgent || '';
    try {
      await client.rpc('config/read', { includeLayers: false }, 5000);
      configReadSupport = 'supported';
    } catch (err) {
      if (isCodexRpcMethodUnsupported(err)) configReadSupport = 'unsupported';
    }
  } catch (err) {
    supportsAppServer = false;
    const msg = `${err?.message || ''} ${client.stderrTail || ''}`;
    // A transient handshake failure or rejected config argument is not proof of an old CLI.
    if (/\b(?:unrecognized|unknown|unsupported) (?:subcommand|command)\s+['"`]?app-server\b/i.test(msg)) {
      configReadSupport = 'unsupported';
    }
  } finally {
    await client.close().catch(() => {});
  }

  const result = {
    available: true,
    exePath: codexExe,
    versionText,
    major,
    minor,
    isLegacy0140,
    approvalStyle,
    supportsAppServer,
    configReadSupport,
    supportsConfigRead: configReadSupport === 'supported',
    supportsExperimentalApi,
    userAgent,
  };
  // Only cache proven binary capabilities indefinitely; transient handshake glitches expire in 10s (R2-37)!
  const expiresAtMs = configReadSupport === 'unknown' ? Date.now() + 10_000 : 0;
  cliCapabilityCache.set(cacheKey, { value: result, expiresAtMs });
  return result;
}

/**
 * Layer 2: Per-dispatch workspace/channel effective read-only surface verification (R1-1, R2-44).
 * NEVER cached across workspaces! Verifies `sandbox_mode === 'read-only'`, `notify` empty,
 * all dangerous features disabled (incl. `hooks`, `plugins`, `remote_plugin`), and all non-allowlisted MCPs disabled.
 */
export async function verifyEffectiveCodexReadonlySurface({
  channel = 'app-server',
  client = null,
  workspacePath = '',
  codexHomeDir = DEFAULT_RUNTIME_PATHS.codexHomeDir,
  systemCodexDir = undefined,
  readonlyMcpAllowlist = [],
  cliCaps = null,
}) {
  const allowSet = new Set((readonlyMcpAllowlist || []).map((s) => String(s || '').trim()).filter(Boolean));
  const violations = [];
  const effectiveSystemDir =
    systemCodexDir !== undefined
      ? systemCodexDir
      : codexHomeDir !== DEFAULT_RUNTIME_PATHS.codexHomeDir
        ? path.join(codexHomeDir, '__system_codex__')
        : DEFAULT_RUNTIME_PATHS.systemCodexDir;

  if (channel === 'app-server') {
    if (!client) {
      return { ok: false, pauseKind: 'codex_readonly_surface_unverified', violations: ['missing_app_server_client'] };
    }
    let cfgRes;
    try {
      cfgRes = await client.rpc('config/read', { includeLayers: false, cwd: workspacePath || undefined }, 10_000);
    } catch (err) {
      return {
        ok: false,
        pauseKind: 'codex_readonly_surface_unverified',
        violations: [`config/read 核验失败：${err?.message || String(err)}`],
      };
    }
    const c = cfgRes?.config;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      return {
        ok: false,
        pauseKind: 'codex_readonly_surface_unverified',
        violations: ['config/read 返回缺少有效 config 对象'],
      };
    }
    if (c.sandbox_mode !== 'read-only') {
      violations.push(`sandbox_mode=${String(c.sandbox_mode)}（必须为 read-only）`);
    }
    // Positive verification: notify MUST be explicitly empty array (we pass `-c notify=[]`)
    if (!Array.isArray(c.notify) || c.notify.length > 0) {
      violations.push(`config.notify 未正面证实清空（当前值：${JSON.stringify(c.notify)}）`);
    }
    // Positive verification: features object MUST exist and EVERY dangerous feature MUST be explicitly `false` (R1-3, R2-3)
    if (!c.features || typeof c.features !== 'object' || Array.isArray(c.features)) {
      violations.push('config/read 缺少 features 有效证据对象');
    } else {
      for (const feat of CODEX_READONLY_DISABLED_FEATURES) {
        if (c.features[feat] !== false) {
          violations.push(`features.${feat} 未正面证实禁用（当前：${String(c.features[feat])}）`);
        }
      }
    }
    if (c.mcp_servers !== undefined && (typeof c.mcp_servers !== 'object' || c.mcp_servers === null || Array.isArray(c.mcp_servers))) {
      violations.push('config.mcp_servers 结构异常');
    } else {
      for (const [mcpName, mcpCfg] of Object.entries(c.mcp_servers || {})) {
        if (allowSet.has(mcpName)) continue;
        if (!mcpCfg || mcpCfg.enabled !== false) {
          violations.push(`外部 MCP ${mcpName} 未正面证实禁用`);
        }
      }
    }
    if (c.plugins !== undefined && (typeof c.plugins !== 'object' || c.plugins === null || Array.isArray(c.plugins))) {
      violations.push('config.plugins 结构异常');
    } else {
      for (const [plugName, plugCfg] of Object.entries(c.plugins || {})) {
        if (!plugCfg || plugCfg.enabled !== false) {
          violations.push(`插件 ${plugName} 未正面证实禁用`);
        }
      }
    }
    return {
      ok: violations.length === 0,
      pauseKind: violations.length ? 'codex_readonly_surface_unverified' : null,
      violations,
    };
  }

  // Static layer check for old CLIs with explicitly unsupported config/read (strict Fail-Closed).
  const layers = await collectCodexConfigLayers({
    codexHomeDir,
    systemCodexDir: effectiveSystemDir,
    workspacePath,
  });
  for (const re of layers.readErrors || []) {
    violations.push(re);
  }
  if (layers.existingHooksFiles.length > 0) {
    violations.push(`检测到宿主 hooks.json（${layers.existingHooksFiles[0]}），旧版 CLI 无法通过 config/read 正面证实已禁用`);
  }
  if (layers.hasNotify) {
    violations.push('检测到 config.notify 外部通知命令，旧版 CLI 无法通过 config/read 正面证实已清空');
  }
  const unallowlistedMcps = (layers.mcps || []).filter((m) => !allowSet.has(m));
  if (unallowlistedMcps.length > 0) {
    violations.push(`检测到外部 MCP（${unallowlistedMcps.join('、')}），旧版 CLI 无法正面证实已禁用`);
  }
  if ((layers.plugins || []).length > 0) {
    violations.push(`检测到已配置插件（${layers.plugins.join('、')}），旧版 CLI 无法正面证实已禁用`);
  }
  return {
    ok: violations.length === 0,
    pauseKind: violations.length ? 'codex_readonly_surface_unverified' : null,
    violations,
    layers,
  };
}

const CODEX_THREAD_WRITER_CONFLICT_RE =
  /already has an active writer|thread-store conflict/i;

/**
 * Single authoritative classifier for Codex 0.173+ `thread-writer-locks` conflicts
 * (e.g. Codex Desktop opened/loaded the thread and holds `~/.codex/thread-writer-locks/<id>.lock`).
 */
export function isCodexThreadWriterConflictError(err, stderrTail = '') {
  const combined = `${err?.message || ''} ${stderrTail || ''}`;
  return CODEX_THREAD_WRITER_CONFLICT_RE.test(combined);
}

/**
 * Layer 3: Target thread evidence capability probe (checks `thread/turns/list` + `thread/items/list` readability).
 */
export async function probeTargetThreadEvidenceCapability(client, threadId) {
  if (!client || !threadId) return { ok: false, reason: 'missing_args' };
  try {
    const turnsRes = await client.rpc('thread/turns/list', { threadId, limit: 5 }, 10_000);
    const turns = Array.isArray(turnsRes?.data) ? turnsRes.data : Array.isArray(turnsRes?.turns) ? turnsRes.turns : [];
    if (turns.length > 0) {
      await client.rpc('thread/items/list', { threadId, turnId: turns[0].id, limit: 5 }, 10_000);
    }
    return { ok: true, turnCountSample: turns.length };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

