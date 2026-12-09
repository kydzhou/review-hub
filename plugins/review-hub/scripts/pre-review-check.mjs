import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  isAbsoluteWorkspacePath,
  normalizeWorkspacePath,
  workspacePathsEqual,
  readHubSettings,
  updateHubSettings,
} from './paths.mjs';

const MAX_OUTPUT_BUFFER_BYTES = 16 * 1024;
const MAX_OUTPUT_TAIL_CHARS = 2400;
const DEFAULT_PRE_REVIEW_TIMEOUT_MS = 120_000;

function killProcessTreeBestEffort(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, () => {});
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already exited
    }
  }
}

const DISABLED_CHECK_KEYWORDS = new Set(['off', 'none', 'false']);
const AUTO_DETECT_NPM_SCRIPTS = ['check', 'typecheck', 'lint'];

function isDisabledCheckCommand(val) {
  return DISABLED_CHECK_KEYWORDS.has(String(val || '').trim().toLowerCase());
}

/**
 * Safe zero-config default detector: checks ONLY `<workspacePath>/package.json` for fast
 * static/consistency scripts (`check` -> `typecheck` -> `lint`). Never blindly guesses
 * heavy `npm test` or unverified Python environments to avoid false blocking.
 */
export async function detectDefaultPreReviewCheckCommand(workspacePath = '') {
  const cleanWs = normalizeWorkspacePath(workspacePath || '');
  if (!isAbsoluteWorkspacePath(cleanWs)) return { command: '', source: 'none' };
  try {
    const raw = await fs.readFile(path.join(cleanWs, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts) ? pkg.scripts : null;
    if (!scripts) return { command: '', source: 'none' };
    for (const scriptName of AUTO_DETECT_NPM_SCRIPTS) {
      const body = typeof scripts[scriptName] === 'string' ? scripts[scriptName].trim() : '';
      if (!body || /^echo\s+.*no\s+test\s+specified/i.test(body)) continue;
      return { command: `npm run ${scriptName}`, source: 'auto_detected' };
    }
  } catch {
    // Missing or unreadable package.json -> stay silent, no false block
  }
  return { command: '', source: 'none' };
}

/**
 * Single authoritative resolver for the pre-review local machine-check command:
 *  1) Explicit per-run `run.preReviewCheckCommand` (`"off"` / `"none"` disables for this run)
 *  2) Per-workspace entry in `settings.json` -> `preReviewCheckCommands[workspacePath]` (`"off"` disables for this workspace)
 *  3) Global fallback `settings.json` -> `preReviewCheckCommand` (`"off"` disables globally)
 *  4) Default smart auto-detection (`package.json` fast scripts: `check` -> `typecheck` -> `lint`)
 */
export async function resolvePreReviewCheckCommand(run, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const runCmd = typeof run?.preReviewCheckCommand === 'string' ? run.preReviewCheckCommand.trim() : '';
  if (runCmd) {
    if (isDisabledCheckCommand(runCmd)) {
      return { command: '', source: 'disabled_on_run' };
    }
    return { command: runCmd, source: 'run' };
  }

  const settings = await readHubSettings(rp).catch(() => ({}));
  const ws = normalizeWorkspacePath(run?.workspacePath || '');
  const map =
    settings?.preReviewCheckCommands && typeof settings.preReviewCheckCommands === 'object'
      ? settings.preReviewCheckCommands
      : null;

  if (ws && map) {
    for (const [key, val] of Object.entries(map)) {
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (workspacePathsEqual(key, ws)) {
        if (isDisabledCheckCommand(trimmed)) {
          return { command: '', source: 'disabled_on_workspace' };
        }
        return { command: trimmed, source: 'workspace_settings' };
      }
    }
  }

  const globalCmd =
    typeof settings?.preReviewCheckCommand === 'string' ? settings.preReviewCheckCommand.trim() : '';
  if (globalCmd) {
    if (isDisabledCheckCommand(globalCmd)) {
      return { command: '', source: 'disabled_global' };
    }
    return { command: globalCmd, source: 'global_settings' };
  }

  if (ws) {
    return detectDefaultPreReviewCheckCommand(ws);
  }
  return { command: '', source: 'none' };
}

/**
 * Persists (or clears when empty) a workspace-scoped `preReviewCheckCommand` in `settings.json`.
 */
export async function saveWorkspacePreReviewCheckCommand({
  workspacePath = '',
  command = '',
  runtimePaths = DEFAULT_RUNTIME_PATHS,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths);
  const normWs = normalizeWorkspacePath(workspacePath || '');
  const cleanCmd = String(command || '').trim();
  const prev = await readHubSettings(rp).catch(() => ({}));

  if (normWs) {
    const prevMap =
      prev?.preReviewCheckCommands && typeof prev.preReviewCheckCommands === 'object'
        ? { ...prev.preReviewCheckCommands }
        : {};
    for (const key of Object.keys(prevMap)) {
      if (workspacePathsEqual(key, normWs)) delete prevMap[key];
    }
    if (cleanCmd) {
      prevMap[normWs] = cleanCmd;
    }
    await updateHubSettings({ preReviewCheckCommands: prevMap }, rp);
    return { workspacePath: normWs, command: cleanCmd };
  }

  await updateHubSettings({ preReviewCheckCommand: cleanCmd }, rp);
  return { workspacePath: '', command: cleanCmd };
}

/**
 * Runs an optional local project check command (e.g. `npm run check`, `pytest -q`) before
 * dispatching paid LLM reviewers, strictly respecting AbortSignal, bounded output, and timeout.
 */
export async function runPreReviewMachineCheck({
  command = '',
  workspacePath = '',
  timeoutMs = DEFAULT_PRE_REVIEW_TIMEOUT_MS,
  signal = null,
} = {}) {
  const cleanCmd = String(command || '').trim();
  const cleanWs = normalizeWorkspacePath(workspacePath || '');
  if (!cleanCmd) {
    return { ok: true, skipped: true, command: '', exitCode: 0, timedOut: false, aborted: false, durationMs: 0, outputTail: '' };
  }
  if (!isAbsoluteWorkspacePath(cleanWs)) {
    return {
      ok: false,
      skipped: false,
      command: cleanCmd,
      exitCode: -1,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      outputTail: '工作区目录不是明确的绝对路径，已跳过并拦截送审前机检。',
    };
  }
  if (signal?.aborted) {
    throw new Error('ABORTED');
  }

  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let tailBuf = '';

    const appendChunk = (chunk) => {
      tailBuf += String(chunk || '');
      if (tailBuf.length > MAX_OUTPUT_BUFFER_BYTES) {
        tailBuf = tailBuf.slice(-MAX_OUTPUT_BUFFER_BYTES);
      }
    };

    // Use Node's native `shell: true` so Windows automatically passes `windowsVerbatimArguments: true`
    // to `cmd.exe /d /s /c` (preserving quoted args like `node -e "..."` / `pytest -k "..."`),
    // while POSIX executes via `/bin/sh -c`.
    const child = spawn(cleanCmd, {
      cwd: cleanWs,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const cleanupListeners = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {}
      }
    };

    const onAbort = () => {
      aborted = true;
      killProcessTreeBestEffort(child.pid);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const effTimeoutMs = Math.max(2000, Math.min(600_000, Number(timeoutMs) || DEFAULT_PRE_REVIEW_TIMEOUT_MS));
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTreeBestEffort(child.pid);
    }, effTimeoutMs);

    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (aborted) {
        reject(new Error('ABORTED'));
        return;
      }
      resolve({
        ok: false,
        skipped: false,
        command: cleanCmd,
        exitCode: -1,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        outputTail: String(err?.message || err || '启动机检命令失败').slice(0, MAX_OUTPUT_TAIL_CHARS),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (aborted) {
        reject(new Error('ABORTED'));
        return;
      }
      const cleanTail = tailBuf
        .replace(/\r\n/g, '\n')
        .replace(/\x1b\[[0-9;]*m/g, '')
        .trim()
        .slice(-MAX_OUTPUT_TAIL_CHARS);
      const exitCode = typeof code === 'number' ? code : timedOut ? 124 : 1;
      const ok = !timedOut && exitCode === 0;
      const outputTail = timedOut
        ? `${cleanTail ? `${cleanTail}\n` : ''}[机检命令运行超过 ${Math.round(effTimeoutMs / 1000)} 秒已自动中止]`
        : cleanTail;
      resolve({
        ok,
        skipped: false,
        command: cleanCmd,
        exitCode,
        timedOut,
        aborted: false,
        durationMs: Date.now() - startedAt,
        outputTail,
      });
    });
  });
}

export function formatPreReviewCheckMarkdown(res, { reportPath = '' } = {}) {
  if (!res || res.skipped) return '';
  const durSec = ((Number(res.durationMs) || 0) / 1000).toFixed(1);
  const lines = [];
  if (res.ok) {
    lines.push('## ✅ 送审前本地机检已通过（0-token 自动校验）');
    lines.push(`- **执行命令**：\`${res.command}\`（耗时 ${durSec}s，退出码 0）`);
    if (reportPath) {
      lines.push(`- **完整输出记录**：\`${String(reportPath).replace(/\\/g, '/')}\``);
    }
    lines.push(
      '- **评审提效提示**：基础语法/校验机检已通过，请把精力聚焦在共享状态、架构单一入口与真实业务逻辑边界，无需重复运行同一条基础检查命令。',
    );
  } else {
    lines.push('## ❌ 送审前本地机检未通过（已拦截送审，0 评审额度消耗）');
    lines.push(
      `- **失败命令**：\`${res.command}\`（退出码 \`${res.exitCode}\`，耗时 ${durSec}s${res.timedOut ? '，超时中止' : ''}）`,
    );
    if (reportPath) {
      lines.push(`- **完整输出记录**：\`${String(reportPath).replace(/\\/g, '/')}\``);
    }
    if (res.outputTail) {
      lines.push('');
      lines.push('### 机检报错摘录');
      lines.push('```text');
      lines.push(res.outputTail);
      lines.push('```');
    }
  }
  return lines.join('\n');
}
