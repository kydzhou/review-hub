import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export const APP_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
export const BRAIN_DIR = path.join(APP_DATA_DIR, 'brain');
export const SHARED_STATE_DIR = path.join(APP_DATA_DIR, 'context-meter-state');
export const RUNTIME_STATE_PATH = path.join(SHARED_STATE_DIR, 'runtime-state.json');
export const LS_CACHE_PATH = path.join(SHARED_STATE_DIR, 'ls-cache.json');

export function resolveDataDir(argv = process.argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && argv[i + 1]) {
      return argv[i + 1];
    }
    if (argv[i].startsWith('--data-dir=')) {
      return argv[i].slice('--data-dir='.length);
    }
  }
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  return SHARED_STATE_DIR;
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function writeJsonAtomic(filePath, data) {
  await ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  try {
    await fs.rename(tmpPath, filePath);
  } catch {
    // Fallback on Windows if target is momentarily locked by a concurrent reader
    await fs.copyFile(tmpPath, filePath);
    await fs.unlink(tmpPath).catch(() => {});
  }
}

export async function fetchConversationsFromLS(timeoutMs = 6000) {
  const rawAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!rawAddr || !csrf) return null;

  const lsAddr = rawAddr.replace(/^localhost:/i, '127.0.0.1:');
  const baseUrl = `http://${lsAddr}/product.v1.ConversationService/ListConversations`;
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrf,
  };

  const map = {};
  let pageToken = '';
  let pages = 0;

  while (pages < 5) {
    pages++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = { pageSize: 100, includeArchived: true };
      if (pageToken) body.pageToken = pageToken;
      const res = await fetch(baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const json = await res.json();
      const list = Array.isArray(json.conversations) ? json.conversations : [];
      for (const c of list) {
        if (!c?.id) continue;
        map[c.id] = {
          id: c.id,
          title: c.annotations?.title || c.state?.summary || '',
          customTitle: c.annotations?.title || '',
          summary: c.state?.summary || '',
          runState: c.state?.runState || 'RUN_STATE_IDLE',
          updateTime: c.state?.updateTime || '',
          createTime: c.metadata?.createTime || '',
          projectId: c.metadata?.projectId || '',
          parentConversationId: c.metadata?.parentConversationId || '',
          rootConversationId: c.metadata?.rootConversationId || '',
          archived: Boolean(c.annotations?.archived),
          pinned: Boolean(c.annotations?.pinned),
          starred: Boolean(c.annotations?.starred),
        };
      }
      if (!json.nextPageToken) break;
      pageToken = json.nextPageToken;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    fetchedAt: Date.now(),
    conversations: map,
  };
}
