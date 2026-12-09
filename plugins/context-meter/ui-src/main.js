import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';

const app = new App({ name: 'Context Meter', version: '1.2.0' }, {});

const state = {
  viewMode: 'aux_pane', // 'aux_pane' | 'global'
  data: null,
  owningId: null, // Exact owning conversation ID from Antigravity _meta
  selectedId: null, // Currently displayed conversation ID
  showSwitcher: false,
  showSettings: false,
  showDetail: false,
  toast: null,
  searchQuery: '',
  filterMode: 'all',
  sortBy: 'usage',
  isRefreshing: false,
  editingLimitModel: null,
  lastError: '',
};

let refreshTimer = null;
let toastTimer = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtRelTime(ms) {
  if (!ms) return '—';
  const sec = Math.floor(Math.max(0, Date.now() - ms) / 1000);
  if (sec < 10) return '刚刚';
  if (sec < 60) return `${sec}秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  return `${Math.floor(hr / 24)}天前`;
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function ingestData(payload, { isInitialToolResult = false } = {}) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.viewMode === 'global' || payload.viewMode === 'aux_pane') {
    state.viewMode = payload.viewMode;
  }
  state.data = payload;
  state.lastError = '';

  if (state.viewMode === 'aux_pane') {
    // Capture the exact owning conversation ID sent by Antigravity host metadata
    if (payload.owningConversationId) {
      state.owningId = payload.owningConversationId;
    }
    if (isInitialToolResult || !state.selectedId) {
      // On open, ALWAYS lock onto the owning conversation (never hijack to another thread!)
      state.selectedId = payload.owningConversationId || payload.selectedId || payload.activeMainId || null;
    } else if (payload.selectedId) {
      state.selectedId = payload.selectedId;
    }
  }

  scheduleAutoRefresh();
  render();
}

function scheduleAutoRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  const sec = state.data?.settings?.autoRefreshSec ?? 4;
  if (sec > 0) {
    refreshTimer = setInterval(() => {
      if (!document.hidden && !state.isRefreshing) {
        refreshNow();
      }
    }, sec * 1000);
  }
}

async function refreshNow(extraArgs = {}) {
  if (state.isRefreshing) return;
  state.isRefreshing = true;
  try {
    const toolName = state.viewMode === 'global' ? 'app_get_dashboard' : 'app_get_single';
    const args =
      state.viewMode === 'global'
        ? extraArgs
        : {
            // Keep pinned to selectedId (which defaults to this tab's owning conversation)
            selectedId: state.selectedId || state.owningId || undefined,
            ...extraArgs,
          };
    const res = await app.callServerTool({ name: toolName, arguments: args });
    if (res?.structuredContent) {
      ingestData(res.structuredContent);
    }
  } catch (err) {
    state.lastError = err?.message || '刷新失败';
    render();
  } finally {
    state.isRefreshing = false;
  }
}

async function saveSettings(patch) {
  try {
    const res = await app.callServerTool({
      name: 'app_save_settings',
      arguments: {
        viewMode: state.viewMode,
        selectedId: state.selectedId || state.owningId || undefined,
        ...patch,
      },
    });
    if (res?.structuredContent) {
      ingestData(res.structuredContent);
    }
  } catch (err) {
    showToast(`保存失败: ${err?.message || err}`, true);
  }
}

function showToast(text, isError = false) {
  state.toast = { text, isError };
  render();
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 4000);
}

function renderSettings(settings, isGlobal, counts) {
  if (!state.showSettings) return '';
  return `
    <div class="card settings-panel">
      <div class="settings-row">
        <strong>监控设置</strong>
        <button class="btn" id="closeSettingsBtn">完成</button>
      </div>
      <div class="settings-row">
        <span>预警 / 高危线（%）</span>
        <div class="settings-inputs">
          <input id="warnPctInput" class="num-input" type="number" min="10" max="95" value="${settings.warnPct}" />
          <span>/</span>
          <input id="critPctInput" class="num-input" type="number" min="15" max="100" value="${settings.critPct}" />
          <button class="btn" id="saveThresholdsBtn">应用</button>
        </div>
      </div>
      <div class="settings-row">
        <span>达 ${settings.warnPct}% 自动行内提醒（0 token）</span>
        <button class="btn ${settings.chatAlertEnabled !== false ? 'btn-active' : ''}" id="toggleChatAlertBtn">
          ${settings.chatAlertEnabled !== false ? '已开启' : '已关闭'}
        </button>
      </div>
      <div class="settings-row">
        <span>自动刷新</span>
        <select id="autoRefreshSelect" class="conv-select" style="flex:0 0 100px;height:25px;">
          <option value="0" ${settings.autoRefreshSec === 0 ? 'selected' : ''}>手动</option>
          <option value="2" ${settings.autoRefreshSec === 2 ? 'selected' : ''}>2 秒</option>
          <option value="4" ${settings.autoRefreshSec === 4 ? 'selected' : ''}>4 秒</option>
          <option value="10" ${settings.autoRefreshSec === 10 ? 'selected' : ''}>10 秒</option>
        </select>
      </div>
      ${
        isGlobal
          ? `<div class="settings-row">
               <span>子代理对话（${counts?.totalSubagents ?? 0}）</span>
               <button class="btn ${settings.showSubagents ? 'btn-active' : ''}" id="toggleSubagentsBtn">
                 ${settings.showSubagents ? '已显示' : '已隐藏（默认）'}
               </button>
             </div>`
          : ''
      }
    </div>
  `;
}

function renderAuxPane(data) {
  const s = data.settings;
  const c = data.current;
  const options = Array.isArray(data.options) ? data.options : [];
  const warnPct = s.warnPct ?? 75;
  const critPct = s.critPct ?? 90;
  const isViewingOther = Boolean(state.owningId && c && c.id !== state.owningId);

  let cardHtml = `<div class="card"><div class="empty-state">本对话尚无模型调用记录，发送第一条消息后自动显示。</div></div>`;

  if (c) {
    const barW = Math.min(100, Math.max(0, c.usagePct));

    const limitHtml =
      state.editingLimitModel === c.model
        ? `<span class="settings-inputs">
             <input id="inlineLimitInput" class="num-input limit-input" type="number" min="8000" max="20000000" step="1000" value="${c.contextLimit}" />
             <button class="btn" id="saveInlineLimitBtn">存</button>
             <button class="btn" id="cancelInlineLimitBtn">取消</button>
           </span>`
        : `<button class="limit-inline-btn mono" id="editLimitBtn" title="自定义该模型上下文上限">上限 ${fmtTokens(c.contextLimit)}${c.isLimitOverridden ? '*' : ''} ✎</button>`;

    const bannerHtml =
      c.health === 'critical'
        ? `<div class="banner critical">高危水位（≥${critPct}%），即将触发自动压缩，建议立即输入 /compact。</div>`
        : c.health === 'warning'
          ? `<div class="banner warning">已达预警水位（≥${warnPct}%），阶段收尾后建议输入 /compact。</div>`
          : c.justCompacted
            ? `<div class="banner info">刚完成压缩（摘要约 ${fmtTokens(c.lastCheckpoint?.summaryTokens || 0)}），下轮回复后刷新精确值。</div>`
            : '';

    const healthLabel = c.health === 'critical' ? '高危' : c.health === 'warning' ? '预警' : '正常';

    cardHtml = `
      <div class="card">
        <div class="hero-head">
          <div class="hero-title" title="${esc(c.title)}">${esc(c.title)}</div>
          <span class="pill ${c.health}">${healthLabel}</span>
        </div>

        <div class="hero-meta">
          <span class="pill info">${esc(c.modelDisplay)}</span>
          ${limitHtml}
          ${s.chatAlertEnabled !== false ? `<span class="brand-sub">≥${warnPct}%自动行内提醒</span>` : ''}
        </div>

        <div class="hero-numbers">
          <div>
            <span class="big-num ${c.health}">${fmtTokens(c.latestContextTokens)}</span>
            <span class="denom">/ ${fmtTokens(c.contextLimit)}</span>
          </div>
          <span class="pct-badge ${c.health}">${c.usagePct.toFixed(1)}%</span>
        </div>

        <div class="meter-track">
          <div class="meter-fill ${c.health}" style="width:${barW}%"></div>
          <div class="meter-tick warn" style="left:${warnPct}%" title="预警线 ${warnPct}%"></div>
          <div class="meter-tick crit" style="left:${critPct}%" title="高危线 ${critPct}%"></div>
        </div>

        <div class="meter-foot">
          <span>剩余 <strong class="mono">${fmtTokens(c.remainingTokens)}</strong> · 缓存 ${c.lastCacheHitPct}%</span>
          <span>${fmtRelTime(c.updatedMs)}</span>
        </div>

        ${bannerHtml}
        ${state.toast ? `<div class="toast ${state.toast.isError ? 'err' : ''}" style="margin-top:7px;">${esc(state.toast.text)}</div>` : ''}

        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <button class="detail-toggle" id="toggleDetailBtn">
            ${state.showDetail ? '收起本轮明细 ▴' : '展开本轮明细 ▾'}
          </button>
          <div style="display:flex;align-items:center;gap:8px;">
            ${isViewingOther ? `<button class="detail-toggle" id="backToOwningBtn" style="color:var(--cm-accent);">回到本对话</button>` : ''}
            ${
              options.length > 1
                ? `<button class="detail-toggle" id="toggleSwitcherBtn">
                     ${state.showSwitcher ? '收起切换 ▴' : '切换其他对话 ▾'}
                   </button>`
                : ''
            }
          </div>
        </div>

        ${
          state.showDetail
            ? `<div class="detail-strip">
                 <div class="detail-cell"><div class="detail-k">新输入</div><div class="detail-v">${fmtTokens(c.latestInputTokens)}</div></div>
                 <div class="detail-cell"><div class="detail-k">缓存读取</div><div class="detail-v">${fmtTokens(c.latestCacheReadTokens)}</div></div>
                 <div class="detail-cell"><div class="detail-k">输出 / 步</div><div class="detail-v">${fmtTokens(c.latestOutputTokens)} · #${c.latestStepIndex}</div></div>
               </div>`
            : ''
        }
      </div>
    `;
  }

  return `
    <div class="app-shell mode-aux">
      <div class="topbar">
        <div class="brand">
          <span class="dot ${c?.isRunning ? 'running' : ''}"></span>
          <span class="brand-title">${isViewingOther ? '上下文监控（其他对话）' : '本对话上下文'}</span>
          ${c?.isRunning ? `<span class="pill healthy" style="font-size:10px;">生成中</span>` : ''}
        </div>
        <div class="topbar-actions">
          <button class="btn btn-icon" id="refreshBtn" title="立即刷新">↻</button>
          <button class="btn btn-icon ${state.showSettings ? 'btn-active' : ''}" id="settingsBtn" title="设置">⚙</button>
        </div>
      </div>

      ${renderSettings(s, false, null)}

      ${
        state.showSwitcher && options.length > 1
          ? `<div class="selector-bar">
               <select id="convSelect" class="conv-select">
                 ${options
                   .map(
                     (o) => `<option value="${esc(o.id)}" ${c && o.id === c.id ? 'selected' : ''}>
                       ${o.id === state.owningId ? '★ ' : o.isRunning ? '● ' : ''}${esc(o.title.slice(0, 38))}
                     </option>`,
                   )
                   .join('')}
               </select>
               ${isViewingOther ? `<button class="btn btn-active" id="backToOwningBtn2">本对话</button>` : ''}
             </div>`
          : ''
      }

      ${state.lastError ? `<div class="banner critical">${esc(state.lastError)}</div>` : ''}
      ${cardHtml}
    </div>
  `;
}

function renderGlobalDashboard(data) {
  const s = data.settings;
  const warnPct = s.warnPct ?? 75;
  const critPct = s.critPct ?? 90;
  const q = state.searchQuery.trim().toLowerCase();

  let list = (data.conversations || []).filter((c) => {
    if (state.filterMode === 'warning' && c.usagePct < warnPct) return false;
    if (state.filterMode === 'critical' && c.usagePct < critPct) return false;
    if (state.filterMode === 'running' && !c.isRunning) return false;
    if (q && !`${c.title} ${c.id} ${c.modelDisplay}`.toLowerCase().includes(q)) return false;
    return true;
  });

  list = [...list];
  if (state.sortBy === 'usage') {
    list.sort((a, b) => b.usagePct - a.usagePct || b.updatedMs - a.updatedMs);
  } else {
    list.sort((a, b) => b.updatedMs - a.updatedMs);
  }

  return `
    <div class="app-shell mode-global">
      <div class="topbar">
        <div class="brand">
          <span class="brand-title" style="font-size:15px;">Context Meter · 全量对话总览</span>
          <span class="brand-sub">预警 ${warnPct}% / 高危 ${critPct}% · 尾读模式</span>
        </div>
        <div class="topbar-actions">
          <button class="btn ${s.showSubagents ? 'btn-active' : ''}" id="toggleSubagentsBtn">
            子代理：${s.showSubagents ? `显示 (${data.counts.totalSubagents})` : `隐藏 (${data.counts.totalSubagents})`}
          </button>
          <button class="btn ${s.showArchived ? 'btn-active' : ''}" id="toggleArchivedBtn">
            归档：${s.showArchived ? `显示 (${data.counts.archivedMain})` : `隐藏 (${data.counts.archivedMain})`}
          </button>
          <button class="btn" id="refreshBtn">↻ 刷新</button>
          <button class="btn ${state.showSettings ? 'btn-active' : ''}" id="settingsBtn">⚙ 设置</button>
        </div>
      </div>

      ${renderSettings(s, true, data.counts)}

      <div class="kpi-strip">
        <div class="kpi-card"><div class="detail-k">主对话</div><div class="kpi-val">${data.counts.totalMain}</div></div>
        <div class="kpi-card"><div class="detail-k">预警 (≥${warnPct}%)</div><div class="kpi-val" style="color:var(--cm-warn)">${data.counts.warning}</div></div>
        <div class="kpi-card"><div class="detail-k">高危 (≥${critPct}%)</div><div class="kpi-val" style="color:var(--cm-crit)">${data.counts.critical}</div></div>
        <div class="kpi-card"><div class="detail-k">运行中</div><div class="kpi-val" style="color:var(--cm-ok)">${data.counts.running}</div></div>
      </div>

      <div class="global-toolbar">
        <input id="searchInput" class="search-input" type="text" placeholder="搜索标题、ID 或模型..." value="${esc(state.searchQuery)}" />
        <button class="btn ${state.filterMode === 'all' ? 'btn-active' : ''}" data-filter="all">全部 (${data.conversations.length})</button>
        <button class="btn ${state.filterMode === 'warning' ? 'btn-active' : ''}" data-filter="warning">≥${warnPct}% (${data.counts.warning + data.counts.critical})</button>
        <button class="btn ${state.filterMode === 'critical' ? 'btn-active' : ''}" data-filter="critical">≥${critPct}% (${data.counts.critical})</button>
        <button class="btn ${state.filterMode === 'running' ? 'btn-active' : ''}" data-filter="running">运行中 (${data.counts.running})</button>
        <select id="sortSelect" class="conv-select" style="flex:0 0 116px;">
          <option value="usage" ${state.sortBy === 'usage' ? 'selected' : ''}>按占用率 ↓</option>
          <option value="updated" ${state.sortBy === 'updated' ? 'selected' : ''}>按最近活跃</option>
        </select>
      </div>

      <div class="card">
        <div class="conv-list">
          ${
            list.length > 0
              ? list
                  .map((c) => {
                    const barW = Math.min(100, Math.max(0, c.usagePct));
                    return `
                      <div class="conv-row">
                        <div class="conv-row-top">
                          <div class="conv-row-title">
                            <span class="dot ${c.isRunning ? 'running' : ''}"></span>
                            <span class="txt" title="${esc(c.title)}">${esc(c.title)}</span>
                            ${c.isSubagent ? `<span class="pill" style="font-size:10px;">子代理</span>` : ''}
                            ${c.archived ? `<span class="pill" style="font-size:10px;">归档</span>` : ''}
                          </div>
                          <span class="conv-row-pct ${c.health}">${c.usagePct.toFixed(1)}%</span>
                        </div>
                        <div class="mini-track">
                          <div class="mini-fill ${c.health}" style="width:${barW}%"></div>
                          <div class="meter-tick warn" style="left:${warnPct}%"></div>
                          <div class="meter-tick crit" style="left:${critPct}%"></div>
                        </div>
                        <div class="conv-row-meta">
                          <span class="mono">${fmtTokens(c.latestContextTokens)} / ${fmtTokens(c.contextLimit)} · ${esc(c.modelDisplay)}</span>
                          <span>剩余 ${fmtTokens(c.remainingTokens)} · ${fmtRelTime(c.updatedMs)}</span>
                        </div>
                      </div>
                    `;
                  })
                  .join('')
              : `<div class="empty-state">没有匹配的对话。</div>`
          }
        </div>
      </div>
    </div>
  `;
}

function bindEvents() {
  const data = state.data;
  if (!data) return;
  const byId = (id) => document.getElementById(id);

  byId('refreshBtn')?.addEventListener('click', () => refreshNow());
  byId('settingsBtn')?.addEventListener('click', () => {
    state.showSettings = !state.showSettings;
    render();
  });
  byId('closeSettingsBtn')?.addEventListener('click', () => {
    state.showSettings = false;
    render();
  });

  byId('saveThresholdsBtn')?.addEventListener('click', () => {
    const warnPct = Number(byId('warnPctInput')?.value);
    const critPct = Number(byId('critPctInput')?.value);
    if (Number.isFinite(warnPct) && Number.isFinite(critPct)) {
      saveSettings({ warnPct, critPct });
    }
  });
  byId('toggleChatAlertBtn')?.addEventListener('click', () => {
    saveSettings({ chatAlertEnabled: data.settings.chatAlertEnabled === false });
  });
  byId('autoRefreshSelect')?.addEventListener('change', (e) => {
    saveSettings({ autoRefreshSec: Number(e.target.value) });
  });
  byId('toggleSubagentsBtn')?.addEventListener('click', () => {
    saveSettings({ showSubagents: !data.settings.showSubagents });
  });
  byId('toggleArchivedBtn')?.addEventListener('click', () => {
    saveSettings({ showArchived: !data.settings.showArchived });
  });

  const goBackToOwning = () => {
    if (!state.owningId) return;
    state.selectedId = state.owningId;
    refreshNow({ selectedId: state.owningId });
  };
  byId('backToOwningBtn')?.addEventListener('click', goBackToOwning);
  byId('backToOwningBtn2')?.addEventListener('click', goBackToOwning);

  byId('toggleSwitcherBtn')?.addEventListener('click', () => {
    state.showSwitcher = !state.showSwitcher;
    render();
  });
  byId('convSelect')?.addEventListener('change', (e) => {
    state.selectedId = e.target.value;
    refreshNow({ selectedId: state.selectedId });
  });

  byId('toggleDetailBtn')?.addEventListener('click', () => {
    state.showDetail = !state.showDetail;
    render();
  });

  byId('editLimitBtn')?.addEventListener('click', () => {
    if (!data.current?.model) return;
    state.editingLimitModel = data.current.model;
    render();
    byId('inlineLimitInput')?.focus();
  });
  byId('cancelInlineLimitBtn')?.addEventListener('click', () => {
    state.editingLimitModel = null;
    render();
  });
  byId('saveInlineLimitBtn')?.addEventListener('click', () => {
    const val = Number(byId('inlineLimitInput')?.value);
    if (!data.current?.model || !Number.isFinite(val) || val < 8000) return;
    const overrides = { ...(data.settings.modelLimitOverrides || {}), [data.current.model]: Math.round(val) };
    state.editingLimitModel = null;
    saveSettings({ modelLimitOverrides: overrides });
  });

  const searchEl = byId('searchInput');
  if (searchEl) {
    searchEl.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = byId('searchInput');
      if (el) {
        el.focus();
        if (typeof pos === 'number') el.setSelectionRange(pos, pos);
      }
    });
  }
  byId('sortSelect')?.addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    render();
  });
  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filterMode = btn.getAttribute('data-filter') || 'all';
      render();
    });
  });
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;
  if (!state.data) {
    root.innerHTML = `<div class="app-shell"><div class="card"><div class="empty-state">读取本对话上下文...</div></div></div>`;
    return;
  }
  root.innerHTML =
    state.viewMode === 'global'
      ? renderGlobalDashboard(state.data)
      : renderAuxPane(state.data);
  bindEvents();
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {
  if (!state.data) render();
};
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    ingestData(result.structuredContent, { isInitialToolResult: true });
  }
};
app.onhostcontextchanged = (ctx) => applyTheme(ctx);

async function boot() {
  // Instant 0ms render if server inlined exact owning-conversation data
  if (window.__CM_BOOT__) {
    ingestData(window.__CM_BOOT__, { isInitialToolResult: true });
  } else {
    render();
  }

  try {
    await app.connect();
    applyTheme(app.getHostContext());
    const caps = app.getHostCapabilities();
    if (!caps?.message && !state.data) {
      state.viewMode = 'global';
    }
    render();

    // Fast 30ms fallback (down from 250ms) if host didn't push initial tool result
    setTimeout(() => {
      if (!state.data && !state.isRefreshing) {
        refreshNow();
      }
    }, 30);
  } catch (err) {
    const root = document.getElementById('root');
    if (root && !state.data) {
      root.innerHTML = `<div class="app-shell"><div class="card"><div class="empty-state">连接失败：${esc(err?.message || err)}</div></div></div>`;
    }
  }
}

boot();
