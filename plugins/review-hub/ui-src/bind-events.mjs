import { state, getSelectedRun } from './ui-state.mjs';
import {
  bindParticipantModelSelectors,
  bindCleanupModalEvents,
  bindCreateModalEvents,
  bindMoreModalEvents,
} from './events/modal-events.mjs';
import {
  bindTopbarAndSwitcherEvents,
  bindMainScreenEvents,
} from './events/main-events.mjs';
import { bindDirectChatEvents } from './events/direct-chat-events.mjs';

export { bindParticipantModelSelectors };

export function bindEvents() {
  const byId = (id) => document.getElementById(id);
  const run = getSelectedRun();

  bindTopbarAndSwitcherEvents(byId, run);

  if (state.showCleanupModal) {
    bindCleanupModalEvents(byId, run);
    return;
  }

  if (state.showCreateModal && state.draft) {
    bindCreateModalEvents(byId);
    return;
  }

  if (!run) return;

  if (state.directChat && state.directChat.runId === run.id) {
    bindDirectChatEvents(byId, run);
    return;
  }

  if (state.showMoreModal) {
    bindMoreModalEvents(byId, run);
    return;
  }

  bindMainScreenEvents(byId, run);
}
