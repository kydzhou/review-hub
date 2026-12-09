import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOT_RELOAD_EXIT_CODE } from './hot-reload-stamp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TARGET_SCRIPT = path.resolve(
  process.env.REVIEW_HUB_ORCHESTRATOR_TARGET || path.join(__dirname, 'orchestrator.mjs'),
);
const FORWARDED_ARGS = process.argv.slice(2);

let child = null;
let shuttingDown = false;
let restartTimer = null;
let crashStreak = 0;
let lastSpawnAt = 0;

function spawnWorker() {
  if (shuttingDown) return;
  lastSpawnAt = Date.now();
  child = spawn(process.execPath, [TARGET_SCRIPT, ...FORWARDED_ARGS], {
    env: {
      ...process.env,
      REVIEW_HUB_SUPERVISED: '1',
    },
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('error', (err) => {
    process.stderr.write(`[review-hub-orchestrator-entry] spawn error: ${err?.message || err}\n`);
  });

  child.on('exit', (code, signal) => {
    child = null;
    if (shuttingDown) {
      process.exit(0);
      return;
    }
    if (code === HOT_RELOAD_EXIT_CODE) {
      crashStreak = 0;
      process.stderr.write('[review-hub-orchestrator-entry] hot-reloading orchestrator worker cleanly...\n');
      restartTimer = setTimeout(() => {
        restartTimer = null;
        spawnWorker();
      }, 50);
      return;
    }
    if (code === 0) {
      process.exit(0);
      return;
    }
    if (Date.now() - lastSpawnAt > 30_000) {
      crashStreak = 0;
    }
    crashStreak += 1;
    const delayMs = Math.min(5000, 500 * (2 ** Math.min(crashStreak - 1, 4)));
    process.stderr.write(
      `[review-hub-orchestrator-entry] worker exited (code=${code}, signal=${signal}); respawning in ${delayMs}ms...\n`,
    );
    restartTimer = setTimeout(() => {
      restartTimer = null;
      spawnWorker();
    }, delayMs);
  });
}

function handleShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(sig);
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    const forceTimer = setTimeout(() => process.exit(0), 2500);
    forceTimer.unref();
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGHUP', () => handleShutdown('SIGHUP'));

spawnWorker();
