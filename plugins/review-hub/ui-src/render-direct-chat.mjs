import { state, esc, fmtTime } from './ui-state.mjs';

function formatProviderShort(provider) {
  return provider === 'codex' ? 'Codex' : 'AgY';
}

function renderMessageItem(msg, assistantLabel) {
  const role = msg?.role || 'assistant';
  const atText = msg?.at ? fmtTime(msg.at) : '';

  if (role === 'hub') {
    const lines = String(msg.text || '').split('\n');
    const title = lines[0] || '总控台任务派发';
    const body = lines.slice(1).join('\n').trim();
    return `
      <details class="chat-hub-summary">
        <summary>
          <span>📋 ${esc(msg.tag || '总控台派发')} · ${esc(title)}</span>
          ${atText ? `<span class="brand-sub mono" style="margin-left:auto;">${esc(atText)}</span>` : ''}
        </summary>
        ${body ? `<div class="chat-hub-body">${esc(body)}</div>` : ''}
      </details>
    `;
  }

  if (role === 'user') {
    return `
      <div class="chat-row user">
        <div class="chat-bubble user">
          <div class="chat-meta">
            <span>${esc(msg.tag || '你')}</span>
            ${atText ? `<span class="mono">${esc(atText)}</span>` : ''}
          </div>
          <div class="chat-text">${esc(msg.text || '')}</div>
        </div>
      </div>
    `;
  }

  return `
    <div class="chat-row assistant">
      <div class="chat-bubble assistant">
        <div class="chat-meta">
          <strong>${esc(assistantLabel)}</strong>
          ${atText ? `<span class="mono">${esc(atText)}</span>` : ''}
        </div>
        <div class="chat-text">${esc(msg.text || '')}</div>
      </div>
    </div>
  `;
}

export function renderDirectChatView(run) {
  const dc = state.directChat;
  if (!dc || dc.runId !== run.id) return '';
  const ep = run.participants?.[dc.pid] || null;
  const elig = dc.eligibility || null;
  const label = ep?.label || elig?.label || dc.pid;
  const provider = ep?.provider || elig?.provider || 'agy';
  const sid = ep?.sessionId || elig?.sessionId || '';
  const modelLine = [formatProviderShort(provider), ep?.model || elig?.model || '', ep?.effort ? `(${ep.effort})` : '']
    .filter(Boolean)
    .join(' · ');
  const messages = Array.isArray(dc.messages) ? dc.messages : [];
  const canSend = Boolean(elig?.canSend);
  const canToggleWrite = Boolean(elig?.canToggleWrite);
  const liveNudgeMode = Boolean(elig?.liveNudgeMode);
  const canBlindSafeWake = Boolean(elig?.canBlindSafeWake);

  return `
    <div class="card stack direct-chat-shell">
      <div class="card-head" style="margin-bottom:0;flex-wrap:wrap;gap:8px;">
        <div style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;">
          <strong style="font-size:14px;">💬 直接对话 · ${esc(label)}</strong>
          <div class="brand-sub mono" style="font-size:11px;">
            ${esc(modelLine)}${sid ? ` · 会话 ${esc(sid.slice(0, 8))}` : ''}
          </div>
        </div>
        <div class="bar-group" style="gap:6px;">
          <button class="btn btn-sm" id="refreshDirectChatBtn" ${dc.loading ? 'disabled' : ''}>↻ 刷新记录</button>
          <button class="btn btn-sm btn-primary" id="closeDirectChatBtn">← 返回主界面</button>
        </div>
      </div>

      ${
        dc.error
          ? `<div class="banner critical" style="padding:8px 10px;font-size:12px;">${esc(dc.error)}</div>`
          : ''
      }

      <div class="chat-feed" id="directChatFeed">
        ${
          dc.loading && messages.length === 0
            ? `<div class="empty" style="padding:24px 12px;">正在读取该对话的最近记录...</div>`
            : messages.length === 0 && !dc.optimisticUserMsg
              ? `<div class="empty" style="padding:24px 12px;">暂无可显示的聊天记录。你可以直接在下方发消息和他交流。</div>`
              : messages.map((m) => renderMessageItem(m, label)).join('')
        }
        ${
          dc.optimisticUserMsg
            ? renderMessageItem(
                { role: 'user', tag: '刚刚发送', text: dc.optimisticUserMsg, at: dc.sentAtIso || '' },
                label,
              )
            : ''
        }
        ${
          dc.sending
            ? `<div class="chat-row assistant">
                 <div class="chat-bubble assistant pending">
                   <div class="chat-meta">
                     <span class="dot pulse"></span>
                     <strong>${esc(label)}</strong>
                   </div>
                   <div class="chat-text">正在思考并回复你的消息，请稍候...</div>
                 </div>
               </div>`
            : ''
        }
      </div>

      ${
        elig && !canSend
          ? `<div class="banner warning" style="padding:8px 10px;font-size:12px;display:flex;flex-direction:column;gap:8px;align-items:flex-start;">
               <span>${esc(elig.sendReason || '当前暂不可向该对话发送消息')}</span>
               ${
                 canBlindSafeWake
                   ? `<button class="btn btn-sm btn-primary" id="blindSafeWakeBtn" ${dc.sending ? 'disabled' : ''}>
                        ${dc.sending ? '⏳ 发送安全唤醒中...' : '🔔 盲审安全催醒（不看正文，仅提醒检查卡住的后台任务）'}
                      </button>`
                   : ''
               }
             </div>`
          : `<div class="chat-composer">
               ${
                 liveNudgeMode
                   ? `<div class="banner info" style="padding:6px 10px;font-size:12px;margin-bottom:6px;">
                        ⚡ 当前回合运行中 · 发消息会直接唤醒/纠偏「${esc(label)}」，原流水线不中断并继续自动接回执（后台任务静默超 10 分钟也会自动提醒）
                      </div>`
                   : ''
               }
               <textarea
                 class="txt"
                 id="directChatInput"
                 style="min-height:66px;"
                 placeholder="${
                   liveNudgeMode
                     ? `直接向运行中的「${esc(label)}」发送唤醒或纠偏指令（例如：检查卡住的后台任务，清理后继续完成并交回执）... Ctrl+Enter 发送`
                     : `直接向「${esc(label)}」发消息（例如纠正角色定位、追问原因、指出遗漏）... Ctrl+Enter 发送`
                 }"
                 ${dc.sending ? 'disabled' : ''}
               >${esc(dc.inputDraft || '')}</textarea>
               <div class="chat-composer-bar">
                 ${
                   liveNudgeMode
                     ? `<button class="btn btn-sm" id="quickWakeDirectChatBtn" ${dc.sending ? 'disabled' : ''}>🔔 一键催醒（后台任务卡住）</button>`
                     : canToggleWrite
                       ? `<label class="chk-line" style="font-size:12px;color:var(--rh-text-2);cursor:pointer;">
                            <input type="checkbox" id="directChatAllowWriteChk" ${dc.allowWrite ? 'checked' : ''} ${dc.sending ? 'disabled' : ''} />
                            <span>允许顺手操作工作区（默认仅聊天纠偏，不动文件）</span>
                          </label>`
                       : `<span class="pill" style="font-size:11px;">🔒 只读模式（仅对话交流，不动文件）</span>`
                 }
                 <button class="btn btn-primary" id="sendDirectChatBtn" ${dc.sending || !canSend ? 'disabled' : ''}>
                   ${dc.sending ? (liveNudgeMode ? '⏳ 发送唤醒中...' : '⏳ 等待回复中...') : liveNudgeMode ? '发送唤醒消息' : '发送消息'}
                 </button>
               </div>
             </div>`
      }
    </div>
  `;
}
