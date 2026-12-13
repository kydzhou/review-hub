import {
  detectSidePaneSurface,
  resolveRunListLayout,
  acceptHubState,
  formatCodexQuotaView,
} from './ui-logic.mjs';
import {
  app,
  state,
  registerUiHooks,
  isUserInteractingWithInput,
  esc,
  applyTheme,
  getSelectedRun,
  getSelectedSummary,
  scheduleNextPoll,
  ensureElapsedTicker,
  hydrateFullState,
} from './ui-state.mjs';
import {
  patchLiveActivityDom,
  patchParticipantContextsDom,
  renderRunDetailBody,
  renderRunListItems,
  renderUnboundConversationCard,
} from './render-main.mjs';
import { renderMoreModalView, renderCleanupView, renderCreateView } from './render-modals.mjs';
import { renderDirectChatView } from './render-direct-chat.mjs';
import { bindEvents } from './bind-events.mjs';

function renderRunDetail(run) {
  if (state.directChat && state.directChat.runId === run.id) return renderDirectChatView(run);
  if (state.showMoreModal) return renderMoreModalView(run);
  return renderRunDetailBody(run);
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;
  state.pendingStructuralRender = false;

  const prevWinY = window.scrollY || 0;
  const prevLogScroll = document.getElementById('runLogsBox')?.scrollTop || 0;
  const prevLiveScroll = document.getElementById('liveEventsList')?.scrollTop || 0;
  const prevChatScroll = document.getElementById('directChatFeed')?.scrollTop || 0;

  if (!state.hub) {
    root.innerHTML = `<div class="hub-shell"><div class="card"><div class="empty">正在连接双评审总控台...</div></div></div>`;
    return;
  }

  const sys = state.hub.system || {};
  const codexQuotaView = formatCodexQuotaView(sys.codexQuota, {
    codexAvailable: Boolean(sys.codexAvailable),
    refreshing: Boolean(state.quotaRefreshing),
  });
  const runs = state.hub.runs || [];
  const selectedFull = getSelectedRun();
  const selectedSummary = getSelectedSummary();
  const pendingCleanupCount = (state.pendingCleanupTasks || []).length;
  const layout = resolveRunListLayout({
    isSidePane: state.isSidePane,
    viewportWidth: window.innerWidth || 1280,
    sidebarOverride: state.sidebarOverride,
  });

  root.innerHTML = `
    <div class="hub-shell ${layout.showSidebar ? '' : 'compact-pane'}">
      <div class="topbar">
        <div class="brand">
          <div class="brand-mark">RH</div>
          <div class="brand-title">双评审总控台</div>
          <button
            class="btn btn-sm ${sys.sidecarOnline ? '' : 'btn-warn'}"
            id="sidecarStatusBtn"
            title="点击查看后台服务详情"
          >
            <span class="dot ${sys.sidecarOnline ? 'ok' : 'warn'}"></span>
            ${sys.sidecarOnline ? '后台就绪' : '后台未启用'}
          </button>
          ${
            codexQuotaView.visible
              ? `<button
                   class="btn btn-sm"
                   id="codexQuotaBtn"
                   title="${esc(codexQuotaView.tooltip)}"
                   ${state.quotaRefreshing ? 'disabled' : ''}
                 >
                   <span class="dot ${esc(codexQuotaView.dotCls)}"></span>
                   ${esc(codexQuotaView.pillText)}
                 </button>`
              : ''
          }
        </div>

        <div class="bar-group">
          ${
            layout.useDropdownSwitcher
              ? `<button class="btn ${state.showRunSwitcher ? 'btn-active' : ''}" id="toggleRunSwitcherBtn" ${state.busy ? 'disabled' : ''}>
                   📋 任务 (${runs.length}) ${state.showRunSwitcher ? '▴' : '▾'}
                 </button>`
              : ''
          }
          <button class="btn btn-primary" id="openCreateBtn" ${state.busy ? 'disabled' : ''}>＋ 新建任务</button>
          <button class="btn" id="openCleanupBtn" ${state.busy ? 'disabled' : ''}>
            🧹 一键清理${pendingCleanupCount > 0 ? ` <span class="pill critical" style="padding:0 5px;">${pendingCleanupCount}</span>` : ''}
          </button>
          <button
            class="btn ${sys.soundNotifyEnabled ? 'btn-active' : ''}"
            id="toggleSoundNotifyBtn"
            title="${sys.soundNotifyEnabled ? '智能提示音已开启：已归档评审与自动流转静音；普通对话完成与总控台需你介入/结案时响铃（点击关闭）' : '智能提示音已关闭。点击开启：仅普通未归档对话完成与总控台需你拍板/过闸门/结案时响铃，已归档评审全程静音（建议同步关闭 AgY 自带声音避免重响）'}"
            ${state.busy ? 'disabled' : ''}
          >
            ${sys.soundNotifyEnabled ? '🔔' : '🔇'}
          </button>
          <button class="btn" id="refreshAllBtn" ${state.busy ? 'disabled' : ''}>↻ 刷新</button>
        </div>
      </div>

      ${
        layout.useDropdownSwitcher && state.showRunSwitcher
          ? `<div class="run-switcher-pop">
               <div class="card-head" style="margin-bottom:0;">
                 <span class="card-title">切换任务 (${runs.length})</span>
                 <div class="bar-group">
                   ${
                     layout.canPinSidebar
                       ? `<button class="btn btn-sm" id="pinSidebarBtn">◧ 固定到左侧</button>`
                       : ''
                   }
                   <button class="btn btn-sm" id="closeRunSwitcherBtn">关闭</button>
                 </div>
               </div>
               <div class="run-switcher-list">
                 ${renderRunListItems(runs, selectedSummary)}
               </div>
             </div>`
          : ''
      }

      ${
        state.toast
          ? `<div id="hubToastBanner" class="banner ${state.toast.isError ? 'critical' : 'healthy'}" style="padding:7px 11px;">
               <span>${esc(state.toast.text)}</span>
             </div>`
          : ''
      }

      ${
        state.showSidecarHelp || !sys.sidecarOnline
          ? `<div class="banner ${sys.sidecarOnline ? 'info' : 'warning'}">
               <div class="topbar">
                 <strong>${sys.sidecarOnline ? '后台服务状态正常' : '首次使用需启用后台编排器（一次性配置）'}</strong>
                 <button class="btn btn-sm" id="closeSidecarHelpBtn">收起</button>
               </div>
               <div style="font-size:12px;">
                 ${
                   sys.sidecarOnline
                     ? `后台编排器在线（PID ${esc(sys.sidecarPid || '—')}） · Codex 通道：${sys.codexAvailable ? '已就绪（无需开启桌面端）' : '未安装（可正常使用纯 Antigravity 模式）'}`
                     : '在 ~/.gemini/config/config.json 的 sidecars 字段中开启一次即可：'
                 }
               </div>
               ${
                 codexQuotaView.visible && codexQuotaView.detailLine
                   ? `<div style="font-size:12px;color:var(--rh-text-2);">${esc(codexQuotaView.detailLine)}</div>`
                   : ''
               }
               ${!sys.sidecarOnline ? `<pre class="code-snip">${esc(sys.sidecarEnableSnippet || '')}</pre>` : ''}
             </div>`
          : ''
      }

      <div class="hub-grid ${layout.showSidebar ? '' : 'single-col'}">
        ${
          layout.showSidebar
            ? `<div class="card">
                 <div class="card-head">
                   <span class="card-title">任务列表 (${runs.length})</span>
                   <button class="btn btn-sm" id="collapseSidebarBtn" title="收起左侧任务列表">‹ 收起</button>
                 </div>
                 <div class="run-list">
                   ${renderRunListItems(runs, selectedSummary)}
                 </div>
               </div>`
            : ''
        }

        <div>
          ${
            state.showCleanupModal
              ? renderCleanupView()
              : state.showCreateModal
                ? renderCreateView()
                : selectedFull
                  ? renderRunDetail(selectedFull)
                  : selectedSummary
                    ? `<div class="card"><div class="empty">正在加载任务...</div></div>`
                    : state.noBoundRunForCurrentConv
                      ? renderUnboundConversationCard(runs)
                      : `<div class="card"><div class="empty">请选择或新建一个任务开始使用。</div></div>`
          }
        </div>
      </div>
    </div>
  `;

  window.scrollTo(0, prevWinY);
  const logBox = document.getElementById('runLogsBox');
  if (logBox) logBox.scrollTop = prevLogScroll;
  const liveBox = document.getElementById('liveEventsList');
  if (liveBox) liveBox.scrollTop = prevLiveScroll;
  const chatBox = document.getElementById('directChatFeed');
  if (chatBox) {
    if (state.directChat?.scrollToBottom) {
      chatBox.scrollTop = chatBox.scrollHeight;
      state.directChat.scrollToBottom = false;
    } else {
      chatBox.scrollTop = prevChatScroll;
    }
  }

  ensureElapsedTicker();
  bindEvents();
}


registerUiHooks({ render, patchLiveActivityDom, patchParticipantContextsDom });

app.ontoolinput = () => {
  if (!state.hub) render();
};

app.ontoolresult = (res) => {
  if (res?.structuredContent) {
    const acc = acceptHubState(state, res.structuredContent, { source: 'tool_result', force: true });
    render();
    if (acc.needsHydrate) {
      void hydrateFullState({ includePickers: true });
    } else {
      scheduleNextPoll();
    }
  }
};

app.onhostcontextchanged = (ctx) => applyTheme(ctx);

let resizeTimer = null;
let lastSidebarLayoutShown = null;
window.addEventListener('resize', () => {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const next = resolveRunListLayout({
      isSidePane: state.isSidePane,
      viewportWidth: window.innerWidth || 1280,
      sidebarOverride: state.sidebarOverride,
    }).showSidebar;
    if (next !== lastSidebarLayoutShown && !isUserInteractingWithInput()) {
      lastSidebarLayoutShown = next;
      render();
    }
  }, 120);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.showRunSwitcher) {
    state.showRunSwitcher = false;
    render();
  }
});

async function boot() {
  render();
  try {
    await app.connect();
    applyTheme(app.getHostContext());
    state.isSidePane = detectSidePaneSurface(app.getHostCapabilities());
    lastSidebarLayoutShown = resolveRunListLayout({
      isSidePane: state.isSidePane,
      viewportWidth: window.innerWidth || 1280,
      sidebarOverride: state.sidebarOverride,
    }).showSidebar;
    render();
    setTimeout(() => {
      if (!state.hub || (!state.selectedRunFull && !state.noBoundRunForCurrentConv)) {
        void hydrateFullState({ includePickers: true });
      }
    }, 60);
  } catch (err) {
    const root = document.getElementById('root');
    if (root) {
      root.innerHTML = `<div class="hub-shell"><div class="card"><div class="empty">连接失败：${esc(err?.message || err)}</div></div></div>`;
    }
  }
}

boot();

