import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readJsonSafe } from './paths.mjs';

const execFileAsync = promisify(execFile);

function normRel(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim();
}

async function runGit(workspace, args) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: workspace,
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout || '';
  } catch {
    return '';
  }
}

function parseCouplingCliOutput(text) {
  const incoming = [];
  const outgoing = [];
  let section = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('## Incoming Callers')) {
      section = 'in';
      continue;
    }
    if (line.startsWith('## Outgoing Calls')) {
      section = 'out';
      continue;
    }
    if (section === 'in') {
      const m = line.match(/^-\s+(server\/[^\s:]+\.py):\s*(.+)$/);
      if (m) {
        incoming.push({ file: normRel(m[1]), symbols: m[2].slice(0, 140) });
      }
    } else if (section === 'out' && line.startsWith('- ')) {
      outgoing.push(line.slice(2, 160));
    }
  }
  return { incoming, outgoing };
}

function detectMaintenanceTriggers(changedFiles) {
  const hits = [];
  const has = (re) => changedFiles.some((f) => re.test(f));

  if (has(/^AGENTS(\.zh-CN)?\.md$/)) {
    const both = changedFiles.includes('AGENTS.md') && changedFiles.includes('AGENTS.zh-CN.md');
    if (changedFiles.includes('AGENTS.zh-CN.md') && !both) {
      hits.push({
        id: 'AGENTS-SYNC',
        label: '检测到修改了 AGENTS.zh-CN.md，请确认是否需同步 AGENTS.md',
      });
    }
  }
  return hits;
}

const BOILERPLATE_META_DOCS_LOWER = new Set([
  'agents.md',
  'agents.zh-cn.md',
  'readme.md',
  'project.md',
  'status.md',
  'docs/system-map.md',
  'docs/todo.md',
  'docs/generated/module-coupling.md',
]);

function isBoilerplateDoc(relPath) {
  return BOILERPLATE_META_DOCS_LOWER.has(normRel(relPath).toLowerCase());
}

const IGNORED_DOC_SCAN_DIRS = new Set([
  'archive',
  'generated',
  'ai-audit',
  'node_modules',
  '_local',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'vendor',
  '__pycache__',
  'venv',
]);

async function collectMarkdownFiles(baseDir, relPrefix, maxDepth, out, depth = 0) {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    const full = path.join(baseDir, e.name);
    if (e.isDirectory()) {
      if (IGNORED_DOC_SCAN_DIRS.has(e.name.toLowerCase())) continue;
      await collectMarkdownFiles(full, rel, maxDepth, out, depth + 1);
    } else if (e.isFile() && /\.md$/i.test(e.name)) {
      try {
        const st = await fs.stat(full);
        out.push({ path: normRel(rel), mtimeMs: st.mtimeMs });
      } catch {
        // skip unreadable file
      }
    }
  }
}

/**
 * Lists uncommitted modified/new `.md` files first, followed by recently modified
 * docs across the workspace (depth <= 2, skipping build/vendor/archive/hidden dirs)
 * so the user can check them with 1 click in any project layout (`docs/`, `research/`, `outputs/`, root, etc.).
 */
export async function listRecentWorkspaceDocs(workspacePath, limit = 16) {
  if (!workspacePath) return [];
  const docMap = new Map();

  // 1. Uncommitted .md files from git status
  const statusOut = await runGit(workspacePath, ['status', '--porcelain']);
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let p = line.slice(3).trim();
    if (p.includes(' -> ')) p = p.split(' -> ').pop().trim();
    p = p.replace(/^"(.*)"$/, '$1');
    const rel = normRel(p);
    if (!rel || !/\.md$/i.test(rel)) continue;
    if (
      rel.startsWith('_local/') ||
      rel.startsWith('node_modules/') ||
      rel.startsWith('dist/') ||
      rel.startsWith('build/') ||
      rel.startsWith('.') ||
      rel.startsWith('docs/generated/') ||
      rel.startsWith('docs/archive/') ||
      isBoilerplateDoc(rel)
    ) {
      continue;
    }
    try {
      const st = await fs.stat(path.join(workspacePath, rel));
      if (!st.isFile()) continue;
      docMap.set(rel, {
        path: rel,
        source: 'dirty',
        mtimeMs: st.mtimeMs,
        isProposal: /^(?:docs\/proposals|proposals|specs|plans)\//i.test(rel),
      });
    } catch {
      // deleted or unreadable
    }
  }

  // 2. Recently modified .md docs across workspace (depth <= 2; skips hidden/build/vendor/archive dirs)
  const walked = [];
  await collectMarkdownFiles(workspacePath, '', 2, walked, 0);
  walked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of walked) {
    if (docMap.has(item.path)) continue;
    if (isBoilerplateDoc(item.path)) continue;
    docMap.set(item.path, {
      path: item.path,
      source: 'recent',
      mtimeMs: item.mtimeMs,
      isProposal: /^(?:docs\/proposals|proposals|specs|plans)\//i.test(item.path),
    });
  }

  const all = Array.from(docMap.values());
  all.sort((a, b) => {
    if (a.source !== b.source) return a.source === 'dirty' ? -1 : 1;
    return (b.mtimeMs || 0) - (a.mtimeMs || 0);
  });
  return all.slice(0, limit);
}

/**
 * Extracts real workspace `.md` document paths mentioned in an agent's reply text
 * (supporting relative paths, Windows absolute paths, and file:/// markdown links).
 * Filters out global boilerplate docs (AGENTS.md, SYSTEM-MAP.md, etc.) that every reply cites.
 */
export async function extractExistingDocPathsFromText(text, workspacePath, maxDocs = 10) {
  if (!text || !workspacePath) return [];
  const wsResolved = path.resolve(workspacePath);
  const wsNormLower = normRel(wsResolved).toLowerCase();

  const rawCandidates = new Set();
  const str = String(text);

  // Match file:/// links first
  const fileUrlRe = /file:\/\/\/([^\s)"'<>#]+\.md)(?:#[^\s)"'<>]*)?/gi;
  let m;
  while ((m = fileUrlRe.exec(str)) !== null) {
    try {
      rawCandidates.add(decodeURIComponent(m[1]));
    } catch {
      rawCandidates.add(m[1]);
    }
  }

  // Match workspace-relative or absolute .md paths (supports ASCII + Unicode filenames)
  const pathRe = /(?:[A-Za-z]:[\\/])?[^\s`"'()\[\]<>|*?#,;:。，、；：（）「」【】《》]+\.md/gi;
  while ((m = pathRe.exec(str)) !== null) {
    rawCandidates.add(m[0]);
  }

  const verified = [];
  const seen = new Set();

  for (const raw of rawCandidates) {
    let cleaned = String(raw || '')
      .replace(/^["'`(<[]+/, '')
      .replace(/["'`>)\],.;:]+$/, '')
      .trim();
    if (!cleaned) continue;

    let rel = normRel(cleaned);
    if (rel.toLowerCase().startsWith(wsNormLower + '/')) {
      rel = rel.slice(wsNormLower.length + 1);
    } else if (/^[A-Za-z]:\//.test(rel) || rel.startsWith('/')) {
      // Absolute path outside workspace -> skip
      continue;
    }

    rel = normRel(rel);
    if (!rel || rel.startsWith('..') || rel.startsWith('_local/') || rel.startsWith('node_modules/')) {
      continue;
    }
    const relLower = rel.toLowerCase();
    if (isBoilerplateDoc(rel) || seen.has(relLower)) continue;

    const abs = path.resolve(wsResolved, rel);
    const absNormLower = normRel(abs).toLowerCase();
    if (!absNormLower.startsWith(wsNormLower + '/')) continue;

    try {
      const st = await fs.stat(abs);
      if (st.isFile()) {
        seen.add(relLower);
        verified.push(rel);
        if (verified.length >= maxDocs) break;
      }
    } catch {
      // Does not exist on disk
    }
  }

  return verified;
}

/**
 * Computes a 0-token static change & AST coupling impact report for the workspace.
 * Automatically leverages optional `docs/system-registry.json` & `docs/generated/module-coupling.md`
 * when present in the target workspace, and gracefully falls back to plain git diff summary on any repository.
 */
async function collectUntrackedDirFiles(workspacePath, relDir, outSet, maxCount = 60) {
  const cleanDir = normRel(relDir).replace(/\/+$/, '');
  if (!cleanDir) return;
  const skipNames = new Set(['.git', '_local', 'node_modules', '.venv', 'venv', '__pycache__']);
  const queue = [cleanDir];
  while (queue.length > 0 && outSet.size < maxCount) {
    const curRel = queue.shift();
    let entries;
    try {
      entries = await fs.readdir(path.join(workspacePath, curRel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (outSet.size >= maxCount) break;
      if (skipNames.has(ent.name)) continue;
      const childRel = normRel(`${curRel}/${ent.name}`);
      if (ent.isDirectory()) {
        queue.push(childRel);
      } else if (ent.isFile()) {
        outSet.add(childRel);
      }
    }
  }
}

async function inspectUntrackedFileMeta(workspacePath, rel) {
  try {
    const abs = path.join(workspacePath, rel);
    const st = await fs.stat(abs);
    if (!st.isFile()) return null;
    const bytes = Number(st.size) || 0;
    let lines = null;
    if (bytes === 0) {
      lines = 0;
    } else if (bytes <= 512 * 1024) {
      const buf = await fs.readFile(abs);
      const sampleLen = Math.min(buf.length, 4096);
      let isBinary = false;
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          isBinary = true;
          break;
        }
      }
      if (!isBinary) {
        const text = buf.toString('utf8').replace(/\r\n/g, '\n');
        const trimmedTrailing = text.endsWith('\n') ? text.slice(0, -1) : text;
        lines = trimmedTrailing.length === 0 ? 0 : trimmedTrailing.split('\n').length;
      }
    }
    return { path: rel, bytes, lines };
  } catch {
    return null;
  }
}

const HIGH_RISK_PATH_RE =
  /(?:^|\/)(?:[^/]*(?:save|load|migrat|schema|store|lock|state|engine|runner|auth|perm|security|transaction|rollback|sync|sqlite|preflight|settlement)[^/]*)$/i;
const DOC_OR_TEST_PATH_RE =
  /(?:^|\/)(?:docs?|tests?|__tests__|spec|fixtures?)\/|\.md$|\.test\.[a-z]+$|\.spec\.[a-z]+$/i;

/**
 * Single authoritative deterministic risk-tier evaluator based strictly on objective
 * workspace impact signals (zero AI guesswork, fail-safe toward high risk):
 *  - `high`: hit cross-cutting hub, >=2 domains, high untouched incoming callers,
 *    high-risk core path (save/migration/lock/store/state/engine/schema/security),
 *    wide non-doc/test file footprint, or maintenance gate hit -> recommend dual-blind review
 *  - `low`: small local non-hub change -> recommend `quick_single_review` (1 AgY reviewer, no Codex)
 *  - `unknown`: no uncommitted changes yet (design-only or already committed)
 */
export function assessReviewRiskTier(impact = null) {
  const changedFiles = Array.isArray(impact?.changedFiles) ? impact.changedFiles : [];
  const touchedDomains = Array.isArray(impact?.touchedDomains) ? impact.touchedDomains : [];
  const touchedHubs = Array.isArray(impact?.touchedHubs) ? impact.touchedHubs : [];
  const moduleCoupling = Array.isArray(impact?.moduleCoupling) ? impact.moduleCoupling : [];
  const maintenanceTriggers = Array.isArray(impact?.maintenanceTriggers) ? impact.maintenanceTriggers : [];

  if (changedFiles.length === 0) {
    return {
      tier: 'unknown',
      allowSingleReviewer: true,
      recommendedPresetId: null,
      reasons: [],
      summary: '当前工作区无未提交文件变更（纯设计或已提交阶段，请结合是否涉及核心状态选择双审或单审）',
      stats: { changedFileCount: 0, codeFileCount: 0, domainCount: 0, hubCount: 0, maxUntouchedCallers: 0 },
    };
  }

  const codeFiles = changedFiles.filter((f) => !DOC_OR_TEST_PATH_RE.test(f));
  const highRiskFiles = codeFiles.filter((f) => HIGH_RISK_PATH_RE.test(f));
  const maxUntouchedCallers = moduleCoupling.reduce(
    (mx, mc) => Math.max(mx, Number(mc?.untouchedIncomingCount) || 0),
    0,
  );

  const reasons = [];
  if (touchedHubs.length > 0) {
    reasons.push(`命中横切枢纽（${touchedHubs.map((h) => h.title || h.id).slice(0, 3).join('、')}）`);
  }
  if (touchedDomains.length >= 2) {
    reasons.push(`跨 ${touchedDomains.length} 个系统域（${touchedDomains.map((d) => d.id).slice(0, 4).join('、')}）`);
  }
  if (maxUntouchedCallers >= 3) {
    reasons.push(`改动模块存在 ${maxUntouchedCallers} 个未同步上游调用方`);
  }
  if (highRiskFiles.length > 0) {
    reasons.push(`涉及核心状态/持久化路径（${highRiskFiles.slice(0, 3).join('、')}）`);
  }
  if (codeFiles.length >= 4 || changedFiles.length >= 6) {
    reasons.push(`改动范围较广（共 ${changedFiles.length} 个文件，其中源码 ${codeFiles.length} 个）`);
  }
  if (maintenanceTriggers.length > 0) {
    reasons.push('命中项目维护门禁提醒');
  }

  const stats = {
    changedFileCount: changedFiles.length,
    codeFileCount: codeFiles.length,
    domainCount: touchedDomains.length,
    hubCount: touchedHubs.length,
    maxUntouchedCallers,
  };

  if (reasons.length > 0) {
    return {
      tier: 'high',
      allowSingleReviewer: false,
      recommendedPresetId: 'd_triage_code_review',
      reasons,
      summary: `高危改动（${reasons.slice(0, 2).join('；')}），建议跨端双盲重审（AgY + Codex）`,
      stats,
    };
  }

  const scopeDesc =
    codeFiles.length === 0
      ? `仅改动 ${changedFiles.length} 个文档/测试文件`
      : `仅改动 ${codeFiles.length} 个局部源码文件（共 ${changedFiles.length} 个文件）`;
  return {
    tier: 'low',
    allowSingleReviewer: true,
    recommendedPresetId: 'quick_single_review',
    reasons: [`${scopeDesc}，未命中核心枢纽与跨多域`],
    summary: `常规局部改动（${scopeDesc}，未命中核心枢纽），建议单 AgY 快审省额度`,
    stats,
  };
}

export async function analyzeWorkspaceImpact(workspacePath) {
  const result = {
    generatedAt: new Date().toISOString(),
    workspacePath,
    branch: '',
    changedFiles: [],
    untrackedFiles: [], // [{ path, bytes, lines }]
    diffStat: '',
    touchedDomains: [],
    touchedHubs: [],
    moduleCoupling: [], // [{ file, domainId, incoming: [{file, symbols, touched}], untouchedIncomingCount }]
    maintenanceTriggers: [],
    recommendedTests: [],
    markdown: '',
  };

  if (!workspacePath) return result;

  const [branchOut, statusOut, diffStatOut] = await Promise.all([
    runGit(workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(workspacePath, ['-c', 'core.quotepath=false', 'status', '--porcelain']),
    runGit(workspacePath, ['diff', '--stat', 'HEAD']),
  ]);

  result.branch = branchOut.trim();
  result.diffStat = diffStatOut.trim().slice(0, 4000);

  const isIgnoredStatusPath = (rel) =>
    !rel ||
    rel === '_local' ||
    rel.startsWith('_local/') ||
    rel === 'node_modules' ||
    rel.startsWith('node_modules/') ||
    rel === '.venv' ||
    rel.startsWith('.venv/');

  const fileSet = new Set();
  const untrackedSet = new Set();
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const statusCode = line.slice(0, 2);
    let p = line.slice(3).trim();
    if (p.includes(' -> ')) p = p.split(' -> ').pop().trim();
    p = p.replace(/^"(.*)"$/, '$1');
    const rel = normRel(p);
    // Skip local ephemeral staging/review-hub dirs & heavy dependency dirs
    if (isIgnoredStatusPath(rel)) continue;
    if (statusCode === '??') {
      if (rel.endsWith('/')) {
        const expanded = new Set();
        await collectUntrackedDirFiles(workspacePath, rel, expanded, 60);
        for (const ef of expanded) {
          if (isIgnoredStatusPath(ef)) continue;
          fileSet.add(ef);
          untrackedSet.add(ef);
        }
      } else {
        fileSet.add(rel);
        untrackedSet.add(rel);
      }
    } else {
      fileSet.add(rel);
    }
  }
  result.changedFiles = Array.from(fileSet).sort();
  if (untrackedSet.size > 0) {
    const sortedUntracked = Array.from(untrackedSet).sort().slice(0, 50);
    const metas = await Promise.all(sortedUntracked.map((rel) => inspectUntrackedFileMeta(workspacePath, rel)));
    result.untrackedFiles = metas.filter(Boolean);
  }
  result.maintenanceTriggers = detectMaintenanceTriggers(result.changedFiles);

  // Load docs/system-registry.json if present
  const regPath = path.join(workspacePath, 'docs', 'system-registry.json');
  const registry = await readJsonSafe(regPath, null);

  if (registry && Array.isArray(registry.domains)) {
    const fileToDomain = new Map();
    const prefixRules = [];
    for (const d of registry.domains) {
      for (const m of d.server_modules || []) fileToDomain.set(normRel(m), d);
      for (const w of d.web_entries || []) fileToDomain.set(normRel(w), d);
      for (const c of d.content_files || []) fileToDomain.set(normRel(c), d);
      for (const pref of [...(d.path_prefixes || []), ...(d.dir_prefixes || [])]) {
        const cleanPref = normRel(pref).replace(/\/+$/, '');
        if (cleanPref) prefixRules.push({ prefix: `${cleanPref}/`, domain: d });
      }
    }

    const touchedDomainMap = new Map();
    const testSet = new Set();

    for (const f of result.changedFiles) {
      let dom = fileToDomain.get(f);
      if (!dom && prefixRules.length > 0) {
        dom = prefixRules.find((r) => f.startsWith(r.prefix))?.domain || null;
      }
      if (dom) {
        if (!touchedDomainMap.has(dom.id)) {
          touchedDomainMap.set(dom.id, {
            id: dom.id,
            title: dom.title,
            targetDoc: dom.target_doc || '',
            adjacentDomains: dom.adjacent_domains || [],
            files: [],
          });
        }
        touchedDomainMap.get(dom.id).files.push(f);
        for (const t of dom.key_tests || []) testSet.add(normRel(t));
      }
    }
    result.touchedDomains = Array.from(touchedDomainMap.values()).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    result.recommendedTests = Array.from(testSet).slice(0, 12);

    // Check cross-cutting hubs
    for (const hub of registry.cross_cutting_hubs || []) {
      const hubMods = (hub.modules || []).map(normRel);
      const hitMods = hubMods.filter((m) => fileSet.has(m));
      if (hitMods.length > 0) {
        result.touchedHubs.push({
          id: hub.id,
          title: hub.title,
          ownerDomain: hub.owner_domain,
          hitModules: hitMods,
        });
      }
    }

    // Run build_system_coupling.py --module for up to 8 modified server/*.py files.
    // Invoke the project's venv python directly with `windowsHide: true` (bypassing `scripts/python.mjs`,
    // whose grandchild `spawn` lacks `windowsHide` and popped up 8 black Windows Terminal windows on Win11).
    const couplingScript = path.join(workspacePath, 'scripts', 'build_system_coupling.py');
    const pythonCandidates =
      process.platform === 'win32'
        ? [
            path.join(workspacePath, '_local', 'venv', 'Scripts', 'python.exe'),
            path.join(workspacePath, '.venv', 'Scripts', 'python.exe'),
          ]
        : [
            path.join(workspacePath, '_local', 'venv', 'bin', 'python'),
            path.join(workspacePath, '.venv', 'bin', 'python'),
          ];
    let projectPython = null;
    for (const cand of pythonCandidates) {
      try {
        await fs.access(cand);
        projectPython = cand;
        break;
      } catch {
        // try next
      }
    }
    let hasCouplingTool = false;
    if (projectPython) {
      try {
        await fs.access(couplingScript);
        hasCouplingTool = true;
      } catch {
        hasCouplingTool = false;
      }
    }

    if (hasCouplingTool) {
      const changedServerPy = result.changedFiles
        .filter((f) => f.startsWith('server/') && f.endsWith('.py'))
        .slice(0, 8);

      // Run with bounded concurrency (2 at a time) so we never spike 8 Python processes simultaneously
      for (let i = 0; i < changedServerPy.length; i += 2) {
        const batch = changedServerPy.slice(i, i + 2);
        await Promise.all(
          batch.map(async (modPath) => {
            try {
              const { stdout } = await execFileAsync(
                projectPython,
                ['-B', '-X', 'utf8', couplingScript, '--module', modPath],
                { cwd: workspacePath, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
              );
              const parsed = parseCouplingCliOutput(stdout);
              const incoming = parsed.incoming.map((ic) => ({
                ...ic,
                touched: fileSet.has(ic.file),
              }));
              const dom = fileToDomain.get(modPath);
              result.moduleCoupling.push({
                file: modPath,
                domainId: dom?.id || '?',
                incoming,
                touchedIncomingCount: incoming.filter((x) => x.touched).length,
                untouchedIncomingCount: incoming.filter((x) => !x.touched).length,
                outgoingCount: parsed.outgoing.length,
              });
            } catch {
              // Skip module if CLI fails
            }
          }),
        );
      }
      result.moduleCoupling.sort((a, b) => a.file.localeCompare(b.file));
    }
  }

  result.riskAssessment = assessReviewRiskTier(result);
  result.markdown = formatImpactMarkdown(result);
  return result;
}

/**
 * Single authoritative compact impact projection stored on `run.lastImpact`
 * (shared by `runner.mjs`, `orchestrator.mjs`, and `mcp/app-tools.mjs`).
 */
export function summarizeImpactForRun(impact) {
  if (!impact || typeof impact !== 'object') return null;
  return {
    generatedAt: impact.generatedAt || new Date().toISOString(),
    branch: impact.branch || '',
    changedFiles: Array.isArray(impact.changedFiles) ? impact.changedFiles : [],
    untrackedFiles: Array.isArray(impact.untrackedFiles) ? impact.untrackedFiles.slice(0, 40) : [],
    touchedDomains: Array.isArray(impact.touchedDomains) ? impact.touchedDomains : [],
    touchedHubs: Array.isArray(impact.touchedHubs) ? impact.touchedHubs : [],
    maintenanceTriggers: Array.isArray(impact.maintenanceTriggers) ? impact.maintenanceTriggers : [],
    moduleCoupling: Array.isArray(impact.moduleCoupling) ? impact.moduleCoupling : [],
    riskAssessment: impact.riskAssessment || assessReviewRiskTier(impact),
  };
}

export function formatImpactMarkdown(impact) {
  const lines = [];
  const untrackedFiles = Array.isArray(impact.untrackedFiles) ? impact.untrackedFiles : [];
  lines.push('## 静态变更与 AST 耦合影响表（0-token 自动计算）');
  lines.push('');
  lines.push(
    `- **分支**：\`${impact.branch || 'unknown'}\` · **变更文件数**：${impact.changedFiles.length}${untrackedFiles.length > 0 ? `（其中新增未跟踪文件：${untrackedFiles.length} 个）` : ''}`,
  );

  if (impact.changedFiles.length === 0) {
    lines.push('- 当前工作区无未提交文件变更（纯设计讨论或已提交）。');
    return lines.join('\n');
  }

  if (impact.touchedDomains.length > 0) {
    lines.push('- **波及系统域**：');
    for (const d of impact.touchedDomains) {
      const adj = d.adjacentDomains.length ? `（相邻域：${d.adjacentDomains.join(', ')}）` : '';
      lines.push(`  - 域 \`${d.id}\` ${d.title}${adj}：${d.files.map((f) => `\`${f}\``).join('、')}`);
    }
  }

  if (impact.touchedHubs.length > 0) {
    lines.push('- **命中横切枢纽（高度警惕补丁扩散）**：');
    for (const h of impact.touchedHubs) {
      lines.push(`  - **${h.title}** (\`${h.id}\`, 主责域 \`${h.ownerDomain}\`)：改动了 ${h.hitModules.map((f) => `\`${f}\``).join('、')}`);
    }
  }

  if (impact.maintenanceTriggers.length > 0) {
    lines.push('- **命中项目维护门禁提醒**：');
    for (const t of impact.maintenanceTriggers) {
      lines.push(`  - \`${t.id}\`：${t.label}`);
    }
  }

  if (impact.moduleCoupling.length > 0) {
    lines.push('');
    lines.push('### 改动模块的 AST 上游调用方对照（检查是否漏改入口/打补丁）');
    for (const mc of impact.moduleCoupling) {
      const touched = mc.incoming.filter((x) => x.touched).map((x) => `\`${x.file}\``);
      const untouched = mc.incoming.filter((x) => !x.touched).map((x) => `\`${x.file}\``);
      lines.push(`- **\`${mc.file}\`**（域 \`${mc.domainId}\`，上游共 ${mc.incoming.length} 个文件）：`);
      if (touched.length) lines.push(`  - 本次已同步修改的上游（${touched.length}）：${touched.join('、')}`);
      if (untouched.length) {
        const preview = untouched.slice(0, 10).join('、');
        const extra = untouched.length > 10 ? ` 等共 ${untouched.length} 个` : '';
        lines.push(`  - 本次未改动的上游（${untouched.length}，请核对是否受语义变更波及）：${preview}${extra}`);
      }
    }
  }

  if (impact.recommendedTests.length > 0) {
    lines.push('');
    lines.push(`- **相关核心回归测试参考**：${impact.recommendedTests.map((t) => `\`${t}\``).join('、')}`);
  }

  if (impact.diffStat) {
    lines.push('');
    lines.push('### `git diff --stat HEAD`');
    lines.push('```text');
    lines.push(impact.diffStat);
    lines.push('```');
  }

  if (untrackedFiles.length > 0) {
    lines.push('');
    lines.push(
      `### 新增未跟踪文件（Untracked · 共 ${untrackedFiles.length} 个，未包含在 \`git diff --stat HEAD\` 中）`,
    );
    for (const uf of untrackedFiles.slice(0, 40)) {
      const kb = (Math.max(0, Number(uf.bytes) || 0) / 1024).toFixed(1);
      const lineStr = typeof uf.lines === 'number' ? `${uf.lines} 行 · ` : '';
      lines.push(`- \`${uf.path}\`（${lineStr}${kb} KB）`);
    }
    if (untrackedFiles.length > 40) {
      lines.push(`- …… 等共 ${untrackedFiles.length} 个新增未跟踪文件`);
    }
  }

  return lines.join('\n');
}

/**
 * Context-budget-aware impact formatter for prompts:
 *  - Small diffs (<= maxInlineFiles files & <= maxInlineChars chars): inline full markdown directly.
 *  - Large diffs: emit a concise core summary (domains, hubs, gates, top untouched-caller counts)
 *    plus the on-disk path to `coupling-impact.md` so reviewers read details on demand via `read_file`.
 */
export function formatImpactForPrompt(
  impact,
  impactFilePath = '',
  { maxInlineChars = 2400, maxInlineFiles = 15 } = {},
) {
  if (!impact) return '';
  const fullMd = impact.markdown || formatImpactMarkdown(impact);
  const fileCount = Array.isArray(impact.changedFiles) ? impact.changedFiles.length : 0;

  if (fullMd.length <= maxInlineChars && fileCount <= maxInlineFiles) {
    return fullMd;
  }

  const lines = [];
  const untrackedFiles = Array.isArray(impact.untrackedFiles) ? impact.untrackedFiles : [];
  lines.push('## 静态变更与 AST 耦合影响摘要（大批量变更 · 完整表已落盘按需查阅）');
  lines.push('');
  lines.push(
    `- **分支**：\`${impact.branch || 'unknown'}\` · **变更文件总数**：${fileCount}${untrackedFiles.length > 0 ? ` · **新增未跟踪文件**：${untrackedFiles.length} 个` : ''}`,
  );
  if (untrackedFiles.length > 0) {
    const preview = untrackedFiles
      .slice(0, 8)
      .map((uf) => `\`${uf.path}\`${typeof uf.lines === 'number' ? `(${uf.lines}行)` : ''}`)
      .join('、');
    const extra = untrackedFiles.length > 8 ? ` 等共 ${untrackedFiles.length} 个` : '';
    lines.push(`- **新增未跟踪文件（未包含在 \`git diff --stat HEAD\` 中）**：${preview}${extra}`);
  }

  if (impact.touchedDomains?.length > 0) {
    lines.push('- **核心波及系统域**：');
    for (const d of impact.touchedDomains) {
      const adj = d.adjacentDomains?.length ? `（相邻域：${d.adjacentDomains.slice(0, 6).join(', ')}${d.adjacentDomains.length > 6 ? ' 等' : ''}）` : '';
      lines.push(`  - 域 \`${d.id}\` ${d.title}（${d.files?.length || 0} 文件）${adj}`);
    }
  }

  if (impact.touchedHubs?.length > 0) {
    lines.push('- **命中横切枢纽（高度警惕补丁扩散）**：');
    for (const h of impact.touchedHubs) {
      lines.push(`  - **${h.title}** (\`${h.id}\`, 主责域 \`${h.ownerDomain}\`)：${(h.hitModules || []).map((f) => `\`${f}\``).join('、')}`);
    }
  }

  if (impact.maintenanceTriggers?.length > 0) {
    lines.push('- **命中长期维护门禁**：');
    for (const t of impact.maintenanceTriggers) {
      lines.push(`  - \`${t.id}\`：${t.label}`);
    }
  }

  if (impact.moduleCoupling?.length > 0) {
    const ranked = [...impact.moduleCoupling]
      .sort((a, b) => (b.untouchedIncomingCount || 0) - (a.untouchedIncomingCount || 0))
      .slice(0, 8);
    lines.push('- **改动模块上游耦合概览（按未改动上游数排序，最多列 8 项）**：');
    for (const mc of ranked) {
      lines.push(
        `  - \`${mc.file}\`（域 \`${mc.domainId}\`）：上游共 ${mc.incoming?.length || 0} · 已同步 ${mc.touchedIncomingCount || 0} · **未改动上游 ${mc.untouchedIncomingCount || 0}**`,
      );
    }
  }

  if (impact.recommendedTests?.length > 0) {
    lines.push(`- **核心回归测试参考**：${impact.recommendedTests.slice(0, 6).map((t) => `\`${t}\``).join('、')}`);
  }

  if (impactFilePath) {
    const safePath = String(impactFilePath).replace(/\\/g, '/');
    const kb = (Buffer.byteLength(fullMd, 'utf8') / 1024).toFixed(1);
    lines.push(
      `- **完整耦合表与 diff 清单文件**：\`${safePath}\`（约 ${kb} KB，请仅按需使用 \`read_file\` 查阅具体模块上游，勿无必要整表灌入上下文）。`,
    );
  }

  return lines.join('\n');
}
