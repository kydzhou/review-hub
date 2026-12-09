import {
  KIND_LABELS,
  FOCUS_LABELS,
  TRIAGE_MODE_LABELS,
  normalizeCodexServiceTierClient,
  formatCodexServiceTierLabelClient,
} from './ui-logic.mjs';
import { state, esc } from './ui-state.mjs';

export function renderParticipantEditorForm(prefix, ep, { isNew = false, showDelete = false } = {}) {
  const agyList = state.pickers?.agyConversations || [];
  const codexList = state.pickers?.codexSessions || [];
  const agyModels = state.pickers?.agyModels || [];
  const codexModels = state.pickers?.codexModels || [];

  const isCodex = ep.provider === 'codex';
  const sessions = isCodex ? codexList : agyList;
  const knownModels = isCodex ? codexModels.map((m) => m.slug) : agyModels.map((m) => m.id);
  const isCustomModel = Boolean(ep._customModelMode) || (Boolean(ep.model) && !knownModels.includes(ep.model));

  const curCodexModel = codexModels.find((m) => m.slug === ep.model) || codexModels[0];
  const baseEfforts = curCodexModel?.efforts || ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const isCustomEffort =
    isCodex && (Boolean(ep._customEffortMode) || (Boolean(ep.effort) && !baseEfforts.includes(ep.effort)));
  const modelTiers = Array.isArray(curCodexModel?.serviceTiers)
    ? curCodexModel.serviceTiers
    : [
        { id: 'priority', name: 'Fast' },
        { id: 'ultrafast', name: 'Ultrafast' },
      ];
  const normTier = isCodex ? normalizeCodexServiceTierClient(ep.serviceTier) : '';
  const tierKnown = !normTier || modelTiers.some((t) => normalizeCodexServiceTierClient(t?.id) === normTier);

  return `
    <div class="slot-card">
      <div class="slot-head">
        <div class="bar-group" style="gap:6px;flex:1;">
          ${
            isNew
              ? `<input class="inp mono" style="width:110px;height:26px;" placeholder="槽位ID如 r3" data-p-field="${esc(prefix)}.id" value="${esc(ep.id || '')}" />`
              : `<span class="pill mono">${esc(ep.id)}</span>`
          }
          <input class="inp" style="flex:1;min-width:110px;height:26px;" placeholder="角色名称" data-p-field="${esc(prefix)}.label" value="${esc(ep.label || '')}" />
        </div>
        ${showDelete ? `<button class="btn btn-sm" type="button" data-p-del="${esc(ep.id)}" style="color:var(--rh-crit);">✕</button>` : ''}
      </div>

      <div class="form-grid-3">
        <div class="field">
          <label>平台</label>
          <select class="sel" data-p-field="${esc(prefix)}.provider">
            <option value="agy" ${!isCodex ? 'selected' : ''}>Antigravity (AgY)</option>
            <option value="codex" ${isCodex ? 'selected' : ''}>Codex (OpenAI)</option>
          </select>
        </div>
        <div class="field">
          <label>会话方式</label>
          <select class="sel" data-p-field="${esc(prefix)}.mode">
            <option value="existing" ${ep.mode === 'existing' ? 'selected' : ''}>复用已有对话</option>
            <option value="new" ${ep.mode === 'new' ? 'selected' : ''}>新建干净对话</option>
          </select>
        </div>
        <div class="field">
          <label>默认角色权限</label>
          <select class="sel" data-p-field="${esc(prefix)}.defaultWritePolicy">
            <option value="workspace-write" ${ep.defaultWritePolicy !== 'read-only' ? 'selected' : ''}>✍️ 可写（设计/实施/修改）</option>
            <option value="read-only" ${ep.defaultWritePolicy === 'read-only' ? 'selected' : ''}>🔒 只读（独立评审）</option>
          </select>
        </div>
      </div>

      ${isCodex ? '<div class="brand-sub">后台静默运行（不占 Codex 侧栏，自动压缩无需手动 /compact）</div>' : ''}

      ${
        ep.mode === 'existing'
          ? `<div class="field">
               <label>选择已有对话（含实时上下文占比）</label>
               <select class="sel" data-p-field="${esc(prefix)}.sessionId">
                 <option value="">-- 请选择对话 --</option>
                 ${
                   ep.sessionId && !sessions.some((s) => s.id === ep.sessionId)
                     ? `<option value="${esc(ep.sessionId)}" selected>当前已绑定对话 (${esc(String(ep.sessionId).slice(0, 8))})</option>`
                     : ''
                 }
                 ${sessions
                   .map((s) => {
                     const pctTag = s.context?.available ? ` [${s.context.pct.toFixed(0)}%]` : '';
                     return `<option value="${esc(s.id)}" ${ep.sessionId === s.id ? 'selected' : ''}>
                       ${esc((s.title || s.shortId).slice(0, 38))}${pctTag} (${esc(s.shortId)})
                     </option>`;
                   })
                   .join('')}
               </select>
             </div>`
          : ''
      }

      <div class="${isCodex ? 'form-grid-3' : 'form-grid-2'}">
        <div class="field">
          <label>模型（支持新模型自动发现或手动输入）</label>
          <select class="sel" data-p-model-sel="${esc(prefix)}">
            ${
              isCodex
                ? codexModels
                    .map((m) => `<option value="${esc(m.slug)}" ${!isCustomModel && ep.model === m.slug ? 'selected' : ''}>${esc(m.display)}</option>`)
                    .join('')
                : agyModels
                    .map((m) => `<option value="${esc(m.id)}" ${!isCustomModel && ep.model === m.id ? 'selected' : ''}>${esc(m.display)}</option>`)
                    .join('')
            }
            <option value="__custom__" ${isCustomModel ? 'selected' : ''}>✎ 手动输入新模型名称...</option>
          </select>
          ${
            isCustomModel
              ? `<input class="inp mono" style="margin-top:4px;" placeholder="输入完整模型 ID（保存后自动记住）" data-p-field="${esc(prefix)}.model" value="${esc(ep.model || '')}" />`
              : ''
          }
        </div>

        ${
          isCodex
            ? `<div class="field">
                 <label>Codex 推理强度</label>
                 <select class="sel" data-p-effort-sel="${esc(prefix)}">
                   ${baseEfforts
                     .map((ef) => `<option value="${esc(ef)}" ${!isCustomEffort && (ep.effort || 'ultra') === ef ? 'selected' : ''}>${esc(ef)}</option>`)
                     .join('')}
                   <option value="__custom__" ${isCustomEffort ? 'selected' : ''}>✎ 手动输入档位...</option>
                 </select>
                 ${
                   isCustomEffort
                     ? `<input class="inp mono" style="margin-top:4px;" placeholder="输入推理档位名称" data-p-field="${esc(prefix)}.effort" value="${esc(ep.effort || '')}" />`
                     : ''
                 }
               </div>
               <div class="field">
                 <label>速度模式（仅本对话生效）</label>
                 <select class="sel" data-p-tier-sel="${esc(prefix)}">
                   <option value="" ${!normTier ? 'selected' : ''}>默认（标准速度）</option>
                   ${modelTiers
                     .map((t) => {
                       const tid = normalizeCodexServiceTierClient(t?.id);
                       if (!tid) return '';
                       const lbl = t?.name || formatCodexServiceTierLabelClient(tid);
                       const suffix = tid === 'priority' ? '（2x 快速）' : tid === 'ultrafast' ? '（极速）' : '';
                       return `<option value="${esc(tid)}" ${normTier === tid ? 'selected' : ''}>${esc(lbl)}${suffix}</option>`;
                     })
                     .join('')}
                   ${
                     !tierKnown
                       ? `<option value="${esc(normTier)}" selected>${esc(formatCodexServiceTierLabelClient(normTier))}（当前模型可能不支持）</option>`
                       : ''
                   }
                 </select>
               </div>`
            : `<div class="field">
                 <label>提示</label>
                 <div class="brand-sub" style="padding-top:6px;">新模型上线后可直接选「手动输入新模型名称」，保存后下次会自动出现在下拉列表中。</div>
               </div>`
        }
      </div>
    </div>
  `;
}

export function renderStepEditorFields(prefix, step, participantsMap, allSteps) {
  const partList = Object.values(participantsMap || {});
  const isParallel = step.kind === 'parallel_review';
  const isTriage = step.kind === 'triage';
  const isGate = step.kind === 'gate';
  const lockedReadOnly = isParallel || isGate;
  const execSteps = (allSteps || []).filter((s) => s.kind === 'execute' && s.id !== step.id);

  return `
    <div class="step-editor-box">
      <div class="form-grid-3">
        <div class="field">
          <label>阶段名称</label>
          <input class="inp" data-s-field="${esc(prefix)}.name" value="${esc(step.name)}" />
        </div>
        <div class="field">
          <label>阶段类型</label>
          <select class="sel" data-s-field="${esc(prefix)}.kind">
            ${Object.entries(KIND_LABELS)
              .map(([k, lbl]) => `<option value="${k}" ${step.kind === k ? 'selected' : ''}>${lbl}</option>`)
              .join('')}
          </select>
        </div>
        <div class="field">
          <label>审校 / 执行焦点</label>
          <select class="sel" data-s-field="${esc(prefix)}.focus">
            ${Object.entries(FOCUS_LABELS)
              .map(([k, lbl]) => `<option value="${k}" ${step.focus === k ? 'selected' : ''}>${lbl}</option>`)
              .join('')}
          </select>
        </div>
      </div>

      ${
        !isGate
          ? `<div class="form-grid-2">
               <div class="field">
                 <label>${isParallel ? '交给哪些对话并行评审（可多选）' : '交给哪个对话负责'}</label>
                 ${
                   isParallel
                     ? `<div class="bar-group" style="padding:4px 0;">
                          ${partList
                            .map((p) => {
                              const checked = (step.participants || []).includes(p.id);
                              return `<label class="doc-chip ${checked ? 'checked' : ''}">
                                <input type="checkbox" data-s-part-chk="${esc(prefix)}:${esc(p.id)}" ${checked ? 'checked' : ''} />
                                <span>${esc(p.label)}</span>
                              </label>`;
                            })
                            .join('')}
                        </div>`
                     : `<select class="sel" data-s-field="${esc(prefix)}.singleParticipant">
                          <option value="">-- 选择对话 --</option>
                          ${partList
                            .map(
                              (p) => `<option value="${esc(p.id)}" ${step.participants?.[0] === p.id ? 'selected' : ''}>
                                ${esc(p.label)}
                              </option>`,
                            )
                            .join('')}
                        </select>`
                 }
               </div>

               <div class="field">
                 <label>本阶段权限</label>
                 ${
                   lockedReadOnly
                     ? `<div class="brand-sub" style="padding-top:6px;">🔒 强制只读（评审与闸门不可改文件）</div>`
                     : `<select class="sel" data-s-field="${esc(prefix)}.writePolicy">
                          <option value="workspace-write" ${step.writePolicy !== 'read-only' ? 'selected' : ''}>✍️ 可写工作区（改设计/改代码/跑验证）</option>
                          <option value="read-only" ${step.writePolicy === 'read-only' ? 'selected' : ''}>🔒 仅只读评估（不改文件）</option>
                        </select>`
                 }
               </div>
             </div>`
          : ''
      }

      ${
        isTriage
          ? `<div class="form-grid-2">
               <div class="field">
                 <label>裁决后的工作方式</label>
                 <select class="sel" data-s-field="${esc(prefix)}.triageMode">
                   <option value="direct_fix" ${step.triageMode !== 'delegate_to_execute' ? 'selected' : ''}>${esc(TRIAGE_MODE_LABELS.direct_fix)}</option>
                   <option value="delegate_to_execute" ${step.triageMode === 'delegate_to_execute' ? 'selected' : ''}>${esc(TRIAGE_MODE_LABELS.delegate_to_execute)}</option>
                 </select>
               </div>
               ${
                 step.triageMode === 'delegate_to_execute'
                   ? `<div class="field">
                        <label>委托给哪个落地阶段</label>
                        <select class="sel" data-s-field="${esc(prefix)}.delegateTargetStepId">
                          <option value="">自动匹配下一个执行阶段</option>
                          ${execSteps
                            .map(
                              (x) => `<option value="${esc(x.id)}" ${step.delegateTargetStepId === x.id ? 'selected' : ''}>
                                ${esc(x.name)}
                              </option>`,
                            )
                            .join('')}
                        </select>
                      </div>`
                   : `<div class="field"><label>说明</label><div class="brand-sub" style="padding-top:6px;">本角色核实问题后直接修稿或改码，无需转交下一步执行。</div></div>`
               }
             </div>`
          : ''
      }

      <div class="form-grid-3">
        ${
          isParallel
            ? `<div class="field">
                 <label>评审全通过后流转</label>
                 <select class="sel" data-s-field="${esc(prefix)}.onPass">
                   <option value="next" ${step.onPass === 'next' ? 'selected' : ''}>进入下一阶段</option>
                   <option value="complete" ${step.onPass === 'complete' ? 'selected' : ''}>直接结束工作流</option>
                   ${allSteps
                     .filter((x) => x.id !== step.id)
                     .map(
                       (x) => `<option value="goto:${esc(x.id)}" ${step.onPass === `goto:${x.id}` ? 'selected' : ''}>
                         跳至：${esc(x.name)}
                       </option>`,
                     )
                     .join('')}
                 </select>
               </div>`
            : !isGate && step.kind !== 'handoff'
              ? `<div class="field">
                   <label>完成后回环跳回</label>
                   <select class="sel" data-s-field="${esc(prefix)}.loopTargetStepId">
                     <option value="">不回环（继续下一阶段）</option>
                     ${allSteps
                       .filter((x) => x.id !== step.id)
                       .map(
                         (x) => `<option value="${esc(x.id)}" ${step.loopTargetStepId === x.id ? 'selected' : ''}>
                           ↺ 回到：${esc(x.name)}
                         </option>`,
                       )
                       .join('')}
                   </select>
                 </div>`
              : `<div class="field"><label>流转</label><div class="brand-sub" style="padding-top:6px;">${step.kind === 'handoff' ? '完成后收口或继续' : '人工放行后进入下一步'}</div></div>`
        }

        <div class="field">
          <label>${step.kind === 'parallel_review' ? '最大连续打回次数（1~10）' : '最大自动循环轮次（1~10）'}</label>
          <input class="inp mono" type="number" min="1" max="10" data-s-field="${esc(prefix)}.maxLoops" value="${step.maxLoops || 5}" />
        </div>

        <div class="field">
          <label>耦合影响面自动扫描</label>
          <label style="display:flex;align-items:center;gap:6px;padding-top:6px;cursor:pointer;font-weight:400;">
            <input type="checkbox" data-s-chk="${esc(prefix)}.attachCoupling" ${step.attachCoupling ? 'checked' : ''} />
            自动附带改动影响面清单
          </label>
        </div>
      </div>

      <div class="field">
        <label>本阶段补充说明（可选）</label>
        <input class="inp" data-s-field="${esc(prefix)}.instructions" placeholder="例：重点关注边界与恢复流程..." value="${esc(step.instructions || '')}" />
      </div>
    </div>
  `;
}

