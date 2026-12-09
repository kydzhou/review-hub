// Unified Review Hub Providers entry point (pure structural facade — zero behavior change).
import { runAgyTurn } from './providers/agy-provider.mjs';
import { runCodexTurn } from './providers/codex-runner.mjs';

export {
  AGY_TERMINAL_STATES,
  isAgyTerminalState,
  CODEX_ALL_SOURCE_KINDS,
  canReexecuteAttempt,
  buildAgyLauncherPrompt,
  buildAgyAutoRetryPrompt,
  classifyRetryableError,
  getProcessFingerprint,
  isProcessAliveWithFingerprint,
  killProcessTree,
  attachWindowsJobContainment,
  reapMarkedDescendants,
} from './providers/process-guard.mjs';

export {
  queryAgyRunState,
  evaluateAgyPollState,
  resolveDirectAgentApiInvocation,
  AGY_STOP_NOTICE_TEXT,
  notifyAgyConversationStop,
  sendAgyStopNotice,
} from './providers/agy-provider.mjs';

export {
  collectTomlExternalSurface,
  buildCodexReadonlyDisableFlags,
  buildCodexReadonlyStartupFlags,
  readUserGlobalCodexSandboxMode,
  resolveCodexTurnOptions,
  CodexAppServerClient,
  clearCodexCliCapabilityCache,
  probeCodexCliCapabilities,
  verifyEffectiveCodexReadonlySurface,
  isCodexThreadWriterConflictError,
  probeTargetThreadEvidenceCapability,
} from './providers/codex-surface.mjs';

export {
  unwrapCodexThreadItem,
  isOwnedCodexUserMessage,
  isCodexReadonlySubagentSource,
  listAllItemsForTurn,
  inspectCodexTurnItemsEvidence,
  verifyCodexThreadOptionACleanup,
  verifyHiddenExecCodexThreadForCleanup,
  verifyHubSpawnedThreadBeforeReuse,
  extractCodexTurnReplyFromItems,
  probeCodexTurnTerminalState,
  reconcileUnconfirmedCodexTurn,
} from './providers/codex-lineage.mjs';

export {
  formatSafeCodexItemActivity,
  buildCodexExecArgs,
  preflightCodexExecTurn,
  executeOfficialCodexThreadCleanup,
} from './providers/codex-runner.mjs';

export async function runEndpointTurn(opts) {
  if (opts.endpoint?.provider === 'codex') {
    return runCodexTurn(opts);
  }
  return runAgyTurn(opts);
}
