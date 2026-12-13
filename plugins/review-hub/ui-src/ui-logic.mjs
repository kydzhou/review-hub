// Pure UI state, dictionary, participant conclusion projection, monotonic acceptance, and draft-isolation logic.
// Facade with explicit named re-exports only (46 public symbols, zero DOM dependencies, zero private helper leaks).

export {
  STATUS_META,
  STEP_STATUS_META,
  KIND_LABELS,
  FOCUS_LABELS,
  TRIAGE_MODE_LABELS,
  VERDICT_META,
  ACTION_META,
  PATCH_RISK_META,
  LIVE_PHASE_META,
  getStatusMeta,
  getVerdictMeta,
  getActionMeta,
  getPatchRiskMeta,
  getLivePhaseMeta,
  normalizeCodexServiceTierClient,
  formatCodexServiceTierLabelClient,
  formatParticipantModelLine,
  buildCompactProgressPhases,
  fmtDurationSec,
  formatCodexQuotaView,
  detectSidePaneSurface,
  resolveRunListLayout,
} from './logic/display-meta-and-phases.mjs';

export {
  isLegacyStopUnverifiedRun,
  getActiveStepParticipantIds,
  getParticipantLatestConclusion,
  getLatestGatePreview,
  getParticipantCardStatus,
  getParticipantActivityView,
  classifyReviewIssuesForFocus,
  resolveHistoryReviewFocus,
} from './logic/card-projections.mjs';

export {
  isAbsoluteWorkspacePathClient,
  normalizeWorkspacePathClient,
  workspacePathsEqualClient,
  resolveProjectMatchedConversationClient,
  resolveEffectiveWorkspaceClient,
  resetDraftForWorkspaceChange,
  reconcileDraftWorkspaceBeforeSubmit,
  allocateNextParticipantId,
  reconcilePresetModelsWithPickers,
  detectDraftReviewerMode,
  applyReviewerCompositionPreset,
  addReviewerToDraft,
  makeNewStepClient,
} from './logic/draft-and-workspace.mjs';

export {
  buildInitialUiState,
  bumpUserActionSeq,
  setDecisionDraft,
  bindPendingDecisionCommand,
  compareLiveCursors,
  acceptHubState,
} from './logic/state-sync.mjs';
