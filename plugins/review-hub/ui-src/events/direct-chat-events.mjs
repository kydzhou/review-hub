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

const QUICK_LIVE_WAKE_TEXT =
  '检测到后台任务可能已卡住或长时间未自动唤醒。请先用 manage_task(action="list" / "status") 检查后台任务真实状态：若仍在正常推进请继续等待；若已完成漏通知或明显卡死无输出，请读取结果或 kill 清理后直接接着当前进度完成本阶段并按原要求交回执（严禁重复改码）。';

async function sendDirectChatMessage({ overrideText = '', blindSafeWake = false } = {}) {
  const dc = state.directChat;
  if (!dc || dc.sending) return;
  const text = blindSafeWake ? '' : String(overrideText || dc.inputDraft || '').trim();
  if (!blindSafeWake && !text) {
    showToast('请先输入想对他说的话', true);
    return;
  }
  const targetRunId = dc.runId;
  const targetPid = dc.pid;
  const allowWrite = Boolean(!blindSafeWake && dc.allowWrite && dc.eligibility?.canToggleWrite);
  const prevDraft = dc.inputDraft || '';

  dc.sending = true;
  dc.error = '';
  if (!blindSafeWake) {
    dc.optimisticUserMsg = text;
    dc.sentAtIso = new Date().toISOString();
    if (!overrideText) dc.inputDraft = '';
    dc.scrollToBottom = true;
  }
  render();

  try {
    const res = await callTool('app_send_participant_chat', {
      runId: targetRunId,
      participantId: targetPid,
      ...(blindSafeWake ? { blindSafeWake: true } : { message: text, allowWrite }),
    });
    if (!state.directChat || state.directChat.runId !== targetRunId || state.directChat.pid !== targetPid) {
      return;
    }
    if (res?.liveNudge) {
      state.directChat.sending = false;
      state.directChat.pendingCmdId = '';
      state.directChat.optimisticUserMsg = '';
      state.directChat.eligibility = res?.eligibility || state.directChat.eligibility;
      render();
      showToast(
        blindSafeWake
          ? '🔔 已发送盲审安全唤醒提醒，原流水线将继续等待交卷'
          : '🔔 已唤醒运行中的对话，原流水线将继续自动接收回执',
      );
      void hydrateFullState({ includePickers: false, background: true });
      if (!blindSafeWake) {
        setTimeout(() => {
          if (state.directChat?.runId === targetRunId && state.directChat?.pid === targetPid) {
            void refreshDirectChat({ silent: true, scrollToBottom: true });
          }
        }, 1200);
      }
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
    if (!blindSafeWake && !overrideText) state.directChat.inputDraft = prevDraft;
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
  byId('quickWakeDirectChatBtn')?.addEventListener('click', () => {
    void sendDirectChatMessage({ overrideText: QUICK_LIVE_WAKE_TEXT });
  });
  byId('blindSafeWakeBtn')?.addEventListener('click', () => {
    void sendDirectChatMessage({ blindSafeWake: true });
  });
}
