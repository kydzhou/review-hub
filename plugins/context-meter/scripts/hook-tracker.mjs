import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  APP_DATA_DIR,
  SHARED_STATE_DIR,
  RUNTIME_STATE_PATH,
  LS_CACHE_PATH,
  readJsonSafe,
  writeJsonAtomic,
} from './paths.mjs';
import {
  DEFAULT_SETTINGS,
  readTranscriptTailFast,
  resolveModelLimit,
  formatTokens,
} from './metrics.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function detectIsMainFromTranscript(transcriptPath) {
  if (!transcriptPath) return true;
  try {
    const handle = await fs.open(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(16384);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/).filter(Boolean).slice(0, 5);
      for (const line of lines) {
        if (line.includes('"USER_EXPLICIT"') && line.includes('"USER_INPUT"')) {
          return true;
        }
      }
      if (lines.length > 0 && lines[0].includes('"SYSTEM_MESSAGE"')) {
        return false;
      }
    } finally {
      await handle.close();
    }
  } catch {
    // New conversation might not have flushed transcript.jsonl yet
  }
  return true;
}

async function loadSettings() {
  const primary = path.join(APP_DATA_DIR, 'plugin_data', 'context-meter', 'settings.json');
  const fallback = path.join(SHARED_STATE_DIR, 'settings.json');
  const saved = (await readJsonSafe(primary, null)) || (await readJsonSafe(fallback, null)) || {};
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    modelLimitOverrides: {
      ...DEFAULT_SETTINGS.modelLimitOverrides,
      ...(saved.modelLimitOverrides || {}),
    },
  };
}

async function main() {
  const raw = await readStdin();
  if (!raw) {
    process.stdout.write('{}\n');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const now = Date.now();
  const convId = payload.conversationId;
  const eventName = payload.hookEventName || '';
  let hookOutput = {};

  if (convId) {
    const [stateRaw, lsCache] = await Promise.all([
      readJsonSafe(RUNTIME_STATE_PATH, null),
      readJsonSafe(LS_CACHE_PATH, null),
    ]);

    const state = stateRaw || {
      version: 1,
      lastActiveMainId: null,
      lastActiveAnyId: null,
      conversations: {},
    };
    if (!state.conversations || typeof state.conversations !== 'object') {
      state.conversations = {};
    }

    const lsEntry = lsCache?.conversations?.[convId];
    let isMain;
    if (lsEntry) {
      isMain =
        !lsEntry.parentConversationId &&
        (!lsEntry.rootConversationId || lsEntry.rootConversationId === convId);
    } else {
      isMain = await detectIsMainFromTranscript(payload.transcriptPath);
    }

    const prev = state.conversations[convId] || {};
    const running =
      eventName === 'SessionStart' || eventName === 'PreInvocation'
        ? true
        : eventName === 'Stop'
          ? false
          : eventName === 'PostInvocation'
            ? Boolean(prev.running)
            : Boolean(prev.running);

    let lastRemindedBand = prev.lastRemindedBand || null;
    let lastRemindedPct = Number(prev.lastRemindedPct) || 0;
    let lastRemindedAt = Number(prev.lastRemindedAt) || 0;

    // High-water mark automatic 1-line chat footer reminder (PreInvocation, main conversations only)
    if (eventName === 'PreInvocation' && isMain && payload.transcriptPath) {
      const userInputTrim = String(payload.lastUserInput || '').trim().toLowerCase();
      const isAlreadyCompacting = userInputTrim.startsWith('/compact');

      if (!isAlreadyCompacting) {
        const settings = await loadSettings();
        if (settings.chatAlertEnabled !== false) {
          try {
            // Prefer compact sibling transcript.jsonl over transcript_full.jsonl for faster tail reads
            let readPath = payload.transcriptPath;
            if (readPath.endsWith('transcript_full.jsonl')) {
              const compactPath = readPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl');
              try {
                await fs.access(compactPath);
                readPath = compactPath;
              } catch {
                // Keep transcript_full.jsonl
              }
            }
            const tail = await readTranscriptTailFast(convId, readPath);
            const model = tail.latestModel || payload.modelName || prev.modelName || '';
            const limit = resolveModelLimit(model, settings.modelLimitOverrides);
            const used = tail.justCompacted
              ? tail.lastCheckpoint?.summaryTokens || 0
              : tail.latestContextTokens || 0;
            const usagePct = limit > 0 ? Number(((used / limit) * 100).toFixed(1)) : 0;

            if (tail.justCompacted || usagePct < settings.warnPct) {
              // Below threshold or freshly compacted: clear band & inject ZERO tokens
              lastRemindedBand = null;
              lastRemindedPct = 0;
            } else {
              const band = usagePct >= settings.critPct ? 'critical' : 'warning';
              const invocationNum = Number(payload.invocationNum) || 0;
              const crossedBand = band !== lastRemindedBand;
              const jumpedSignificantly = lastRemindedPct > 0 && usagePct - lastRemindedPct >= 5;
              const isTurnStart = invocationNum === 0;

              if (crossedBand || isTurnStart || jumpedSignificantly) {
                lastRemindedBand = band;
                lastRemindedPct = usagePct;
                lastRemindedAt = now;

                const alertMarkdown =
                  band === 'critical'
                    ? `> 🔴 **Context Meter**：当前上下文已用 **${usagePct.toFixed(1)}%**（${formatTokens(used)} / ${formatTokens(limit)}），即将触发自动压缩，建议立即输入 \`/compact\`。`
                    : `> ⚠️ **Context Meter**：当前上下文已用 **${usagePct.toFixed(1)}%**（${formatTokens(used)} / ${formatTokens(limit)}），建议阶段收尾后输入 \`/compact\` 压缩。`;

                // Render inline directly to user via `metadata.user_markdown` with empty `systemMessage: ""`
                // so high-water reminders consume 0 model context tokens and never pollute model replies!
                hookOutput = {
                  injectSteps: [
                    {
                      systemMessage: {
                        systemMessage: '',
                        metadata: {
                          user_markdown: alertMarkdown,
                          source: 'context-meter',
                          band,
                          usagePct,
                        },
                      },
                    },
                  ],
                };
              }
            }
          } catch {
            // Fail open silently
          }
        }
      }
    }

    state.conversations[convId] = {
      conversationId: convId,
      modelName: payload.modelName || prev.modelName || '',
      workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths : prev.workspacePaths || [],
      cwd: payload.cwd || prev.cwd || '',
      transcriptPath: payload.transcriptPath || prev.transcriptPath || '',
      lastUserInput: payload.lastUserInput ? String(payload.lastUserInput).slice(0, 200) : prev.lastUserInput || '',
      lastEvent: eventName,
      running,
      isMain,
      lastRemindedBand,
      lastRemindedPct,
      lastRemindedAt,
      updatedAt: now,
    };

    state.lastActiveAnyId = convId;
    if (isMain) {
      state.lastActiveMainId = convId;
    }

    const keys = Object.keys(state.conversations);
    if (keys.length > 200) {
      keys
        .sort((a, b) => (state.conversations[b]?.updatedAt || 0) - (state.conversations[a]?.updatedAt || 0))
        .slice(200)
        .forEach((k) => delete state.conversations[k]);
    }

    await writeJsonAtomic(RUNTIME_STATE_PATH, state).catch(() => {});

    // Fire-and-forget background LS metadata refresh (throttled >= 15s, never blocks hook)
    const cacheAge = now - (lsCache?.fetchedAt || 0);
    if (cacheAge >= 15_000 && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      try {
        const child = spawn(process.execPath, [path.join(__dirname, 'ls-sync.mjs')], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      } catch {
        // Non-fatal
      }
    }
  }

  process.stdout.write(`${JSON.stringify(hookOutput)}\n`);
}

main().catch(() => {
  process.stdout.write('{}\n');
  process.exit(0);
});
