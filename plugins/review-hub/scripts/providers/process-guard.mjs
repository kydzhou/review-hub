import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildAgyLauncherPrompt as _buildAgyLauncherPrompt, buildAgyAutoRetryPrompt as _buildAgyAutoRetryPrompt } from '../prompts.mjs';

export const execFileAsync = promisify(execFile);
export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export const AGY_TERMINAL_STATES = new Set([
  'RUN_STATE_IDLE',
  'RUN_STATE_COMPLETED',
  'RUN_STATE_FAILED',
  'RUN_STATE_CANCELLED',
]);

export function isAgyTerminalState(runState) {
  return typeof runState === 'string' && AGY_TERMINAL_STATES.has(runState);
}

export const CODEX_ALL_SOURCE_KINDS = [
  'cli',
  'vscode',
  'exec',
  'appServer',
  'subAgent',
  'subAgentReview',
  'subAgentCompact',
  'subAgentThreadSpawn',
  'subAgentOther',
  'unknown',
];

export const CODEX_READONLY_SUBAGENT_SOURCES = new Set([
  'subAgent',
  'subAgentReview',
  'subAgentCompact',
  'subAgentThreadSpawn',
  'subAgentOther',
]);

export const CODEX_READONLY_DISABLED_FEATURES = [
  'hooks',
  'plugins',
  'remote_plugin',
  'apps',
  'computer_use',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'in_app_browser',
  'in_app_local_automation',
];

/**
 * Unified single-entry re-execution gate shared across:
 *  - AgY / Codex online auto-wake retries (`mode: 'auto_retry'`)
 *  - Invalid receipt handling (`mode: 'invalid_receipt'`)
 *  - Manual resume / run-from-step / collision recovery (`mode: 'manual_resume'`)
 *  - Cold-start recovery (`mode: 'cold_recovery'`)
 */
export function canReexecuteAttempt(
  attempt,
  mode = 'auto_retry',
  { userConfirmedRecoveryOverride = false, sameConversationContinue = false } = {},
) {
  if (!attempt) {
    return { allowed: true, code: 'no_prior_attempt', reason: '尚无历史尝试记录，可安全执行' };
  }
  if (attempt.settlementState === 'committed_to_history') {
    return { allowed: false, code: 'already_committed', reason: '该尝试已结算入工单历史，禁止重复执行' };
  }

  const writePolicy = attempt.effectiveWritePolicy === 'workspace-write' ? 'workspace-write' : 'read-only';
  const delivery = attempt.deliveryState || 'not_sent';
  const stopState = attempt.executionStopState || 'unverified';

  if (writePolicy === 'read-only') {
    if (delivery === 'not_sent' || stopState === 'confirmed_stopped') {
      return { allowed: true, code: 'readonly_safe', reason: '只读回合未送达或已证实安全停止，允许重跑' };
    }
    return {
      allowed: false,
      code: 'unverified_in_flight',
      reason: '只读回合尚未证实安全停止，暂禁止自动唤醒或重跑',
    };
  }

  // Writable step protection: covers dispatching_unconfirmed / sent_unconfirmed / running / terminal!
  if (delivery === 'not_sent') {
    return { allowed: true, code: 'writable_not_sent', reason: '可写回合正面证实尚未发送字节，可安全重试' };
  }

  if (mode === 'auto_retry') {
    // User-confirmed 2026-12-03 policy: in-conversation transient wake-up ("继续剩余工作") on a writable
    // AgY conversation is allowed ONLY when the original turn is positively confirmed stopped (`confirmed_stopped`,
    // i.e. RUN_STATE_IDLE + confirmed_empty background tasks). Whole-step re-dispatch or unverified stop stays blocked!
    if (sameConversationContinue && delivery !== 'terminal') {
      if (stopState === 'confirmed_stopped') {
        return {
          allowed: true,
          code: 'writable_same_conv_continue',
          reason: '原可写对话已证实彻底空闲且无在途后台任务，允许在同对话安全唤醒续跑剩余工作',
        };
      }
      return {
        allowed: false,
        code: 'unverified_in_flight',
        reason: '原可写对话尚未证实安全停止或仍有后台任务，暂禁止自动唤醒',
      };
    }
    return {
      allowed: false,
      code: 'writable_effect_unknown',
      reason: '可写回合已进入投递或执行阶段，严禁跨会话或未经停机确认盲目重发',
    };
  }

  if (userConfirmedRecoveryOverride === true) {
    if (stopState === 'confirmed_stopped') {
      return {
        allowed: true,
        code: 'user_confirmed_override',
        reason: '原可写回合已证实停止且用户已核对工作区并显式确认重跑',
      };
    }
    return {
      allowed: false,
      code: 'unverified_in_flight',
      reason: '原可写回合尚未证实停止，请先核查停机状态后再确认恢复',
    };
  }

  if (delivery === 'terminal' && stopState === 'confirmed_stopped') {
    return {
      allowed: false,
      code: 'invalid_receipt_writable',
      reason: '可写回合已结束但缺少合法结构化回执，请优先使用只读补回执或在核对工作区后显式确认重跑',
    };
  }

  return {
    allowed: false,
    code: 'effect_unknown',
    reason: '可写回合效果未知或停机未确认，需先核查工作区后再决定补回执或显式确认续做',
  };
}

/**
 * Re-export launcher builders with backward-compatible signatures.
 */
export function buildAgyLauncherPrompt(promptFilePath, opts = {}) {
  return _buildAgyLauncherPrompt(promptFilePath, opts);
}

export function buildAgyAutoRetryPrompt(promptFilePath, opts = {}) {
  return _buildAgyAutoRetryPrompt(promptFilePath, {
    retryNum: opts.retryNum ?? opts.attempt ?? 1,
    maxRetries: opts.maxRetries ?? opts.maxAttempts ?? 3,
    expectStructuredJson: opts.expectStructuredJson,
    useResultFile: opts.useResultFile,
    isWritable: Boolean(opts.isWritable),
    retryNonce: opts.retryNonce || opts.attemptNonce || '',
  });
}

/**
 * Classifies transient vs fatal errors (includes Codex camelCase error codes).
 */
export function classifyRetryableError(errorText) {
  const msg = String(errorText || '').trim();
  if (!msg) return { retryable: true, code: 'TRANSIENT_EMPTY' };

  if (
    /unauthorized|forbidden|\b401\b|\b403\b|invalid[_ -]?api[_ -]?key|authentication failed|permission denied|billing|payment required|invalidCredentials|authRequired/i.test(
      msg,
    )
  ) {
    return { retryable: false, code: 'AUTH_ERROR', fatalReason: '鉴权或权限异常' };
  }
  if (
    /quota[_ -]?exceeded|usage[_ -]?limit|usageLimitExceeded|insufficient[_ -]?quota|out of quota|credit balance|rate limit exhausted|quotaExhausted/i.test(
      msg,
    )
  ) {
    return { retryable: false, code: 'QUOTA_EXCEEDED', fatalReason: '额度或配额已用尽' };
  }
  if (
    /context[_ -]?length|contextWindowExceeded|token[_ -]?limit|too many tokens|maximum context|exceeds.*context/i.test(
      msg,
    )
  ) {
    return { retryable: false, code: 'CONTEXT_OVERFLOW', fatalReason: '上下文长度超限' };
  }
  if (
    /unknown flag|unknown feature flag|unrecognized option|unexpected argument|\bENOENT\b|未找到本机|sandboxError|invalidParams/i.test(
      msg,
    )
  ) {
    return { retryable: false, code: 'CLI_CONFIG_ERROR', fatalReason: '启动参数或本机环境异常' };
  }
  return { retryable: true, code: 'PROVIDER_TRANSIENT_ERROR' };
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('ABORTED'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(new Error('ABORTED'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Queries real OS process fingerprint (processStartTimeMs & exePath) so lock takeover
 * and crash recovery NEVER kill or misidentify a recycled PID.
 */
export async function getProcessFingerprint(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return { alive: false, pid: numPid, processStartTimeMs: 0, exePath: '' };

  try {
    process.kill(numPid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { alive: false, pid: numPid, processStartTimeMs: 0, exePath: '' };
    }
    // EPERM means process exists but owned by another user
  }

  if (process.platform === 'win32') {
    try {
      const cmd = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${numPid}" -ErrorAction SilentlyContinue; if ($p) { @{ pid=$p.ProcessId; start=$p.CreationDate.ToUniversalTime().ToString('o'); exe=$p.ExecutablePath } | ConvertTo-Json -Compress }`;
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', cmd], {
        timeout: 4000,
        windowsHide: true,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return { alive: false, pid: numPid, processStartTimeMs: 0, exePath: '' };
      const obj = JSON.parse(trimmed);
      return {
        alive: true,
        pid: numPid,
        processStartTimeMs: obj.start ? Date.parse(obj.start) || 0 : 0,
        exePath: String(obj.exe || ''),
      };
    } catch {
      return { alive: true, pid: numPid, processStartTimeMs: 0, exePath: '', fingerprintUnreadable: true };
    }
  }

  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(numPid), '-o', 'lstart=,comm='], {
      timeout: 3000,
    });
    const trimmed = stdout.trim();
    if (!trimmed) return { alive: false, pid: numPid, processStartTimeMs: 0, exePath: '' };
    const m = trimmed.match(/^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/);
    return {
      alive: true,
      pid: numPid,
      processStartTimeMs: m ? Date.parse(m[1]) || 0 : 0,
      exePath: m ? m[2].trim() : trimmed,
    };
  } catch {
    return { alive: false, pid: numPid, processStartTimeMs: 0, exePath: '' };
  }
}

export async function isProcessAliveWithFingerprint(expected) {
  if (!expected?.pid) return { alive: false, identityStatus: 'exited', reason: 'no_pid' };
  const live = await getProcessFingerprint(expected.pid);
  if (!live.alive) return { alive: false, identityStatus: 'exited', reason: 'pid_exited' };
  if (live.fingerprintUnreadable) {
    return { alive: true, identityStatus: 'unknown', reason: 'fingerprint_unreadable' };
  }
  if (
    expected.processStartTimeMs &&
    live.processStartTimeMs &&
    Math.abs(live.processStartTimeMs - expected.processStartTimeMs) > 5000
  ) {
    return { alive: false, identityStatus: 'exited', reason: 'pid_recycled_start_time' };
  }
  if (
    expected.exePath &&
    live.exePath &&
    path.basename(expected.exePath).toLowerCase() !== path.basename(live.exePath).toLowerCase()
  ) {
    return { alive: false, identityStatus: 'exited', reason: 'pid_recycled_exe' };
  }
  // If expected carries identity fields and live couldn't supply either of them, stay conservative
  if ((expected.processStartTimeMs && !live.processStartTimeMs) && (expected.exePath && !live.exePath)) {
    return { alive: true, identityStatus: 'unknown', reason: 'fingerprint_incomplete' };
  }
  return { alive: true, identityStatus: 'matched', reason: 'matched' };
}

/**
 * Awaits clean termination of a child process and its entire descendant tree (5s cap).
 */
export async function killProcessTree(childOrPid, { pgid = null, timeoutMs = 5000 } = {}) {
  const pid = typeof childOrPid === 'number' ? childOrPid : childOrPid?.pid;
  const child = typeof childOrPid === 'object' ? childOrPid : null;
  if (!pid) return { stopped: true };

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        timeout: timeoutMs,
        windowsHide: true,
      });
    } catch {
      try { child?.kill('SIGKILL'); } catch {}
    }
    const deadline = Date.now() + Math.min(timeoutMs, 2000);
    while (Date.now() < deadline) {
      const fp = await getProcessFingerprint(pid);
      if (!fp.alive) return { stopped: true };
      await sleep(150);
    }
    return { stopped: !(await getProcessFingerprint(pid)).alive };
  }

  // macOS / Linux: kill process group first if detached, else target pid
  const target = pgid && pgid > 0 ? -pgid : pid;
  try { process.kill(target, 'SIGTERM'); } catch {}
  const softDeadline = Date.now() + 800;
  while (Date.now() < softDeadline) {
    try { process.kill(pid, 0); } catch (e) { if (e?.code === 'ESRCH') return { stopped: true }; }
    await sleep(100);
  }
  try { process.kill(target, 'SIGKILL'); } catch {}
  try { process.kill(pid, 'SIGKILL'); } catch {}

  const hardDeadline = Date.now() + Math.max(500, timeoutMs - 800);
  while (Date.now() < hardDeadline) {
    try { process.kill(pid, 0); } catch (e) { if (e?.code === 'ESRCH') return { stopped: true }; }
    await sleep(100);
  }
  return { stopped: false };
}

/**
 * Windows native no-breakaway Job Object holder (R2-40).
 * Assigns `childPid` to a Win32 Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 * (strictly WITHOUT `BREAKAWAY_OK` / `SILENT_BREAKAWAY_OK`) BEFORE the first turn executes,
 * so even on hard host crash (`SIGKILL`/power loss) Windows kernel terminates all descendants.
 *
 * Uses pure in-memory .NET `Reflection.Emit` P/Invoke (ZERO `Add-Type` / `csc.exe` temp-DLL
 * compilation and ZERO Windows Defender temp-DLL stalls), minimal `PROCESS_SET_QUOTA | PROCESS_TERMINATE`
 * (`0x0101`) access rights, direct buffer write of `LimitFlags = 0x2000` (avoiding PowerShell
 * nested value-type copy mutation), and 1 bounded automatic retry on transient holder hiccups.
 */
function isPidAliveBestEffort(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function attachWindowsJobContainmentOnce(childPid, timeoutMs) {
  const psScript = `
$mb = ([AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'RhJobDyn'), 'Run')).DefineDynamicModule('M')
$tb = $mb.DefineType('K32', 'Public,Abstract,Sealed')
$ca = [Runtime.InteropServices.DllImportAttribute].GetConstructor([type[]]@([string]))
$attr = { param($n,$rt,$pt)
  $m = $tb.DefineMethod($n, 'Public,Static,PinvokeImpl', $rt, $pt)
  $m.SetCustomAttribute((New-Object Reflection.Emit.CustomAttributeBuilder $ca, @('kernel32.dll')))
}
& $attr 'CreateJobObjectW' ([IntPtr]) ([type[]]@([IntPtr],[string]))
& $attr 'SetInformationJobObject' ([bool]) ([type[]]@([IntPtr],[int],[IntPtr],[uint32]))
& $attr 'OpenProcess' ([IntPtr]) ([type[]]@([uint32],[bool],[int]))
& $attr 'AssignProcessToJobObject' ([bool]) ([type[]]@([IntPtr],[IntPtr]))
& $attr 'CloseHandle' ([bool]) ([type[]]@([IntPtr]))
$k = $tb.CreateType()
$j = $k::CreateJobObjectW([IntPtr]::Zero, $null)
if ($j -eq [IntPtr]::Zero) { Write-Output "ERR:CREATE"; exit 1 }
$sz = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
$buf = [Runtime.InteropServices.Marshal]::AllocHGlobal($sz)
for ($i = 0; $i -lt $sz; $i++) { [Runtime.InteropServices.Marshal]::WriteByte($buf, $i, 0) }
[Runtime.InteropServices.Marshal]::WriteInt32($buf, 16, 0x2000)
$ok1 = $k::SetInformationJobObject($j, 9, $buf, [uint32]$sz)
[Runtime.InteropServices.Marshal]::FreeHGlobal($buf)
$p = $k::OpenProcess(0x0101, $false, ${Number(childPid)})
if ($p -eq [IntPtr]::Zero) { [void]$k::CloseHandle($j); Write-Output "ERR:OPEN"; exit 2 }
$ok2 = $k::AssignProcessToJobObject($j, $p)
[void]$k::CloseHandle($p)
if (-not ($ok1 -and $ok2)) { [void]$k::CloseHandle($j); Write-Output ("ERR:ASSIGN:" + $ok1 + ":" + $ok2); exit 3 }
Write-Output "JOB_OK"
[Console]::Out.Flush()
[Console]::In.ReadLine() | Out-Null
[void]$k::CloseHandle($j)
`;
  return new Promise((resolve) => {
    let settled = false;
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let holderClosed = false;
    let releasePromise = null;
    const closeWaiters = [];
    const markHolderClosed = () => {
      if (holderClosed) return;
      holderClosed = true;
      while (closeWaiters.length) closeWaiters.shift()();
    };
    holder.once('close', markHolderClosed);
    holder.once('error', markHolderClosed);

    const release = () => {
      if (releasePromise) return releasePromise;
      releasePromise = new Promise((res) => {
        if (holderClosed) return res({ released: true });
        try { holder.stdin.end('\n'); } catch {}
        const killTimer = setTimeout(() => { try { holder.kill(); } catch {} }, 400);
        const capTimer = setTimeout(() => {
          clearTimeout(killTimer);
          res({ released: holderClosed });
        }, 1200);
        closeWaiters.push(() => {
          clearTimeout(killTimer);
          clearTimeout(capTimer);
          res({ released: true });
        });
      });
      return releasePromise;
    };
    let out = '';
    let errTail = '';
    holder.stderr?.on('data', (d) => {
      errTail = (errTail + d.toString('utf8')).slice(-300);
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        release().catch(() => {});
        resolve({ contained: false, mode: 'timeout', detail: errTail.trim(), release: async () => ({ released: true }) });
      }
    }, timeoutMs);
    holder.stdout.on('data', (d) => {
      out += d.toString('utf8');
      if (!settled && out.includes('JOB_OK')) {
        settled = true;
        clearTimeout(timer);
        resolve({ contained: true, mode: 'windows_job_object', detail: '', release });
      } else if (!settled && out.includes('ERR:')) {
        settled = true;
        clearTimeout(timer);
        release().catch(() => {});
        resolve({
          contained: false,
          mode: 'assign_failed',
          detail: (out.trim() || errTail.trim()).slice(0, 200),
          release: async () => ({ released: true }),
        });
      }
    });
    holder.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          contained: false,
          mode: 'spawn_error',
          detail: String(err?.message || '').slice(0, 200),
          release: async () => ({ released: true }),
        });
      }
    });
    holder.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          contained: false,
          mode: 'exited',
          detail: `code=${code}${errTail.trim() ? ` ${errTail.trim()}` : ''}`.slice(0, 220),
          release: async () => ({ released: true }),
        });
      }
    });
  });
}

export async function attachWindowsJobContainment(childPid, { timeoutMs = 12000, maxAttempts = 2 } = {}) {
  if (process.platform !== 'win32' || !childPid) {
    return { contained: false, mode: 'none', detail: '', release: () => {} };
  }
  const attempts = Math.max(1, Math.min(3, Number(maxAttempts) || 2));
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await attachWindowsJobContainmentOnce(childPid, timeoutMs);
    if (last.contained) return last;
    const isTransient = last.mode === 'timeout' || last.mode === 'spawn_error' || last.mode === 'exited';
    if (!isTransient || i + 1 >= attempts || !isPidAliveBestEffort(childPid)) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return last;
}

/**
 * Cold-start cross-platform marked descendant reaper (R2-40):
 *  - Scans ALL processes owned by current UID (NOT limited to old pgid!) so `setsid()` / `setpgid()`
 *    escaped grandchildren carrying `REVIEW_HUB_ATTEMPT_ID=<attemptId>` are still discovered & reaped.
 *  - Explicitly distinguishes strong kernel containment vs weak env-scan platforms.
 */
export async function reapMarkedDescendants(
  attemptId,
  {
    childProcessFingerprint = null, timeoutMs = 5000,
    platform = process.platform, execFileFn = execFileAsync, isPidAliveFn = (pid) => process.kill(pid, 0),
  } = {},
) {
  const strongContained = Boolean(
    childProcessFingerprint?.jobOrCgroupContained &&
      (childProcessFingerprint?.containmentMode === 'windows_job_object' ||
        childProcessFingerprint?.containmentMode === 'linux_cgroup_v2'),
  );

  // First check primary child fingerprint — ONLY terminate on positive identity match (R2-11)!
  let primaryUnknown = false;
  if (childProcessFingerprint?.childPid) {
    const aliveRes = await isProcessAliveWithFingerprint({
      pid: childProcessFingerprint.childPid,
      processStartTimeMs: childProcessFingerprint.processStartTimeMs,
      exePath: childProcessFingerprint.exePath,
    });
    if (aliveRes.identityStatus === 'unknown') {
      // Never kill a PID whose identity cannot be verified (may have been recycled to an unrelated process!)
      primaryUnknown = true;
    } else if (aliveRes.identityStatus === 'matched') {
      await killProcessTree(childProcessFingerprint.childPid, {
        pgid: childProcessFingerprint.pgid || null,
        timeoutMs,
      });
    }
  }

  if (primaryUnknown) {
    return {
      status: 'unverified',
      reason: 'fingerprint_unreadable',
      containmentMode: childProcessFingerprint?.containmentMode || 'unknown',
      killedPids: [],
      unreadableCount: 1,
    };
  }

  if (strongContained) {
    // Kernel Job Object / cgroup v2 guaranteed all descendants died when holder exited
    const checkAfter = childProcessFingerprint?.childPid
      ? await isProcessAliveWithFingerprint({
          pid: childProcessFingerprint.childPid,
          processStartTimeMs: childProcessFingerprint.processStartTimeMs,
          exePath: childProcessFingerprint.exePath,
        })
      : { alive: false, identityStatus: 'exited' };
    return {
      status: checkAfter.identityStatus === 'exited' ? 'confirmed_stopped' : 'unverified',
      containmentMode: childProcessFingerprint.containmentMode,
      killedPids: [],
      unreadableCount: checkAfter.identityStatus === 'unknown' ? 1 : 0,
    };
  }

  if (!attemptId) {
    return { status: 'unverified', containmentMode: 'weak_no_marker', killedPids: [], unreadableCount: 0 };
  }

  const marker = `REVIEW_HUB_ATTEMPT_ID=${attemptId}`;
  const killedPids = [];
  let unreadableCount = 0;

  if (platform === 'linux') {
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      const entries = await fs.readdir('/proc');
      for (const e of entries) {
        if (!/^\d+$/.test(e)) continue;
        const pid = Number(e);
        if (pid === process.pid) continue;
        try {
          if (uid !== null) {
            const st = await fs.stat(`/proc/${pid}`);
            if (st.uid !== uid) continue;
          }
          const envBuf = await fs.readFile(`/proc/${pid}/environ`);
          const vars = envBuf.toString('utf8').split('\0');
          if (vars.includes(marker)) {
            await killProcessTree(pid, { timeoutMs: 1500 });
            killedPids.push(pid);
          }
        } catch (err) {
          if (err?.code === 'EACCES' || err?.code === 'EPERM') unreadableCount += 1;
        }
      }
    } catch {
      return { status: 'unverified', containmentMode: 'linux_proc_error', killedPids, unreadableCount: 1 };
    }
    // Weak isolation on Linux without cgroup v2 cannot prove a child didn't wipe its own env
    return {
      status: unreadableCount > 0 ? 'unverified' : 'weak_reaped_only',
      containmentMode: 'uid_env_scan',
      killedPids,
      unreadableCount,
    };
  }

  if (platform === 'darwin') {
    try {
      const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
      const { stdout } = await execFileFn('ps', ['-u', uid, '-o', 'pid='], { timeout: 3000 });
      const pids = stdout
        .split(/\r?\n/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
      for (const pid of pids) {
        try {
          const { stdout: envOut } = await execFileFn('ps', ['eww', '-p', String(pid)], { timeout: 1000 });
          if (envOut.includes(marker)) {
            await killProcessTree(pid, { timeoutMs: 1500 });
            killedPids.push(pid);
          }
        } catch {
          try {
            await isPidAliveFn(pid);
          } catch (err) {
            // The ps enumerator (or another exited PID) can vanish before its environment is read.
            if (err?.code === 'ESRCH') continue;
          }
          unreadableCount += 1;
        }
      }
    } catch {
      return { status: 'unverified', containmentMode: 'macos_ps_error', killedPids, unreadableCount: 1 };
    }
    return {
      status: unreadableCount > 0 ? 'unverified' : 'weak_reaped_only',
      containmentMode: 'uid_env_scan',
      killedPids,
      unreadableCount,
    };
  }

  // Windows fallback when Job Object was not attached
  return {
    status: 'unverified',
    containmentMode: 'windows_no_job_object',
    killedPids,
    unreadableCount: 0,
  };
}

