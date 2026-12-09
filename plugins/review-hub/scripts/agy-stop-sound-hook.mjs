import path from 'node:path';
import { DEFAULT_RUNTIME_PATHS, writeJsonAtomic } from './paths.mjs';
import { shouldPlayAgyStopSound, playNotificationSound } from './sound-notify.mjs';

function readStdinSafe(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

async function main() {
  const startedAtMs = Date.now();
  try {
    const raw = await readStdinSafe(1500);
    let payload = {};
    if (raw && raw.trim()) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = {};
      }
    }
    const verdict = await shouldPlayAgyStopSound({ payload });
    let playResult = null;
    if (verdict.play) {
      // Await playback completion inside the short-lived hook process so a parent
      // Job Object / process-tree reaper cannot kill the audio subprocess before it plays.
      playResult = await playNotificationSound({
        kind: 'completed',
        soundFile: verdict.soundFile,
        gainDb: verdict.gainDb,
        wait: true,
        timeoutMs: 3500,
      });
    }
    await writeJsonAtomic(path.join(DEFAULT_RUNTIME_PATHS.stateDir, 'sound-hook-last.json'), {
      at: new Date().toISOString(),
      conversationId: String(payload?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').slice(0, 12),
      hookEventName: String(payload?.hookEventName || ''),
      terminationReason: String(payload?.terminationReason || ''),
      fullyIdle: payload?.fullyIdle ?? null,
      hasLsEnv: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
      play: verdict.play,
      reason: verdict.reason,
      played: Boolean(playResult?.played),
      playReason: playResult?.reason || '',
      elapsedMs: Date.now() - startedAtMs,
    }).catch(() => {});
  } catch {
    // Non-fatal notification hook: NEVER block or alter agent execution.
  }
  process.stdout.write('{}\n');
}

main().catch(() => {
  process.stdout.write('{}\n');
});
