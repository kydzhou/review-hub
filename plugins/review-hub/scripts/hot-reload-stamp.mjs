import fs from 'node:fs';
import path from 'node:path';

export const DEPLOY_STAMP_FILENAME = '.deploy-stamp.json';
export const HOT_RELOAD_EXIT_CODE = 75;

/**
 * Single authoritative deploy/code generation reader shared by:
 *  - `mcp-entry.mjs` (persistent stdio MCP proxy)
 *  - `orchestrator-entry.mjs` (lightweight sidecar supervisor)
 *  - `orchestrator.mjs` (drain-safe worker hot-reload trigger)
 *
 * When `.deploy-stamp.json` exists (written atomically by `deploy:local` ONLY AFTER all
 * files finish copying), its `generation` is the sole commit barrier so workers never reload
 * mid-copy. When absent (e.g. direct repo/test runs), falls back to target script mtime/size.
 */
export function readHotReloadStamp(pluginRoot, targetScriptPath = '') {
  if (pluginRoot) {
    const stampPath = path.join(pluginRoot, DEPLOY_STAMP_FILENAME);
    try {
      const raw = fs.readFileSync(stampPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.generation === 'string' && parsed.generation.trim()) {
        return `stamp:${parsed.generation.trim()}`;
      }
      const st = fs.statSync(stampPath);
      return `stamp-file:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      // No deploy stamp present; fall back to target script stat.
    }
  }
  if (targetScriptPath) {
    try {
      const st = fs.statSync(targetScriptPath);
      return `script:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return 'script:missing';
    }
  }
  return 'none';
}

export function resolveHotReloadPollMs(defaultMs = 2500) {
  const raw = Number(process.env.REVIEW_HUB_HOT_RELOAD_POLL_MS);
  if (Number.isFinite(raw) && raw >= 100) {
    return Math.floor(raw);
  }
  return defaultMs;
}
