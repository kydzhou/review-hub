import { state, render, showToast, callTool, hydrateFullState } from '../ui-state.mjs';

let directChatPollTimer = null;

export function stopDirectChatPoll() {
  if (directChatPollTimer) {
    clearTimeout(directChatPollTimer);
    directChatPollTimer = null;
  }
}

export function closeDirectChat() {
  stopDirectChatPoll();
  state.directChat = null;
  render();
}

export async function refreshDirectChat({ silent = false, scrollToBottom = false } = {}) {
  const dc = state.directChat;
  if (!dc || !dc.runId || !dc.pid) return;
  const targetRunId = dc.runId;
  const targetPid = dc.pid;
  const pendingCmdId = dc.pendingCmdId || '';

  if (!silent) {
    dc.loading = true;
    render();
  }

  try {
    const res = await callTool('app_read_participant_chat', {
      runId: targetRunId,
      participantId: targetPid,
      limit: 36,
      ...(pendingCmdId ? { pendingCmdId } : {}),
    });
    if (!state.directChat || state.directChat.runId !== targetRunId || state.directChat.pid !== targetPid) {
      return;
    }

    const cur = state.directChat;
    cur.loading = false;
    cur.eligibility = res?.eligibility || cur.eligibility;
    if (res?.ok === false) {
      cur.error = res.error || '无法读取该对话记录';
    } else {
      cur.error = '';
      cur.messages = Array.isArray(res?.messages) ? res.messages : [];
    }

    const pr = res?.pendingResult || null;
    if (pendingCmdId && pr) {
      stopDirectChatPoll();
      cur.sending = false;
      cur.pendingCmdId = '';
      const sentText = cur.optimisticUserMsg || '';
      cur.optimisticUserMsg = '';
      if (pr.ok === false) {
        cur.error = pr.error || '发送消息失败';
        showToast(cur.error, true);
      } else {
        // Ensure reply is visible immediately even if transcript flush lags by a moment
        const replyText = String(pr.replyText || '').trim();
        const lastMsg = cur.messages[cur.messages.length - 1];
        if (replyText && (!lastMsg || lastMsg.role !== 'assistant' || !lastMsg.text.includes(replyText.slice(0, 40)))) {
          if (sentText) {
            const hasSent = cur.messages.slice(-3).some((m) => m.role === 'user' && m.text.includes(sentText.slice(0, 40)));
            if (!hasSent) {
              cur.messages = [...cur.messages, { role: 'user', tag: '总控台直发', text: sentText, at: cur.sentAtIso || '' }];
            }
          }
          cur.messages = [...cur.messages, { role: 'assistant', tag: '', text: replyText, at: pr.completedAt || '' }];
        }
        cur.scrollToBottom = true;
        showToast('已收到对方回复');
        void hydrateFullState({ includePickers: false, forceRefreshContexts: true, background: true });
      }
    } else if (scrollToBottom) {
      cur.scrollToBottom = true;
    }

    render();

    if (state.directChat?.pendingCmdId) {
      scheduleDirectChatPoll();
    }
  } catch (err) {
    if (!state.directChat || state.directChat.runId !== targetRunId || state.directChat.pid !== targetPid) {
      return;
    }
    state.directChat.loading = false;
    state.directChat.error = err?.message || '读取对话记录失败';
    render();
    if (state.directChat.pendingCmdId) {
      scheduleDirectChatPoll();
    }
  }
}

function scheduleDirectChatPoll() {
  stopDirectChatPoll();
  if (!state.directChat?.pendingCmdId) return;
  directChatPollTimer = setTimeout(() => {
    directChatPollTimer = null;
    void refreshDirectChat({ silent: true });
  }, 1500);
}

export async function openParticipantDirectChat(run, pid) {
  if (!run || !pid) return;
  stopDirectChatPoll();
  state.showRunSwitcher = false;
  state.showCreateModal = false;
  state.showCleanupModal = false;
  state.showMoreModal = false;
  state.directChat = {
    runId: run.id,
    pid,
    loading: true,
    messages: [],
    eligibility: null,
    error: '',
    inputDraft: '',
    allowWrite: false,
    sending: false,
    pendingCmdId: '',
    optimisticUserMsg: '',
    sentAtIso: '',
    scrollToBottom: true,
  };
  render();
  await refreshDirectChat({ silent: false, scrollToBottom: true });
}

async function sendDirectChatMessage() {
  const dc = state.directChat;
  if (!dc || dc.sending) return;
  const text = String(dc.inputDraft || '').trim();
  if (!text) {
    showToast('请先输入想对他说的话', true);
    return;
  }
  const targetRunId = dc.runId;
  const targetPid = dc.pid;
  const allowWrite = Boolean(dc.allowWrite && dc.eligibility?.canToggleWrite);

  dc.sending = true;
  dc.error = '';
  dc.optimisticUserMsg = text;
  dc.sentAtIso = new Date().toISOString();
  dc.inputDraft = '';
  dc.scrollToBottom = true;
  render();

  try {
    const res = await callTool('app_send_participant_chat', {
      runId: targetRunId,
      participantId: targetPid,
      message: text,
      allowWrite,
    });
    if (!state.directChat || state.directChat.runId !== targetRunId || state.directChat.pid !== targetPid) {
      return;
    }
    state.directChat.pendingCmdId = res?.cmdId || '';
    state.directChat.eligibility = res?.eligibility || state.directChat.eligibility;
    render();
    scheduleDirectChatPoll();
  } catch (err) {
    if (!state.directChat || state.directChat.runId !== targetRunId || state.directChat.pid !== targetPid) {
      return;
    }
    state.directChat.sending = false;
    state.directChat.pendingCmdId = '';
    state.directChat.inputDraft = text;
    state.directChat.optimisticUserMsg = '';
    state.directChat.error = err?.message || '发送消息失败';
    showToast(state.directChat.error, true);
    render();
  }
}

export function bindDirectChatEvents(byId) {
  byId('closeDirectChatBtn')?.addEventListener('click', () => closeDirectChat());
  byId('refreshDirectChatBtn')?.addEventListener('click', () => {
    void refreshDirectChat({ silent: false, scrollToBottom: true });
  });
  const inputEl = byId('directChatInput');
  inputEl?.addEventListener('input', (e) => {
    if (state.directChat) state.directChat.inputDraft = e.target.value;
  });
  inputEl?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void sendDirectChatMessage();
    }
  });
  byId('directChatAllowWriteChk')?.addEventListener('change', (e) => {
    if (state.directChat) state.directChat.allowWrite = e.target.checked;
  });
  byId('sendDirectChatBtn')?.addEventListener('click', () => {
    void sendDirectChatMessage();
  });
}
