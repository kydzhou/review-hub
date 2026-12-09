import { applySettlementStepMethods } from './steps/settlement.mjs';
import { applyParallelReviewSlotMethods } from './steps/parallel-review-slot.mjs';
import { applyParallelReviewStepMethods } from './steps/parallel-review-step.mjs';
import { applyWorkStepMethods } from './steps/work-steps.mjs';
import { applyWritableReceiptRepairMethods } from './runner/receipt-repair.mjs';

// =============================================================================
// Facade: Runner Step Mixin Assembly
// Mounts all 4 step mixins + writable receipt-repair helpers (all 13 original
// step methods preserved when applied to an empty class).
// =============================================================================

export function applyRunnerStepMethods(TargetClass) {
  applySettlementStepMethods(TargetClass);
  applyParallelReviewSlotMethods(TargetClass);
  applyParallelReviewStepMethods(TargetClass);
  applyWorkStepMethods(TargetClass);
  applyWritableReceiptRepairMethods(TargetClass);
}
