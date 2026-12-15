// =============================================================================
// Facade: Structured Receipt Validation, Routing & Model Projections
// Explicit named re-exports only (39 public symbols, zero private helper leaks).
// =============================================================================

export {
  resolvePrimaryOwnerParticipantId,
  classifyParticipantRole,
  isProtectedVisiblePrimaryAgySession,
  isProtectedVisiblePrimaryAgySessionInRuns,
  collectProtectedVisiblePrimaryAgySessionIds,
  isSeparatedImplementerSlot,
  shouldPauseOnContextHigh,
  shouldAutoHideManagedSession,
  resolveDesignerEscalationTarget,
  getEffectiveStepParticipantIds,
  getBlockingSeveritiesForFocus,
  isIssueBlockingForFocus,
  classifyReviewIssuesForFocus,
  resolveHistoryReviewFocus,
  buildFullAnchorKey,
  shouldUseCompactInvariantsAnchor,
} from './routing/roles-and-sidebar.mjs';

export {
  MAX_DESIGNER_ESCALATION_LOOPS,
  validateStructuredReceipt,
  readStructuredResult,
  computeLatestCommittedBoundary,
  isAttemptSupersededBySettlement,
  findActiveUnsettledReviewManifestBatch,
  verifyAttemptStepKindMatch,
  isReadonlyReceiptRepairAttempt,
  reconcileRepairedReceiptWithOriginal,
  evaluateReceiptRepairEligibility,
  normalizeReviewerOutcome,
  deduplicateRoundIssueIds,
} from './routing/receipts-validation.mjs';

export {
  shouldResetReviewRejectCountOnResume,
  evaluateBackEdgeLoopLimit,
  isCleanReviewerPass,
  shouldForceFullReviewOnEntry,
  resolveParallelReviewSkipPlan,
  evaluateParallelReviewStep,
  evaluateTriageStep,
  evaluateExecuteStep,
  evaluateDesignerEscalationStep,
} from './routing/step-evaluators.mjs';

export {
  buildPauseActionSpec,
} from './routing/pause-actions.mjs';

export {
  projectRunSummariesForHost,
  resolveDefaultRunIdForConversation,
  selectInspectConversations,
  serializeRunSummaryForInspect,
  buildInspectPayload,
  serializeRunForModel,
  formatRunOutline,
  getVerifiedRunHandoffMaterial,
  buildReviewerSessionHandoffDigest,
  findPriorTriageForReviewStep,
  extractUpstreamTechnicalHandoff,
  formatUpstreamTechnicalHandoffMarkdown,
  buildClosingAuditSummaryMarkdown,
} from './routing/projections-and-handoff.mjs';

export {
  applyParallelReviewTransitionInMutation,
  reconcilePausedRunActionSpec,
  migrateLegacyRun,
  applyRunPatch,
} from './routing/run-transitions.mjs';
