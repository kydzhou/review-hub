import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_RUNTIME_PATHS,
  createRuntimePaths,
  resolveRuntimePaths,
  readJsonSafe,
  writeJsonAtomic,
  ensureDir,
  normalizeWorkspacePath,
  workspacePathsEqual,
  resolveConversationWorkspace,
  resolveDefaultWorkspace,
  validateSafeStorageId,
  resolveSafeChildJsonPath,
  resolveSafeChildDirPath,
} from '../paths.mjs';
import { getEndpointContext } from '../context-tail.mjs';
import { buildPresetWorkflow } from '../presets.mjs';
import {
  sleepMs,
  makeLockFileName,
  acquireAtomicLock,
  releaseAtomicLock,
  takeoverDeadLock,
} from './locks.mjs';
import {
  normalizeParticipant,
  normalizeWorkflowSteps,
  hasLegacyReadonlyPrimarySlots,
  collectLegacyReadonlyProtectionSets,
  validateWorkflowRun,
  resolveEffectiveWritePolicy,
} from './schema-and-policy.mjs';
import { collectProtectedVisiblePrimaryAgySessionIds, migrateLegacyRun } from './receipts-and-routing.mjs';
import {
  recordSpawnedSessionOnRun,
  getManagedRunArtifactDirs,
  measureManagedRunArtifactStats,
  removeManagedRunArtifactDirs,
  evaluateRunDeletionEligibility,
  executeDeleteRunSafely,
} from './store/artifacts-and-eligibility.mjs';
import {
  markRunAsInterrupted,
  recoverInterruptedRunsInStore,
} from './store/recovery.mjs';

// =============================================================================
// 6. Single-Writer Versioned Store & Public Re-Exports (8 symbols exact)
// =============================================================================

function applyVisiblePrimaryProtectionToRun(run, sessionIds) {
  let changed = false;
  for (const entry of run.spawnedSessions || []) {
    if (entry?.provider === 'agy' && sessionIds.has(entry.sessionId) && entry.preserveVisiblePrimary !== true) {
      entry.preserveVisiblePrimary = true;
      changed = true;
    }
  }
  return changed;
}

export class ReviewHubStore {
  constructor(runsDirOrPaths = null) {
    if (typeof runsDirOrPaths === 'string' && runsDirOrPaths.trim()) {
      const customRuns = path.resolve(runsDirOrPaths.trim());
      const baseDir = path.dirname(customRuns);
      // Full root isolation (R2-36): passing a custom runsDir string NEVER leaks reads to real AgY brain / Codex home!
      this.runtimePaths = createRuntimePaths({
        isolated: true,
        stateDir: baseDir,
        agyDataDir: path.join(baseDir, '__isolated_agy__'),
        codexHomeDir: path.join(baseDir, '__isolated_codex__'),
        tmpBaseDir: path.join(baseDir, '__isolated_tmp__'),
        defaultWorkspace: baseDir,
      });
      this.runsDir = customRuns;
    } else if (runsDirOrPaths && typeof runsDirOrPaths === 'object') {
      if (runsDirOrPaths.runsDir && !runsDirOrPaths.locksDir) {
        const customRuns = path.resolve(runsDirOrPaths.runsDir);
        this.runtimePaths = createRuntimePaths({
          ...runsDirOrPaths,
          stateDir: runsDirOrPaths.stateDir || path.dirname(customRuns),
        });
        this.runsDir = customRuns;
      } else {
        this.runtimePaths = resolveRuntimePaths(runsDirOrPaths);
        this.runsDir = this.runtimePaths.runsDir;
      }
    } else {
      this.runtimePaths = DEFAULT_RUNTIME_PATHS;
      this.runsDir = this.runtimePaths.runsDir;
    }
    this._summaryCache = new Map(); // filePath -> { mtimeMs, size, summary }
    this._attemptWriteQueues = new Map(); // filePath -> Promise tail for serialized attempt updates (R2-1)
  }

  getRunLockPath(runId) {
    return path.join(this.runtimePaths.locksDir, makeLockFileName('run', runId));
  }

  getMutateLockPath(runId) {
    return path.join(this.runtimePaths.locksDir, makeLockFileName('mutate', runId));
  }

  getSessionLockPath(provider, sessionId) {
    return path.join(this.runtimePaths.locksDir, makeLockFileName(`session-${provider || 'agy'}`, sessionId));
  }

  getAttemptLedgerPath(runId, executionId, stepId, stepRunCount, pid) {
    const { dirPath: runDir } = resolveSafeChildDirPath(this.runtimePaths.attemptsDir, runId, { label: 'runId' });
    const cleanExec = validateSafeStorageId(executionId, { label: 'executionId' });
    const cleanStep = String(stepId || 'step').replace(/[^a-zA-Z0-9_-]/g, '_');
    const cleanPid = String(pid || 'slot').replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(runDir, cleanExec, `${cleanStep}-${stepRunCount}`, `${cleanPid}.json`);
  }

  /**
   * Lists attempt ledgers while reporting corrupt JSON / read errors (R2-27) so deletion protection
   * NEVER mistakes unreadable/corrupted ledgers for "no active attempts"!
   */
  async listRunAttemptsWithDiagnostics(runId) {
    let dir;
    try {
      dir = resolveSafeChildDirPath(this.runtimePaths.attemptsDir, runId, { label: 'runId' }).dirPath;
    } catch (err) {
      return { attempts: [], corruptFiles: [], readError: err?.message || String(err), hasReadFailures: true };
    }
    const attempts = [];
    const corruptFiles = [];
    let readError = null;
    async function walk(cur, depth = 0) {
      if (depth > 4) return;
      let entries;
      try {
        entries = await fs.readdir(cur, { withFileTypes: true });
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          readError = err?.message || String(err);
        }
        return;
      }
      for (const e of entries) {
        const full = path.join(cur, e.name);
        if (e.isDirectory() && e.name !== 'frozen-manifest') await walk(full, depth + 1);
        else if (e.isFile() && e.name.endsWith('.json')) {
          try {
            const raw = await fs.readFile(full, 'utf8');
            const obj = JSON.parse(raw);
            if (obj && typeof obj === 'object' && obj.attemptId && obj.participantId) {
              attempts.push({ ...obj, _filePath: full });
            } else if (
              e.name === 'private-receipt-validation-diag.json' &&
              depth === 2 &&
              obj &&
              typeof obj === 'object' &&
              !Array.isArray(obj) &&
              typeof obj.at === 'string' &&
              Array.isArray(obj.unparsed) &&
              !('attemptId' in obj)
            ) {
              // Recognize exact legacy pre-upgrade private diagnostic file in attemptsDir without relaxing corrupt-ledger checks (R2-9)
              continue;
            } else {
              corruptFiles.push({ file: full, error: '缺少 attemptId 或 participantId' });
            }
          } catch (err) {
            corruptFiles.push({ file: full, error: err?.message || String(err) });
          }
        }
      }
    }
    await walk(dir, 0);
    return {
      attempts,
      corruptFiles,
      readError,
      hasReadFailures: Boolean(readError) || corruptFiles.length > 0,
    };
  }

  async listRunAttempts(runId) {
    const diag = await this.listRunAttemptsWithDiagnostics(runId);
    return diag.attempts;
  }

  async writeAttemptLedger(runId, executionId, stepId, stepRunCount, pid, patch) {
    const fp = this.getAttemptLedgerPath(runId, executionId, stepId, stepRunCount, pid);
    const prevQueue = this._attemptWriteQueues.get(fp) || Promise.resolve();
    const DELIVERY_RANK = {
      not_sent: 0,
      dispatching_unconfirmed: 1,
      dispatched_unknown: 1,
      running: 2,
      sent_unconfirmed: 3,
      terminal: 4,
    };
    const deliveryRankOf = (s) => (s === 'not_sent' ? 0 : DELIVERY_RANK[s] ?? 2);

    const doWrite = async () => {
      let prev = null;
      try {
        const raw = await fs.readFile(fp, 'utf8');
        prev = JSON.parse(raw);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          prev = {
            attemptId: `${runId}:${executionId}:${stepId}:${stepRunCount}:${pid}`,
            runId,
            executionId,
            stepId,
            stepRunCount,
            participantId: pid,
            deliveryState: 'not_sent',
            executionStopState: 'not_sent',
            settlementState: 'unsettled',
            createdAt: new Date().toISOString(),
          };
        } else {
          // NEVER silently reset an existing attempt back to `not_sent` on transient EBUSY/read/parse error (R2-1)!
          const readErr = new Error(`更新尝试账本前读取原记录失败（${err?.code || err?.message || 'READ_ERROR'}），已拒绝覆写重置`);
          readErr.code = 'ATTEMPT_LEDGER_READ_ERROR';
          throw readErr;
        }
      }
      // Zone B hygiene: NEVER persist raw reply plaintext or raw stderr!
      const cleanPatch = { ...patch };
      delete cleanPatch.replyText;
      delete cleanPatch.rawStderr;
      delete cleanPatch.rawReply;
      // Monotonic deliveryState guard: never regress an already-sent attempt back to `not_sent` (R2-1)!
      if (
        cleanPatch.deliveryState &&
        prev.deliveryState &&
        deliveryRankOf(cleanPatch.deliveryState) < deliveryRankOf(prev.deliveryState)
      ) {
        delete cleanPatch.deliveryState;
      }
      // Never lose already-recorded interruptAccepted=true when merging concurrent stop patches
      if (prev.interruptAccepted === true && cleanPatch.interruptAccepted === false) {
        delete cleanPatch.interruptAccepted;
      }
      const nowIso = new Date().toISOString();
      const becomingCommitted = cleanPatch.settlementState === 'committed_to_history';
      const committedAt =
        prev.committedAt ||
        (becomingCommitted ? cleanPatch.committedAt || prev.createdAt || nowIso : cleanPatch.committedAt || undefined);
      const next = {
        ...prev,
        ...cleanPatch,
        ...(committedAt ? { committedAt } : {}),
        updatedAt: nowIso,
      };
      await writeJsonAtomic(fp, next);
      return next;
    };

    const runPromise = prevQueue.catch(() => {}).then(doWrite);
    this._attemptWriteQueues.set(fp, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this._attemptWriteQueues.get(fp) === runPromise) {
        this._attemptWriteQueues.delete(fp);
      }
    }
  }

  /**
   * Lists runs while distinguishing "positively absent" from "directory/JSON read failure" (R2-1).
   */
  async listRunsWithDiagnostics() {
    await ensureDir(this.runsDir);
    let entries = [];
    try {
      entries = await fs.readdir(this.runsDir);
    } catch (err) {
      return {
        runs: [],
        corruptFiles: [],
        dirReadError: err?.message || String(err),
        hasReadFailures: true,
      };
    }
    const runs = [];
    const corruptFiles = [];
    for (const f of entries) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(this.runsDir, f);
      try {
        const txt = await fs.readFile(fp, 'utf8');
        const raw = JSON.parse(txt);
        const run = migrateLegacyRun(raw);
        if (run?.id) runs.push(run);
        else corruptFiles.push({ file: f, error: '缺少 id 字段' });
      } catch (err) {
        corruptFiles.push({ file: f, error: err?.message || String(err) });
      }
    }
    runs.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    return {
      runs,
      corruptFiles,
      dirReadError: null,
      hasReadFailures: corruptFiles.length > 0,
    };
  }

  async listRuns() {
    const diag = await this.listRunsWithDiagnostics();
    return diag.runs;
  }

  async syncVisiblePrimaryProtectionToOriginRuns(sessionIds, { excludeRunIds = null } = {}) {
    if (!sessionIds?.size) return;
    const { runs } = await this.listRunsWithDiagnostics();
    for (const run of runs) {
      if (excludeRunIds?.has(run.id) || !applyVisiblePrimaryProtectionToRun(run, sessionIds)) continue;
      try {
        await this.mutateRun(run.id, (current) => {
          applyVisiblePrimaryProtectionToRun(current, sessionIds);
        }, { propagatePrimaryProtection: false });
      } catch (err) {
        if (err?.code !== 'RUN_DELETED') throw err;
      }
    }
  }

  /**
   * Cached lightweight run summaries keyed by (mtimeMs, size) for zero-bloat polling (R2-24).
   */
  async listRunSummaries() {
    await ensureDir(this.runsDir);
    let entries = [];
    try {
      entries = await fs.readdir(this.runsDir);
    } catch {
      return [];
    }
    const summaries = [];
    const liveFiles = new Set();
    for (const f of entries) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(this.runsDir, f);
      liveFiles.add(fp);
      let st;
      try {
        st = await fs.stat(fp);
      } catch {
        continue;
      }
      const cached = this._summaryCache.get(fp);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        summaries.push(cached.summary);
        continue;
      }
      const raw = await readJsonSafe(fp, null);
      const run = migrateLegacyRun(raw);
      if (!run?.id) continue;
      const curIdx = Math.min(run.currentStepIndex || 0, Math.max(0, (run.steps?.length || 1) - 1));
      const allParts = Object.values(run.participants || {});
      const boundSessionIds = Array.from(
        new Set(allParts.map((p) => String(p?.sessionId || '').trim()).filter(Boolean)),
      );
      const boundPrimarySessionIds = Array.from(
        new Set(
          allParts
            .filter(
              (p) =>
                p?.sessionId &&
                (p.id === 'designer' ||
                  p.id === 'owner' ||
                  p.id === 'implementer' ||
                  p.defaultWritePolicy !== 'read-only'),
            )
            .map((p) => String(p.sessionId).trim())
            .filter(Boolean),
        ),
      );
      const summary = {
        id: run.id,
        version: Math.max(1, Number(run.version) || 1),
        title: run.title,
        status: run.status,
        statusMessage: run.statusMessage || '',
        workspacePath: run.workspacePath || '',
        presetId: run.presetId || '',
        autoFlow: Boolean(run.autoFlow),
        rotateReviewersNextTurn: Boolean(run.rotateReviewersNextTurn),
        currentStepIndex: run.currentStepIndex || 0,
        totalSteps: (run.steps || []).length,
        currentStepName: run.steps?.[curIdx]?.name || '',
        activeExecutionId: run.activeExecutionId || null,
        hasLegacyReadonly: hasLegacyReadonlyPrimarySlots(run),
        legacyStopUnverified: Boolean(run.legacyStopUnverified),
        updatedAt: run.updatedAt || '',
        updatedAtMs: run.updatedAtMs || st.mtimeMs,
        _boundSessionIds: boundSessionIds,
        _boundPrimarySessionIds: boundPrimarySessionIds,
      };
      this._summaryCache.set(fp, { mtimeMs: st.mtimeMs, size: st.size, summary });
      summaries.push(summary);
    }
    for (const k of Array.from(this._summaryCache.keys())) {
      if (!liveFiles.has(k)) this._summaryCache.delete(k);
    }
    summaries.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    return summaries;
  }

  async getRun(runId) {
    if (!runId) return null;
    let filePath;
    try {
      filePath = resolveSafeChildJsonPath(this.runsDir, runId, { label: 'runId' }).filePath;
    } catch {
      return null;
    }
    const raw = await readJsonSafe(filePath, null);
    if (!raw || raw.id !== String(runId).trim()) return null;
    return migrateLegacyRun(raw);
  }

  /**
   * Single-writer versioned commit entry (`mutate-<runId>.lock`) (R2-1, R2-2, R2-15, R2-49, R2-50):
   *  - Validates `runId` against path traversal
   *  - Reads latest authoritative run inside lock (NEVER resurrects a deleted run -> throws `RUN_DELETED`!)
   *  - Enforces optimistic `expectedVersion` and optional `lockToken` fencing
   *  - Blocks silent privilege elevation of legacy read-only D/A across slot edits, step renames, replacements & new steps!
   */
  async mutateRun(
    runId,
    mutatorFn,
    {
      expectedVersion = null,
      lockToken = null,
      explicitLegacyPermissionUpgrade = false,
      validate = false,
      timeoutMs = 8000,
      propagatePrimaryProtection = true,
    } = {},
  ) {
    if (!runId) throw new Error('缺少 runId');
    const { cleanId, filePath: runPath } = resolveSafeChildJsonPath(this.runsDir, runId, { label: 'runId' });
    const mutateLockPath = this.getMutateLockPath(cleanId);
    const deadline = Date.now() + timeoutMs;
    let acquired = null;

    while (Date.now() < deadline) {
      const res = await acquireAtomicLock(mutateLockPath, { owner: 'mutateRun', runId: cleanId, state: 'mutating' });
      if (res.ok) {
        acquired = res;
        break;
      }
      if (res.code === 'UNSUPPORTED_FS') throw new Error(res.error);
      if (res.code === 'LOCKED') {
        const taken = await takeoverDeadLock(mutateLockPath, { owner: 'mutateRun', runId: cleanId, state: 'mutating' });
        if (taken.ok) {
          acquired = taken;
          break;
        }
      }
      await sleepMs(40);
    }
    if (!acquired) {
      const err = new Error(`获取工单提交锁超时：${cleanId}`);
      err.code = 'MUTATE_LOCK_TIMEOUT';
      throw err;
    }

    let next;
    let changedProtectedIds;
    try {
      let raw;
      try {
        const txt = await fs.readFile(runPath, 'utf8');
        raw = JSON.parse(txt);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          const delErr = new Error(`工单已删除，拒绝写入：${cleanId}`);
          delErr.code = 'RUN_DELETED';
          throw delErr;
        }
        throw err;
      }

      const current = migrateLegacyRun(raw);
      const curVer = Math.max(1, Number(current.version) || 1);
      if (typeof expectedVersion === 'number' && curVer !== expectedVersion) {
        const verErr = new Error(`工单版本冲突（期望 v${expectedVersion}，当前最新为 v${curVer}），请刷新后重试`);
        verErr.code = 'VERSION_CONFLICT';
        verErr.currentVersion = curVer;
        throw verErr;
      }

      if (lockToken) {
        const runLock = await readJsonSafe(this.getRunLockPath(cleanId), null);
        // Strict lockToken fencing (R1-5, R2-20): reject when run lock is MISSING/RELEASED OR owned by another token!
        if (!runLock || !runLock.lockToken || runLock.lockToken !== lockToken) {
          const fenceErr = new Error('当前运行锁令牌已失效或已释放，拒绝过期写者提交');
          fenceErr.code = 'LOCK_FENCED';
          throw fenceErr;
        }
      }

      // Persistent legacy read-only protection sets (R1-9, R2-3, R2-15, R2-49):
      // Survive slot removal/re-addition and ONLY clear on explicit user upgrade!
      const prevLegacy = collectLegacyReadonlyProtectionSets(current);
      const prevLegacyReadonlyParts = prevLegacy.pids;
      const prevHadLegacyReadonlyStepKinds = prevLegacy.kinds;
      const prevEffectiveByStepId = new Map();
      const prevLegacyReadonlySteps = new Map();
      const prevExistingWritableStepIds = new Set();
      for (const s of current.steps || []) {
        if ((s.kind === 'triage' || s.kind === 'handoff') && s.writePolicy === 'read-only') {
          prevLegacyReadonlySteps.set(s.id, s.kind);
        } else if (s.writePolicy === 'workspace-write') {
          prevExistingWritableStepIds.add(s.id);
        }
        const effMap = new Map();
        for (const pid of s.participants || []) {
          effMap.set(pid, resolveEffectiveWritePolicy(s, current.participants?.[pid], current).effectivePolicy);
        }
        prevEffectiveByStepId.set(s.id, effMap);
      }
      const hadAnyLegacyReadonly =
        prevLegacyReadonlyParts.size > 0 || prevLegacyReadonlySteps.size > 0 || prevHadLegacyReadonlyStepKinds.size > 0;

      const working = JSON.parse(JSON.stringify(current));
      const maybeReturned = await mutatorFn(working);
      next = maybeReturned && typeof maybeReturned === 'object' ? maybeReturned : working;

      if (explicitLegacyPermissionUpgrade) {
        next.legacyReadonlyProtectedPids = [];
        next.legacyReadonlyProtectedKinds = [];
      } else if (hadAnyLegacyReadonly) {
        // Persist historical protection so deleting & re-adding a protected slot can NEVER erase protection (R2-3)!
        next.legacyReadonlyProtectedPids = Array.from(prevLegacyReadonlyParts);
        next.legacyReadonlyProtectedKinds = Array.from(prevHadLegacyReadonlyStepKinds);

        for (const pid of prevLegacyReadonlyParts) {
          if (next.participants?.[pid]?.defaultWritePolicy === 'workspace-write') {
            const err = new Error(
              `历史工单槽位「${pid}」当前受旧版只读保护，普通编辑禁止静默提权；请使用专属「升级到新版口径」按钮确认提权`,
            );
            err.code = 'LEGACY_PERMISSION_ELEVATION_BLOCKED';
            throw err;
          }
        }
        for (const ns of next.steps || []) {
          // 1) Existing legacy read-only step elevated to workspace-write
          if (prevLegacyReadonlySteps.has(ns.id) && ns.writePolicy === 'workspace-write') {
            const err = new Error(
              `历史工单阶段「${ns.name}」当前受旧版只读保护，普通编辑禁止静默提权；请使用专属「升级到新版口径」按钮确认提权`,
            );
            err.code = 'LEGACY_PERMISSION_ELEVATION_BLOCKED';
            throw err;
          }
          // 2) Step ID renamed/replaced or new step added with effective workspace-write for a protected legacy kind
          //    (Preserve ALREADY-existing writable sibling steps untouched during unrelated title/metadata edits! R2-8)
          if (
            prevHadLegacyReadonlyStepKinds.has(ns.kind) &&
            !prevLegacyReadonlySteps.has(ns.id) &&
            !prevExistingWritableStepIds.has(ns.id) &&
            ns.writePolicy === 'workspace-write'
          ) {
            const err = new Error(
              `历史只读工单禁止通过新建或改名阶段「${ns.name}」绕过只读保护；请先点击专属「升级到新版口径」按钮确认提权`,
            );
            err.code = 'LEGACY_PERMISSION_ELEVATION_BLOCKED';
            throw err;
          }
          // 3) Compare EFFECTIVE write policy for protected legacy slots (avoids false-blocking unrelated title edits! R2-3)
          if (ns.kind !== 'parallel_review' && ns.kind !== 'gate') {
            const prevStepEff = prevEffectiveByStepId.get(ns.id);
            for (const pid of ns.participants || []) {
              if (!prevLegacyReadonlyParts.has(pid)) continue;
              const ep = next.participants?.[pid];
              const eff = resolveEffectiveWritePolicy(ns, ep, next);
              const isNewOrReassigned = !prevStepEff || !prevStepEff.has(pid);
              if (eff.effectivePolicy === 'workspace-write' || (isNewOrReassigned && ns.writePolicy === 'workspace-write')) {
                const err = new Error(
                  `历史只读槽位「${pid}」不可经普通编辑提权或分配到可写阶段「${ns.name}」；请先点击专属「升级到新版口径」按钮确认提权`,
                );
                err.code = 'LEGACY_PERMISSION_ELEVATION_BLOCKED';
                throw err;
              }
            }
          }
        }
      }

      if (validate) {
        const errs = validateWorkflowRun(next);
        if (errs.length > 0) throw new Error(errs.join('；'));
      }

      next.workflowVersion = 2;
      next.version = curVer + 1;
      next.updatedAt = new Date().toISOString();
      next.updatedAtMs = Date.now();
      const prevProtected = collectProtectedVisiblePrimaryAgySessionIds([current]);
      const nextProtected = collectProtectedVisiblePrimaryAgySessionIds([next]);
      applyVisiblePrimaryProtectionToRun(next, new Set([...prevProtected, ...nextProtected]));
      changedProtectedIds = new Set([
        ...Array.from(nextProtected).filter((id) => !prevProtected.has(id)),
        ...Array.from(prevProtected).filter((id) => !nextProtected.has(id)),
      ]);
      await writeJsonAtomic(runPath, next);
    } finally {
      await releaseAtomicLock(mutateLockPath, acquired.lockToken);
    }
    if (propagatePrimaryProtection !== false && changedProtectedIds.size > 0) {
      await this.syncVisiblePrimaryProtectionToOriginRuns(changedProtectedIds, { excludeRunIds: new Set([cleanId]) });
    }
    return next;
  }

  /**
   * Backward-compatible save helper (only for initial creation or isolated test fixtures).
   * Runtime mutations MUST use `mutateRun`.
   */
  async saveRun(run) {
    run.workflowVersion = 2;
    run.version = Math.max(1, Number(run.version) || 0) + (run.version ? 1 : 0);
    run.updatedAt = new Date().toISOString();
    run.updatedAtMs = Date.now();
    await writeJsonAtomic(path.join(this.runsDir, `${run.id}.json`), run);
    return run;
  }

  async deleteRunSafely(runId, opts = {}) {
    return executeDeleteRunSafely(this, runId, opts);
  }

  async deleteRun(runId, opts = {}) {
    const res = await this.deleteRunSafely(runId, opts);
    if (!res.deleted && res.code !== 'NOT_FOUND') {
      throw new Error(res.reason || `无法删除工单 ${runId}`);
    }
    return res;
  }

  async createRun(
    input,
    {
      currentConversationId = null,
      currentConversationWorkspace = undefined,
      defaultAgyModel = '',
      defaultCodexModel = '',
      defaultCodexEffort = '',
    } = {},
  ) {
    const id = `rh-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
    // Single authoritative host-conversation workspace resolution (R2-6):
    // NEVER treat global `defaultWorkspace` as the host conversation's workspace!
    const hostWs =
      currentConversationWorkspace !== undefined
        ? normalizeWorkspacePath(currentConversationWorkspace || '')
        : currentConversationId
          ? await resolveConversationWorkspace(currentConversationId, this.runtimePaths).catch(() => '')
          : '';
    const resolvedDefaultWs = await resolveDefaultWorkspace(this.runtimePaths);
    const workspacePath = normalizeWorkspacePath(input.workspacePath || hostWs || resolvedDefaultWs || '');
    const hostVerifiedForWorkspace = Boolean(
      currentConversationId && hostWs && workspacePath && workspacePathsEqual(workspacePath, hostWs),
    );
    const hostExplicitlyContradictsWorkspace = Boolean(
      currentConversationId && hostWs && workspacePath && !workspacePathsEqual(workspacePath, hostWs),
    );
    const autoBindHostConvId = hostVerifiedForWorkspace ? currentConversationId : null;
    // Explicit caller `sessionId: 'self'` is honored only if host workspace does not contradict target workspace
    const explicitSelfConvId = hostExplicitlyContradictsWorkspace ? null : currentConversationId;

    let rawParticipants = input.participants;
    let rawSteps = input.steps;
    let template = input.template;
    const presetId = input.presetId || 'design_led_full';
    const builtPreset = buildPresetWorkflow(presetId, {
      currentAgyId: autoBindHostConvId,
      defaultAgyModel,
      defaultCodexModel,
      defaultCodexEffort,
    });

    if (!rawParticipants || !Array.isArray(rawSteps) || rawSteps.length === 0) {
      if (!rawParticipants) rawParticipants = builtPreset.participants;
      if (!Array.isArray(rawSteps) || rawSteps.length === 0) rawSteps = builtPreset.steps;
      if (!template) template = builtPreset.template;
    }

    const participants = {};
    for (const [pid, rawP] of Object.entries(rawParticipants || {})) {
      if (!rawP) continue;
      const norm = normalizeParticipant(pid, rawP, {
        currentConversationId: explicitSelfConvId,
        defaultAgyModel,
        defaultCodexModel,
        defaultCodexEffort,
      });
      participants[norm.id] = norm;
    }

    const steps = normalizeWorkflowSteps(rawSteps || []);
    const initialStatus = input.createdBy === 'agent' ? 'draft' : 'idle';
    const defaultWarnPct = builtPreset.defaultContextWarnPct || (participants.designer ? 70 : 65);

    // User-confirmed default: auto-rotation OFF (0) by default!
    const reviewerAutoRotatePct =
      typeof input.reviewerAutoRotatePct === 'number'
        ? input.reviewerAutoRotatePct === 0
          ? 0
          : Math.max(40, Math.min(95, Math.round(input.reviewerAutoRotatePct)))
        : 0;
    const implementerAutoRotatePct =
      typeof input.implementerAutoRotatePct === 'number'
        ? input.implementerAutoRotatePct === 0
          ? 0
          : Math.max(40, Math.min(95, Math.round(input.implementerAutoRotatePct)))
        : 0;

    const run = {
      id,
      workflowVersion: 2,
      version: 1,
      presetId,
      createdBy: input.createdBy === 'agent' ? 'agent' : 'ui',
      title: String(input.title || '未命名工作流工单').trim(),
      goal: String(input.goal || '').trim(),
      rationale: String(input.rationale || '').trim(),
      template: ['code', 'design', 'prose', 'custom'].includes(template) ? template : 'code',
      workspacePath,
      extraDocPaths: Array.isArray(input.extraDocPaths)
        ? Array.from(new Set(input.extraDocPaths.map((s) => String(s || '').trim()).filter(Boolean)))
        : [],
      preReviewCheckCommand:
        typeof input.preReviewCheckCommand === 'string' ? input.preReviewCheckCommand.trim() : '',
      riskAssessment:
        input.riskAssessment && typeof input.riskAssessment === 'object' ? input.riskAssessment : null,
      autoFlow: input.autoFlow !== false,
      rotateReviewersNextTurn: Boolean(input.rotateReviewersNextTurn),
      pauseOnContextHigh: input.pauseOnContextHigh !== false,
      contextWarnPct: Math.max(40, Math.min(95, Number(input.contextWarnPct) || defaultWarnPct)),
      implementerAutoRotatePct,
      reviewerAutoRotatePct,
      invariants: Array.isArray(input.invariants)
        ? input.invariants.map((s) => String(s || '').trim()).filter(Boolean)
        : [],
      invariantsLocked: Boolean(input.invariantsLocked),
      participants,
      steps,
      currentStepIndex: 0,
      status: initialStatus,
      activeExecutionId: null,
      statusMessage:
        initialStatus === 'draft'
          ? '由对话生成的待启动草案，请核对槽位与阶段顺序后点「▶ 启动工作流」'
          : '工作流已创建，可调整阶段顺序或点「▶ 启动工作流」',
      pauseKind: '',
      pauseReason: '',
      pauseDetails: '',
      pauseResumeStepId: '',
      pauseActionSpec: null,
      history: [],
      userDecisions: [],
      spawnedSessions: Array.isArray(input.spawnedSessions) ? input.spawnedSessions : [],
      lastImpact: null,
      logs: [
        {
          at: new Date().toISOString(),
          text:
            initialStatus === 'draft'
              ? `✨ 对话已搭建工作流草案（共 ${steps.length} 个阶段），等待你确认后启动`
              : `工单创建完成（共 ${steps.length} 个阶段）`,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedAtMs: Date.now(),
    };

    const errs = validateWorkflowRun(run);
    if (errs.length > 0) throw new Error(errs.join('；'));

    const protectedIds = collectProtectedVisiblePrimaryAgySessionIds([run]);
    applyVisiblePrimaryProtectionToRun(run, protectedIds);
    await writeJsonAtomic(path.join(this.runsDir, `${run.id}.json`), run);
    await this.syncVisiblePrimaryProtectionToOriginRuns(protectedIds, {
      excludeRunIds: new Set([run.id]),
    });
    return run;
  }

  async enrichRunWithLiveContexts(run, { forceRefresh = false } = {}) {
    if (!run) return null;
    const contexts = await this.getRunParticipantContexts(run, { forceRefresh });
    return {
      ...run,
      participantContexts: contexts,
    };
  }

  async getRunParticipantContexts(run, { forceRefresh = false } = {}) {
    if (!run) return {};
    const entries = Object.entries(run.participants || {});
    const ctxEntries = await Promise.all(
      entries.map(async ([pid, ep]) => [
        pid,
        await getEndpointContext(ep, this.runtimePaths, { forceRefresh }),
      ]),
    );
    return Object.fromEntries(ctxEntries);
  }
}

export {
  recordSpawnedSessionOnRun,
  getManagedRunArtifactDirs,
  measureManagedRunArtifactStats,
  removeManagedRunArtifactDirs,
  evaluateRunDeletionEligibility,
  markRunAsInterrupted,
  recoverInterruptedRunsInStore,
};
