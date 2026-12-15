import {
  KIND_LABELS,
  isAbsoluteWorkspacePathClient,
  normalizeWorkspacePathClient,
  isLegacyStopUnverifiedRun,
  getStatusMeta,
  getVerdictMeta,
  getActionMeta,
  getPatchRiskMeta,
  detectDraftReviewerMode,
  classifyReviewIssuesForFocus,
  resolveHistoryReviewFocus,
} from './ui-logic.mjs';
import {
  state,
  esc,
  fmtBytes,
  fmtTime,
  getPresets,
  buildDraftFromPreset,
} from './ui-state.mjs';
import { renderParticipantEditorForm, renderStepEditorFields } from './render-editors.mjs';

// =============================================================================
// 「⚙ 更多」Drawer/Modal View (Hidden from main screen until user clicks ⚙ 更多!)
// Contains: History Rounds (collapsed per-issue details), Threshold Settings,
// Architecture Invariants, Workspace/Docs/Coupling, Logs, and Safe Delete.
// =============================================================================
export function renderMoreModalView(run) {
  const isRunning = run.status === 'running' && !state.staleRunning;
  const history = Array.isArray(run.history) ? [...run.history].reverse() : [];
  const invs = Array.isArray(run.invariants) ? run.invariants : [];
  const docs = Array.from(new Set([...(run.extraDocPaths || []), ...(run.detectedDocs || [])]));
  const logs = Array.isArray(run.logs) ? [...run.logs].reverse().slice(0, 60) : [];
  const isLegacyUnverified = isLegacyStopUnverifiedRun(run);
  const deleteDisabled = isRunning || state.staleRunning || isLegacyUnverified || state.busy;
  const deleteTip = isRunning
    ? '运行中不可删除，请先急停'
    : state.staleRunning
      ? '后台中断待核查，请先刷新确认已停机'
      : isLegacyUnverified
        ? '升级前中断的旧单停机状态待核查，请先点右侧「✓ 确认已停机」解除保护后再删'
        : '删除本工单及其受管过程目录（不影响原对话和项目源码）';

  return `
    <div class="card stack">
      <div class="card-head" style="margin-bottom:0;">
        <strong style="font-size:14px;">⚙ 更多详情与高级设置 · ${esc(run.title)}</strong>
        <button class="btn btn-sm btn-primary" id="closeMoreModalBtn">← 返回主界面</button>
      </div>

      ${
        run.goal
          ? `<div class="card" style="background:var(--rh-bg);display:flex;flex-direction:column;gap:4px;">
               <span class="card-title">任务目标与范围说明</span>
               <div style="font-size:12px;color:var(--rh-text-2);white-space:pre-wrap;">${esc(run.goal)}</div>
             </div>`
          : ''
      }

      <!-- 1. History Rounds (1-line summary per round; detailed issues collapsed by default!) -->
      <div class="card" style="background:var(--rh-bg);display:flex;flex-direction:column;gap:8px;">
        <div class="card-head" style="margin-bottom:0;">
          <span class="card-title">📋 历史轮次记录（共 ${history.length} 轮）</span>
        </div>
        ${
          history.length === 0
            ? `<div class="brand-sub">暂无历史记录。</div>`
            : history
                .slice(0, 12)
                .map((h, idx) => {
                  const isOpen = state.expandedHistoryIdx === idx;
                  const revs = Array.isArray(h.reviewers) ? h.reviewers : [];
                  const disps = Array.isArray(h.parsed?.dispositions) ? h.parsed.dispositions : [];
                  const escItems =
                    h.kind === 'designer_escalation'
                      ? [
                          ...(Array.isArray(h.parsed?.fix_directives) ? h.parsed.fix_directives.filter(Boolean) : []),
                          ...(Array.isArray(h.parsed?.decision_questions) ? h.parsed.decision_questions.filter(Boolean) : []),
                        ]
                      : [];
                  const focusHints = Array.isArray(h.parsed?.review_focus_hints)
                    ? h.parsed.review_focus_hints.map((s) => String(s || '').trim()).filter(Boolean)
                    : [];
                  const sampleOutputs = Array.isArray(h.parsed?.sample_outputs)
                    ? h.parsed.sample_outputs.map((s) => String(s || '').trim()).filter(Boolean)
                    : [];
                  const antiPatchNotes = String(h.parsed?.anti_patch_self_check?.notes || '').trim();
                  const workExtraCount =
                    focusHints.length + sampleOutputs.length + (antiPatchNotes ? 1 : 0);
                  const revFocus = h.kind === 'parallel_review' ? resolveHistoryReviewFocus(run, h) : 'code';
                  const revIssueTotals =
                    h.kind === 'parallel_review'
                      ? revs.reduce(
                          (acc, r) => {
                            const cls = classifyReviewIssuesForFocus(r.issues || [], revFocus);
                            acc.blocking += cls.blockingCount;
                            acc.advisoryP1 += cls.advisoryP1Count;
                            acc.p2 += cls.p2Count;
                            return acc;
                          },
                          { blocking: 0, advisoryP1: 0, p2: 0 },
                        )
                      : { blocking: 0, advisoryP1: 0, p2: 0 };
                  const revBlockingCount = revIssueTotals.blocking;
                  const revAdvisoryP1Count = revIssueTotals.advisoryP1;
                  const revP2Count = revIssueTotals.p2;
                  const revDesignIdeasCount =
                    h.kind === 'parallel_review'
                      ? revs.reduce(
                          (s, r) => s + (Array.isArray(r.designIdeas) ? r.designIdeas.filter(Boolean).length : 0),
                          0,
                        )
                      : 0;
                  const detailCount =
                    h.kind === 'parallel_review'
                      ? revBlockingCount + revAdvisoryP1Count + revP2Count + revDesignIdeasCount
                      : h.kind === 'pre_review_check'
                        ? h.outputTail
                          ? 1
                          : 0
                        : h.kind === 'designer_escalation'
                          ? escItems.length
                          : h.kind === 'triage'
                            ? disps.length + focusHints.length + sampleOutputs.length
                            : h.kind === 'execute'
                              ? workExtraCount
                              : 0;
                  const expandBtnLabel =
                    h.kind === 'parallel_review'
                      ? (() => {
                          const parts = [];
                          if (revBlockingCount > 0) parts.push(`${revBlockingCount} 阻塞`);
                          if (revAdvisoryP1Count > 0) parts.push(`${revAdvisoryP1Count} 提醒`);
                          if (revP2Count > 0) parts.push(`${revP2Count} 备忘`);
                          if (revDesignIdeasCount > 0) parts.push(`${revDesignIdeasCount} 思路`);
                          return parts.length > 0 ? `展开明细 (${parts.join(' · ')})` : '展开明细 (0 问题)';
                        })()
                      : `展开明细 (${detailCount})`;
                  const roundTitle =
                    h.kind === 'pre_review_check'
                      ? `🔍 ${h.stepName || '送审前机检'} · 第 ${h.iteration || 1} 轮`
                      : h.kind === 'designer_escalation'
                        ? `${h.stepName || '执行落地'} · 设计统筹核实`
                        : `${h.stepName || KIND_LABELS[h.kind] || '阶段'} · 第 ${h.iteration || 1} 轮`;

                  return `
                    <div class="round-card" style="background:var(--rh-bg-2);">
                      <div class="card-head" style="margin-bottom:0;">
                        <div class="bar-group" style="gap:6px;">
                          <strong>${esc(roundTitle)}</strong>
                          <span class="brand-sub mono">${esc(fmtTime(h.completedAt || h.at))}</span>
                        </div>
                        ${
                          detailCount > 0 || revs.length > 0
                            ? `<button class="btn btn-sm" data-toggle-hist="${idx}">${isOpen ? '收起明细' : esc(expandBtnLabel)}</button>`
                            : ''
                        }
                      </div>
                      ${h.summary ? `<div style="font-size:12px;color:var(--rh-text-2);">${esc(h.summary)}</div>` : ''}
                      ${
                        isOpen && h.kind === 'pre_review_check'
                          ? `<div class="issue-card">
                               <div class="mono" style="font-size:11.5px;">命令：${esc(h.command || '')} · 退出码：${esc(h.exitCode ?? 1)}</div>
                               ${h.outputTail ? `<pre style="margin:6px 0 0;white-space:pre-wrap;font-size:11px;max-height:220px;overflow:auto;">${esc(h.outputTail)}</pre>` : ''}
                             </div>`
                          : ''
                      }
                      ${
                        isOpen && h.kind === 'parallel_review'
                          ? `<div class="rev-pair">
                               ${revs
                                 .map((r) => {
                                   const vm = getVerdictMeta(r.verdict);
                                   const pm = getPatchRiskMeta(r.patchRisk);
                                   const allIssues = Array.isArray(r.issues) ? r.issues : [];
                                   const cls = classifyReviewIssuesForFocus(allIssues, revFocus);
                                   const primaryIssues = [...cls.blockingIssues, ...cls.advisoryP1Issues];
                                   const p2Issues = cls.p2Issues;
                                   const designIdeas = Array.isArray(r.designIdeas)
                                     ? r.designIdeas.map((s) => String(s || '').trim()).filter(Boolean)
                                     : [];
                                   const renderIssueCard = (iss) => {
                                     const isDesignP1 =
                                       revFocus === 'design' && String(iss?.severity || '').toUpperCase() === 'P1';
                                     return `
                                     <div class="issue-card">
                                       <div class="bar-group" style="gap:5px;">
                                         <span class="pill ${iss.severity === 'P0' ? 'critical' : iss.severity === 'P1' ? 'warning' : ''}">${esc(isDesignP1 ? 'P1 · 提醒' : iss.severity)}</span>
                                         <strong>${esc(iss.id)} · ${esc(iss.title)}</strong>
                                       </div>
                                       ${iss.trigger_scenario ? `<div style="font-size:11.5px;"><strong>正常触发场景：</strong>${esc(iss.trigger_scenario)}</div>` : ''}
                                       ${iss.evidence ? `<div style="color:var(--rh-text-2);">${esc(iss.evidence)}</div>` : ''}
                                       ${iss.suggestion ? `<div><strong>建议：</strong>${esc(iss.suggestion)}</div>` : ''}
                                     </div>
                                   `;
                                   };
                                   return `
                                     <div class="slot-card">
                                       <div class="slot-head">
                                         <strong>${esc(r.label || r.participantId)}</strong>
                                         <div class="bar-group" style="gap:4px;">
                                           <span class="pill ${vm.cls}">${esc(vm.label)}</span>
                                           ${r.carriedPass ? `<span class="pill">⚡ 沿用第 ${esc(r.carriedFromIteration || 1)} 轮</span>` : ''}
                                           ${r.patchRisk && r.patchRisk !== 'none' ? `<span class="pill ${pm.cls}">${esc(pm.label)}</span>` : ''}
                                         </div>
                                       </div>
                                       ${r.summary ? `<div style="font-size:12px;">${esc(r.summary)}</div>` : ''}
                                       ${
                                         Array.isArray(r.verificationCoverage) && r.verificationCoverage.length > 0
                                           ? `<div class="issue-card" style="background:var(--rh-bg);">
                                                <div style="font-weight:600;font-size:11.5px;">✅ 核验覆盖范围</div>
                                                ${r.verificationCoverage
                                                  .map((c) => `<div style="color:var(--rh-text-2);">• ${esc(c)}</div>`)
                                                  .join('')}
                                              </div>`
                                           : ''
                                       }
                                       ${primaryIssues.map(renderIssueCard).join('')}
                                       ${
                                         p2Issues.length > 0
                                           ? `<details style="margin-top:4px;font-size:11.5px;">
                                                <summary style="cursor:pointer;color:var(--rh-text-3);">💡 非阻塞备忘（${p2Issues.length} 条 P2，不影响放行）</summary>
                                                <div class="stack" style="gap:4px;margin-top:4px;">
                                                  ${p2Issues.map(renderIssueCard).join('')}
                                                </div>
                                              </details>`
                                           : ''
                                       }
                                       ${
                                         designIdeas.length > 0
                                           ? `<div class="issue-card" style="background:var(--rh-bg);margin-top:4px;">
                                                <div style="font-weight:600;font-size:11.5px;">💡 评审补充的设计思路（非阻塞参考）</div>
                                                ${designIdeas
                                                  .map((idea) => `<div style="color:var(--rh-text-2);white-space:pre-wrap;">• ${esc(idea)}</div>`)
                                                  .join('')}
                                              </div>`
                                           : ''
                                       }
                                     </div>
                                   `;
                                 })
                                 .join('')}
                             </div>`
                          : ''
                      }
                      ${
                        isOpen && h.kind === 'triage' && (disps.length > 0 || focusHints.length > 0 || sampleOutputs.length > 0)
                          ? `<div class="stack" style="gap:5px;">
                               ${disps
                                 .map((d) => {
                                   const am = getActionMeta(d.action);
                                   return `
                                     <div class="issue-card">
                                       <div class="bar-group" style="gap:6px;">
                                         <span class="pill ${am.cls}">${esc(am.label)}</span>
                                         <strong>${esc(d.issue_id)}</strong>
                                       </div>
                                       ${(d.reason || d.rationale) ? `<div style="color:var(--rh-text-2);">${esc(d.reason || d.rationale)}</div>` : ''}
                                     </div>
                                   `;
                                 })
                                 .join('')}
                               ${
                                 focusHints.length > 0
                                   ? `<div class="issue-card">
                                        <div style="font-weight:600;">🎯 重点核查提示</div>
                                        ${focusHints.map((fh) => `<div style="color:var(--rh-text-2);">• ${esc(fh)}</div>`).join('')}
                                      </div>`
                                   : ''
                               }
                               ${
                                 sampleOutputs.length > 0
                                   ? `<div class="issue-card">
                                        <div style="font-weight:600;">🧪 代表样张（${sampleOutputs.length} 条）</div>
                                        ${sampleOutputs.map((so, i) => `<div style="color:var(--rh-text-2);white-space:pre-wrap;">${i + 1}. ${esc(so)}</div>`).join('')}
                                      </div>`
                                   : ''
                               }
                             </div>`
                          : ''
                      }
                      ${
                        isOpen && h.kind === 'execute' && workExtraCount > 0
                          ? `<div class="stack" style="gap:5px;">
                               ${
                                 antiPatchNotes
                                   ? `<div class="issue-card">
                                        <div style="font-weight:600;">🔧 技术落点与验证详情</div>
                                        <div style="color:var(--rh-text-2);">${esc(antiPatchNotes)}</div>
                                      </div>`
                                   : ''
                               }
                               ${
                                 focusHints.length > 0
                                   ? `<div class="issue-card">
                                        <div style="font-weight:600;">🎯 重点核查提示</div>
                                        ${focusHints.map((fh) => `<div style="color:var(--rh-text-2);">• ${esc(fh)}</div>`).join('')}
                                      </div>`
                                   : ''
                               }
                               ${
                                 sampleOutputs.length > 0
                                   ? `<div class="issue-card">
                                        <div style="font-weight:600;">🧪 代表样张（${sampleOutputs.length} 条）</div>
                                        ${sampleOutputs.map((so, i) => `<div style="color:var(--rh-text-2);white-space:pre-wrap;">${i + 1}. ${esc(so)}</div>`).join('')}
                                      </div>`
                                   : ''
                               }
                             </div>`
                          : ''
                      }
                      ${
                        isOpen && h.kind === 'designer_escalation' && escItems.length > 0
                          ? `<div class="stack" style="gap:5px;">
                               ${escItems
                                 .map((item, i) => {
                                   const resTag =
                                     h.parsed?.resolution === 'return_to_implementer'
                                       ? '返修指令'
                                       : h.parsed?.resolution === 'escalate_user'
                                         ? '待你拍板'
                                         : '核实备注';
                                   return `
                                     <div class="issue-card">
                                       <div class="bar-group" style="gap:6px;">
                                         <span class="pill info">${esc(resTag)} ${i + 1}</span>
                                       </div>
                                       <div style="color:var(--rh-text-2);">${esc(item)}</div>
                                     </div>
                                   `;
                                 })
                                 .join('')}
                             </div>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')
        }
      </div>

      <!-- 2. Capacity Threshold Settings -->
      <div class="card" style="background:var(--rh-bg);">
        <div class="card-head" style="margin-bottom:4px;">
          <span class="card-title">容量提醒与自动换新设置</span>
          ${!isRunning ? `<button class="btn btn-sm" id="toggleSettingsBtn">${state.editingSettings ? '收起' : '调整阈值'}</button>` : ''}
        </div>
        ${
          state.editingSettings && state.settingsDraft
            ? `<div class="form-grid-3" style="margin-top:6px;">
                 <div class="field">
                   <label title="仅作用于侧栏可见的 AgY 设计/主责 D，评审、分离实施 A 与后台 Codex 自动压缩">AgY 主责 D 提醒压缩水位（%）</label>
                   <input class="inp mono" type="number" min="40" max="95" id="setWarnPct" value="${state.settingsDraft.contextWarnPct}" />
                 </div>
                 <div class="field">
                   <label>评审自动换新水位（0=关闭）</label>
                   <input class="inp mono" type="number" min="0" max="95" id="setRevRotPct" value="${state.settingsDraft.reviewerAutoRotatePct}" />
                 </div>
                 <div class="field">
                   <label>实施自动换新水位（0=关闭）</label>
                   <input class="inp mono" type="number" min="0" max="95" id="setImpRotPct" value="${state.settingsDraft.implementerAutoRotatePct}" />
                 </div>
               </div>
               <div class="bar-group" style="justify-content:flex-end;margin-top:8px;">
                 <button class="btn btn-sm" id="cancelSettingsBtn">取消</button>
                 <button class="btn btn-sm btn-primary" id="saveSettingsBtn" ${state.busy ? 'disabled' : ''}>保存设置</button>
               </div>`
            : `<div class="brand-sub">
                 ${run.pauseOnContextHigh === false ? '可见 AgY 主责 D 超阈自动压缩' : `仅可见 AgY 主责 D ≥ ${run.contextWarnPct || 75}% 暂停提醒压缩`} · 其他槽位自动压缩 · 评审自动换新：${run.reviewerAutoRotatePct ? `${run.reviewerAutoRotatePct}%` : '关闭（推荐）'} · 分离实施自动换新：${run.implementerAutoRotatePct ? `${run.implementerAutoRotatePct}%` : '关闭'}
               </div>`
        }
      </div>

      <!-- 3. Architecture Invariants -->
      <div class="card" style="background:var(--rh-bg);">
        <div class="card-head" style="margin-bottom:6px;">
          <span class="card-title">🔒 架构不变量（${invs.length} 条 · ${run.invariantsLocked ? '已锁定' : '未锁定'}）</span>
          <div class="bar-group">
            ${!isRunning ? `<button class="btn btn-sm" id="toggleLockInvBtn">${run.invariantsLocked ? '解锁' : '锁定'}</button>` : ''}
            ${!isRunning ? `<button class="btn btn-sm" id="editInvBtn">${state.editingInvariants ? '取消' : '编辑'}</button>` : ''}
          </div>
        </div>
        ${
          state.editingInvariants
            ? `<textarea class="txt" id="invTextarea" style="min-height:80px;" placeholder="每行一条（建议 3～5 条一句话硬红线）：第 1 条写清真实运行环境与非目标边界，其余写单一入口/数据兼容红线；勿塞验收命令或零散功能清单">${esc(state.invariantsDraft)}</textarea>
               <div class="bar-group" style="justify-content:flex-end;margin-top:6px;">
                 <button class="btn btn-sm btn-primary" id="saveInvBtn" ${state.busy ? 'disabled' : ''}>保存不变量</button>
               </div>`
            : invs.length > 0
              ? `<div class="inv-list">${invs.map((x, i) => `<div class="inv-item"><span>${i + 1}. ${esc(x)}</span></div>`).join('')}</div>`
              : `<div class="brand-sub">暂无已锁定架构不变量。</div>`
        }
      </div>

      <!-- 4. Workspace, Docs & Coupling -->
      <div class="card" style="background:var(--rh-bg);">
        <div class="card-head" style="margin-bottom:6px;">
          <span class="card-title">工作区、关联文档与影响面</span>
          <button class="btn btn-sm" id="runImpactBtn" ${state.busy ? 'disabled' : ''}>↻ 扫描改动影响面</button>
        </div>
        <div class="brand-sub mono" style="margin-bottom:6px;">工作区：${esc(run.workspacePath || '未设置（可写阶段启动前须先指定）')} · 工单：${esc(run.id)} · v${run.version || 1}</div>
        ${
          !isRunning && !isAbsoluteWorkspacePathClient(run.workspacePath || '')
            ? `<div style="display:flex;gap:6px;align-items:center;margin-bottom:8px;">
                 <input class="inp mono" style="flex:1;" id="moreWorkspaceInput" value="${esc(run.workspacePath || '')}" placeholder="首次补填项目真实绝对路径（如 D:\\projects\\my-app 或 /path/to/project）" />
                 <button class="btn btn-sm btn-primary" id="saveMoreWorkspaceBtn" ${state.busy ? 'disabled' : ''}>保存目录</button>
               </div>`
            : ''
        }
        ${
          docs.length > 0
            ? `<div class="bar-group" style="gap:5px;margin-bottom:6px;">${docs.map((p) => `<span class="pill mono">${esc(p)}</span>`).join('')}</div>`
            : `<div class="brand-sub" style="margin-bottom:6px;">未手动指定关联文档（执行时会自动识别）。</div>`
        }
        ${
          run.lastImpact
            ? `<div class="issue-card">
                 <div><strong>最近扫描（${esc(fmtTime(run.lastImpact.generatedAt))}）</strong>：改动 ${run.lastImpact.changedFiles?.length || 0} 个文件${(run.lastImpact.untrackedFiles?.length || 0) > 0 ? `（含新增未跟踪 ${run.lastImpact.untrackedFiles.length} 个）` : ''} · 涉及域 ${run.lastImpact.touchedDomains?.length || 0} 个</div>
                 ${run.lastImpact.riskAssessment?.summary ? `<div style="margin-top:3px;color:var(--rh-text-2);">${esc(run.lastImpact.riskAssessment.summary)}</div>` : ''}
               </div>`
            : ''
        }
        ${(() => {
          const checkSrc = run.effectivePreReviewCheckSource || 'none';
          const effCmd = run.effectivePreReviewCheckCommand || '';
          const isDisabled = checkSrc.startsWith('disabled_');
          const isAuto = checkSrc === 'auto_detected';
          const statusLine = isAuto
            ? `🟢 默认自动开启（自动探测：${effCmd}）· 填 off 可关闭`
            : effCmd
              ? `🟢 已启用手动配置（${effCmd}）· 留空保存可恢复自动探测，填 off 关闭`
              : isDisabled
                ? '⚪ 已手动关闭（off）· 留空保存可恢复默认自动探测'
                : '⚪ 未探测到 package.json 快检脚本 · 可填如 pytest -q 后保存';
          const inputVal = isAuto ? '' : isDisabled ? 'off' : effCmd || run.preReviewCheckCommand || '';
          const placeholder = isAuto
            ? `默认自动探测：${effCmd}（填自定义命令覆盖，或填 off 关闭）`
            : '例如：npm run check 或 pytest -q（留空自动探测，填 off 关闭）';
          return `<div class="field" style="margin-top:6px;">
            <label style="font-size:11.5px;" title="每次进入代码评审前在工作区本地执行（0 评审 token），失败直接拦截并退回修复；默认自动探测 package.json 的 check / typecheck / lint，填 off 可关闭">送审前本地机检命令（默认自动探测 · 按项目记住）</label>
            <div class="brand-sub" style="margin-bottom:4px;">${esc(statusLine)}</div>
            <div style="display:flex;gap:6px;align-items:center;">
              <input class="inp mono" style="flex:1;" id="morePreCheckCmdInput" value="${esc(inputVal)}" placeholder="${esc(placeholder)}" ${isRunning ? 'disabled' : ''} />
              <button class="btn btn-sm btn-primary" id="savePreCheckCmdBtn" ${state.busy || isRunning ? 'disabled' : ''}>保存机检</button>
            </div>
          </div>`;
        })()}
        ${
          run.status === 'completed'
            ? `<div class="issue-card" style="margin-top:6px;">
                 <div class="mono" style="font-size:11.5px;">📄 结案审计摘要：${esc(run.workspacePath ? `_local/review-hub/${run.id}/closing-audit-summary.md` : '受管产物目录/closing-audit-summary.md')}</div>
               </div>`
            : ''
        }
      </div>

      <!-- 5. Execution Logs -->
      <div class="card" style="background:var(--rh-bg);">
        <div class="card-head" style="margin-bottom:6px;">
          <span class="card-title">运行日志（最近 ${logs.length} 条）</span>
        </div>
        <div class="log-box" id="runLogsBox">
          ${
            logs.length > 0
              ? logs.map((l) => `<div>[${esc(fmtTime(l.at))}] ${esc(l.text)}</div>`).join('')
              : `<div class="brand-sub">暂无日志。</div>`
          }
        </div>
      </div>

      <!-- 6. Safe Delete -->
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:6px;border-top:1px dashed var(--rh-border);">
        <span class="brand-sub" style="flex:1 1 200px;min-width:0;">${esc(deleteTip)}</span>
        <div class="bar-group">
          ${
            run.status === 'completed' && !isRunning
              ? `<button class="btn btn-sm" type="button" id="restartFromBeginningBtn" ${state.busy ? 'disabled' : ''}>↻ 从第 1 步重跑</button>`
              : ''
          }
          ${
            isLegacyUnverified && !isRunning
              ? `<button class="btn btn-sm btn-warn" type="button" id="confirmLegacyStopMoreBtn" ${state.busy ? 'disabled' : ''}>✓ 确认已停机（解除保护）</button>`
              : ''
          }
          <button class="btn btn-sm" id="deleteRunBtn" style="color:var(--rh-crit);" title="${esc(deleteTip)}" ${deleteDisabled ? 'disabled' : ''}>
            🗑️ 删除此工单
          </button>
        </div>
      </div>
    </div>
  `;
}


export function renderCleanupView() {
  const prev = state.cleanupPreview;
  const f = state.cleanupForm;
  if (!prev || !f) {
    return `<div class="card"><div class="empty">正在扫描可清理的工单、过程目录与测试缓存...</div></div>`;
  }

  const runs = prev.runs || [];
  const orphans = prev.orphanArtifacts || [];
  const caches = prev.testCaches || [];
  const pendingTasks = prev.pendingCleanupTasks || [];
  const warnings = prev.warnings || [];
  const totalSelected =
    (f.selectedRunIds?.length || 0) +
    (f.selectedOrphanPaths?.length || 0) +
    (f.cleanTestCaches ? f.selectedCachePaths?.length || 0 : 0);

  return `
    <div class="card stack">
      <div class="card-head" style="margin-bottom:0;">
        <strong style="font-size:14px;">🧹 清理历史工单与临时文件</strong>
        <div class="bar-group">
          <button class="btn btn-sm" id="rescanCleanupBtn">↻ 重新扫描</button>
          <button class="btn btn-sm" id="closeCleanupBtn">返回</button>
        </div>
      </div>

      ${warnings.length > 0 ? `<div class="banner warning">${warnings.map((w) => `<div style="font-size:12px;">⚠️ ${esc(w)}</div>`).join('')}</div>` : ''}

      ${
        pendingTasks.length > 0
          ? `<div class="banner critical">
               <strong>有 ${pendingTasks.length} 项未完成的后台清理任务</strong>
               ${pendingTasks
                 .map((t) => {
                   const agyCnt =
                     typeof t.agyCount === 'number'
                       ? t.agyCount
                       : Array.isArray(t.items)
                         ? t.items.filter((i) => i?.provider === 'agy').length
                         : t.remainingAgyIds?.length || 0;
                   const codexCnt =
                     typeof t.codexCount === 'number'
                       ? t.codexCount
                       : Array.isArray(t.items)
                         ? t.items.filter((i) => i?.provider === 'codex').length
                         : t.remainingCodexIds?.length || 0;
                   return `
                 <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;">
                   <span>任务 ${esc(t.taskId)} · ${t.readError ? '任务文件读取异常（待核查）' : `剩余 ${agyCnt} 个 AgY 对话 / ${codexCnt} 个 Codex 对话`}</span>
                   <div class="bar-group">
                     <button class="btn btn-sm btn-primary" data-retry-cleanup-task="${esc(t.taskId)}" ${state.busy ? 'disabled' : ''}>↻ 重试清理</button>
                     <button class="btn btn-sm" data-dismiss-cleanup-task="${esc(t.taskId)}" title="仅清除这条挂起的清理记录，保留尚未清理的对话" ${state.busy ? 'disabled' : ''}>放弃（保留对话）</button>
                   </div>
                 </div>
               `;
                 })
                 .join('')}
             </div>`
          : ''
      }

      <div class="field">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <label>1. 选择要清理的工单（共 ${runs.length} 个，默认只选已结束/报错）</label>
          <div class="bar-group">
            <button class="btn btn-sm" type="button" id="cleanupSelectDefaultBtn">默认勾选</button>
            <button class="btn btn-sm" type="button" id="cleanupSelectCompletedBtn">仅已完成</button>
            <button class="btn btn-sm" type="button" id="cleanupSelectNoneBtn">全不选</button>
          </div>
        </div>
        ${
          runs.length > 0
            ? `<div class="stack" style="gap:5px;max-height:220px;overflow-y:auto;">
                 ${runs
                   .map((r) => {
                     const checked = (f.selectedRunIds || []).includes(r.id);
                     const sm = getStatusMeta(r.status);
                     return `
                       <div class="inv-item" style="opacity:${r.blocked ? 0.55 : 1};">
                         <label style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;flex:1 1 180px;cursor:${r.blocked ? 'default' : 'pointer'};">
                           <input type="checkbox" data-cleanup-run="${esc(r.id)}" ${checked ? 'checked' : ''} ${r.blocked ? 'disabled' : ''} />
                           <strong style="word-break:break-word;">${esc(r.title)}</strong>
                           <span class="pill ${sm.cls}">${esc(sm.label)}</span>
                           ${r.blocked ? `<span class="pill critical">${esc(r.blockedReason || '运行中')}</span>` : ''}
                         </label>
                         <span class="bar-group" style="gap:6px;flex-shrink:0;">
                           <span class="brand-sub mono">${fmtBytes(r.artifactBytes)}</span>
                         </span>
                       </div>
                     `;
                   })
                   .join('')}
               </div>`
            : `<div class="brand-sub">当前没有历史工单。</div>`
        }
      </div>

      <div class="field">
        <label title="仅处理总控台新建的隐藏评审/实施对话，自动保留您的可见主责对话与日常对话">2. 隐藏的评审/实施对话</label>
        <div class="bar-group">
          <label class="doc-chip ${f.conversationAction === 'delete' ? 'checked' : ''}">
            <input type="radio" name="cleanupConvAction" value="delete" ${f.conversationAction === 'delete' ? 'checked' : ''} />
            彻底删除（推荐）
          </label>
          <label class="doc-chip ${f.conversationAction === 'archive' ? 'checked' : ''}">
            <input type="radio" name="cleanupConvAction" value="archive" ${f.conversationAction === 'archive' ? 'checked' : ''} />
            仅归档
          </label>
          <label class="doc-chip ${f.conversationAction === 'none' ? 'checked' : ''}">
            <input type="radio" name="cleanupConvAction" value="none" ${f.conversationAction === 'none' ? 'checked' : ''} />
            保留不动
          </label>
        </div>
      </div>

      ${
        orphans.length > 0
          ? `<div class="field">
               <label>3. 残留的受管过程目录（${orphans.length} 个 · 不含设计稿与源码）</label>
               <div class="stack" style="gap:4px;max-height:130px;overflow-y:auto;">
                 ${orphans
                   .map((o) => {
                     const checked = (f.selectedOrphanPaths || []).includes(o.path);
                     return `
                       <label class="inv-item" style="cursor:pointer;">
                         <span style="display:flex;align-items:center;gap:7px;">
                           <input type="checkbox" data-cleanup-orphan="${esc(o.path)}" ${checked ? 'checked' : ''} />
                           <span class="mono">${esc(o.runId)}</span>
                         </span>
                         <span class="brand-sub mono">${fmtBytes(o.bytes)}</span>
                       </label>
                     `;
                   })
                   .join('')}
               </div>
             </div>`
          : ''
      }

      ${
        caches.length > 0
          ? `<div class="field">
               <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
                 <input type="checkbox" id="cleanupCachesChk" ${f.cleanTestCaches ? 'checked' : ''} />
                 同时清理以下安全测试缓存（${caches.length} 项）
               </label>
               ${
                 f.cleanTestCaches
                   ? `<div class="stack" style="gap:4px;max-height:120px;overflow-y:auto;">
                        ${caches
                          .map((c) => {
                            const checked = (f.selectedCachePaths || []).includes(c.path);
                            return `
                              <label class="inv-item" style="cursor:pointer;">
                                <span style="display:flex;align-items:center;gap:7px;">
                                  <input type="checkbox" data-cleanup-cache="${esc(c.path)}" ${checked ? 'checked' : ''} />
                                  <span>${esc(c.label)}</span>
                                </span>
                                <span class="brand-sub mono">${fmtBytes(c.bytes)}</span>
                              </label>
                            `;
                          })
                          .join('')}
                      </div>`
                   : ''
               }
             </div>`
          : ''
      }

      <div class="bar-group" style="justify-content:flex-end;">
        <button class="btn" id="closeCleanupBtn2">取消</button>
        <button class="btn btn-warn" id="executeCleanupBtn" ${state.busy || totalSelected === 0 ? 'disabled' : ''}>
          🧹 执行清理（已选 ${totalSelected} 项）
        </button>
      </div>
    </div>
  `;
}

export function renderCreateView() {
  const d = state.draft || (state.draft = buildDraftFromPreset('design_led_full'));
  const presets = getPresets();
  const partEntries = Object.values(d.participants || {});
  const checkedDocs = d.attachments?.checked || [];

  return `
    <div class="card stack">
      <div class="card-head" style="margin-bottom:0;">
        <strong style="font-size:14px;">新建评审工作流</strong>
        <button class="btn btn-sm" id="cancelCreateBtn">返回</button>
      </div>

      <div class="field">
        <label>1. 选择模板（所有内置模板仅评审只读，设计/实施均可写）</label>
        <div class="preset-grid">
          ${presets
            .map(
              (p) => `
            <button type="button" class="preset-card ${d.presetId === p.id ? 'active' : ''}" data-pick-preset="${esc(p.id)}">
              <div class="preset-card-title">${esc(p.name)}</div>
              <div class="preset-card-desc">${esc(p.description)}</div>
            </button>
          `,
            )
            .join('')}
        </div>
      </div>

      <div class="form-grid-2">
        <div class="field">
          <label>任务标题 *</label>
          <input class="inp" id="draftTitle" placeholder="例如：新功能全流程设计及代码双审" value="${esc(d.title)}" />
        </div>
        <div class="field">
          <label>工作区目录</label>
          <div class="bar-group" style="gap:5px;">
            <input class="inp mono" style="flex:1;" id="draftWorkspace" value="${esc(d.workspacePath)}" />
            <button class="btn btn-sm" id="applyWsChangeBtn" type="button">切换</button>
          </div>
        </div>
      </div>

      <div class="field">
        <label>任务目标与范围说明（可选）</label>
        <textarea class="txt" style="min-height:48px;" id="draftGoal" placeholder="用大白话简述本次要完成或审查的重点...">${esc(d.goal)}</textarea>
      </div>

      <div class="field">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <label>关联设计 / 规格文档（点击勾选，切换工作区时会自动清空重写）</label>
          <button class="btn btn-sm" id="rescanDocsBtn" type="button">↻ 重新扫描近期文档</button>
        </div>
        ${(() => {
          const activeDraftWs = normalizeWorkspacePathClient(d.confirmedWorkspacePath || d.workspacePath || '');
          const pickerWs = normalizeWorkspacePathClient(state.pickers?.pickersWorkspacePath || '');
          const docsMatchWs = !activeDraftWs || !pickerWs || pickerWs.toLowerCase() === activeDraftWs.toLowerCase();
          const docs = docsMatchWs ? state.pickers?.recentDocs || [] : [];
          if (!docsMatchWs) {
            return `<div class="brand-sub">当前候选文档不属于本工作区，请点击右上角「重新扫描近期文档」。</div>`;
          }
          if (docs.length === 0) {
            return `<div class="brand-sub">未扫描到近期变更文档（留空会在执行时自动从对话回复识别）。</div>`;
          }
          return `<div class="doc-picker-grid">
                 ${docs
                   .map((doc) => {
                     const checked = checkedDocs.includes(doc.path);
                     return `<label class="doc-chip ${checked ? 'checked' : ''}" title="${esc(doc.path)}">
                       <input type="checkbox" data-doc-pick="${esc(doc.path)}" ${checked ? 'checked' : ''} />
                       <span class="doc-tag ${doc.source === 'dirty' ? '' : 'recent'}">${doc.source === 'dirty' ? '未提交' : '近期'}</span>
                       <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(doc.path)}</span>
                     </label>`;
                   })
                   .join('')}
               </div>`;
        })()}
        <input class="inp mono" id="draftExtraDocs" placeholder="可选：手动补充其他文档路径（逗号分隔）" value="${esc(d.attachments?.manualText || '')}" />
      </div>

      <div class="field">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <label>🔒 架构不变量（可选，每行一条）</label>
          <label style="display:flex;align-items:center;gap:5px;font-weight:500;cursor:pointer;">
            <input type="checkbox" id="draftAutoFlow" ${d.autoFlow ? 'checked' : ''} />
            开启智能流转（遇分歧、闸门或需拍板时自动停下等你）
          </label>
        </div>
        <textarea class="txt" style="min-height:48px;" id="draftInvariants" placeholder="可选，每行一条（建议 3～5 条一句话硬红线）：第 1 条写清真实运行环境与非目标边界，其余写单一入口/数据兼容红线；勿塞验收命令或零散功能清单">${esc(d.invariantsText)}</textarea>
      </div>

      <div class="card" style="background:var(--rh-bg);display:flex;flex-direction:column;gap:8px;">
        <div class="card-head" style="margin-bottom:0;flex-wrap:wrap;gap:6px;">
          <span class="card-title">2. 参与对话角色（${partEntries.length} 个）</span>
          <div class="bar-group" style="gap:6px;flex-wrap:wrap;">
            ${
              (d.steps || []).some((s) => s?.kind === 'parallel_review')
                ? (() => {
                    const revMode = detectDraftReviewerMode(d);
                    return `
                      <button class="btn btn-sm ${revMode === 'cross_dual' ? 'btn-active' : ''}" type="button" data-reviewer-mode="cross_dual" title="默认跨端双审：1 个 AgY + 1 个 Codex">跨端双审 (AgY+Codex)</button>
                      <button class="btn btn-sm ${revMode === 'agy_dual' ? 'btn-active' : ''}" type="button" data-reviewer-mode="agy_dual" title="全用 AgY 开两个独立评审对话，不消耗 GPT 额度">全 AgY 双审</button>
                      <button class="btn btn-sm ${revMode === 'single_agy' ? 'btn-active' : ''}" type="button" data-reviewer-mode="single_agy" title="小功能精简模式：只保留 1 个 AgY 评审">单评审 (1 AgY)</button>
                      <button class="btn btn-sm" type="button" id="draftAddReviewerBtn" title="自由增加更多评审角色并自动加入评审阶段">+ 添加评审</button>
                    `;
                  })()
                : ''
            }
            <button class="btn btn-sm" type="button" id="draftAddParticipantBtn">+ 添加角色</button>
          </div>
        </div>
        <div class="slots-grid">
          ${partEntries
            .map((p) =>
              renderParticipantEditorForm(`dp.${p.id}`, p, {
                isNew: false,
                showDelete: partEntries.length > 1,
              }),
            )
            .join('')}
        </div>
      </div>

      <div class="card" style="background:var(--rh-bg);display:flex;flex-direction:column;gap:8px;">
        <div class="card-head" style="margin-bottom:0;">
          <span class="card-title">3. 阶段顺序（${d.steps.length} 步）</span>
          <div class="bar-group">
            <button class="btn btn-sm" type="button" data-ds-add="parallel_review">+ 评审</button>
            <button class="btn btn-sm" type="button" data-ds-add="triage">+ 裁决</button>
            <button class="btn btn-sm" type="button" data-ds-add="execute">+ 执行</button>
            <button class="btn btn-sm" type="button" data-ds-add="gate">+ 闸门</button>
          </div>
        </div>
        <div class="pipeline-list">
          ${d.steps
            .map((s, idx) => {
              const open = state.draftExpandedStepIdx === idx;
              return `
                <div class="step-card">
                  <div class="step-head">
                    <div class="bar-group" style="gap:6px;">
                      <span class="step-idx">${idx + 1}</span>
                      <strong>${esc(s.name)}</strong>
                      <span class="pill">${esc(KIND_LABELS[s.kind] || s.kind)}</span>
                      <span class="pill ${s.writePolicy === 'read-only' ? '' : 'info'}">${s.writePolicy === 'read-only' ? '🔒 只读' : '✍️ 可写'}</span>
                    </div>
                    <div class="bar-group">
                      <button class="btn btn-sm" type="button" data-ds-toggle="${idx}">${open ? '收起' : '编辑'}</button>
                      <button class="btn btn-sm" type="button" data-ds-up="${idx}" ${idx === 0 ? 'disabled' : ''}>↑</button>
                      <button class="btn btn-sm" type="button" data-ds-down="${idx}" ${idx === d.steps.length - 1 ? 'disabled' : ''}>↓</button>
                      <button class="btn btn-sm" type="button" data-ds-del="${idx}" style="color:var(--rh-crit);" ${d.steps.length <= 1 ? 'disabled' : ''}>删除</button>
                    </div>
                  </div>
                  ${open ? renderStepEditorFields(`ds.${idx}`, s, d.participants, d.steps) : ''}
                </div>
              `;
            })
            .join('')}
        </div>
      </div>

      <div class="bar-group" style="justify-content:flex-end;">
        <button class="btn" id="cancelCreateBtn2">取消</button>
        <button class="btn btn-primary btn-lg" id="submitCreateBtn" ${state.busy ? 'disabled' : ''}>创建任务草案</button>
      </div>
    </div>
  `;
}

