// =============================================================================
// Facade: Safe Cleanup Scanner, Executor, Retry & Session Cleanup Helpers
// Explicit named re-exports only (10 public symbols, zero private helper leaks).
// =============================================================================

export {
  SAFE_TEST_CACHE_SPECS,
  isDefaultCleanableStatus,
  calcPathStats,
  cleanupAgyConversationsSafely,
  collectRunAutoCreatedSessions,
} from './cleanup/session-cleanup.mjs';

export {
  projectPendingCleanupTasksForPublic,
  listPendingCleanupTasks,
  scanCleanupCandidates,
} from './cleanup/journal-and-preview.mjs';

export {
  executeCleanup,
} from './cleanup/executor.mjs';

export {
  retryCleanupTask,
  dismissCleanupTask,
} from './cleanup/retry-executor.mjs';
