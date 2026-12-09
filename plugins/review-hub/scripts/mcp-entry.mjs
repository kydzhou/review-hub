import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHotReloadStamp, resolveHotReloadPollMs } from './hot-reload-stamp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(process.env.REVIEW_HUB_PLUGIN_ROOT || path.join(__dirname, '..'));
const TARGET_SCRIPT = path.resolve(
  process.env.REVIEW_HUB_MCP_TARGET || path.join(__dirname, 'mcp-server.mjs'),
);
const FORWARDED_ARGS = process.argv.slice(2);
const POLL_MS = resolveHotReloadPollMs(2500);
const HANDSHAKE_TIMEOUT_MS = 10_000;

let activeChild = null;
let loadedStamp = '';
let lastFailedStamp = '';
let cachedInitLine = '';
let cachedInitId = null;
let cachedInitializedLine = '';
let hostStdinClosed = false;
let shuttingDown = false;
let swapping = false;
let reloadPending = false;
let respawnTimer = null;
let pollTimer = null;

const inFlightClientIds = new Set();
const inboundQueue = [];

function parseJsonLine(line) {
  try {
    const obj = JSON.parse(line);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function writeHostLine(line) {
  if (shuttingDown) return;
  try {
    process.stdout.write(`${line}\n`);
  } catch {
    // Host pipe closed
  }
}

function terminateChildGracefully(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }, 1500);
  killTimer.unref();
}

function failInFlightClientRequests(reason) {
  if (inFlightClientIds.size === 0) return;
  for (const rawId of Array.from(inFlightClientIds)) {
    inFlightClientIds.delete(rawId);
    const id = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
    writeHostLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: reason },
      }),
    );
  }
}

function hasPendingCodeUpdate() {
  const latest = readHotReloadStamp(PLUGIN_ROOT, TARGET_SCRIPT);
  return Boolean(latest && latest !== loadedStamp && latest !== lastFailedStamp);
}

function spawnWorkerProcess() {
  return spawn(process.execPath, [TARGET_SCRIPT, ...FORWARDED_ARGS], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
}

function sendLineToActiveChild(line, msg) {
  if (!activeChild || activeChild.exitCode !== null || !activeChild.stdin || activeChild.stdin.destroyed) {
    inboundQueue.push({ line, msg });
    if (!swapping && !shuttingDown) {
      void swapOrRespawnWorker({ isCrashRecovery: true });
    }
    return;
  }
  if (msg && msg.id !== undefined && typeof msg.method === 'string') {
    inFlightClientIds.add(String(msg.id));
  } else if (msg?.method === 'notifications/cancelled' && msg?.params?.requestId !== undefined) {
    inFlightClientIds.delete(String(msg.params.requestId));
  }
  try {
    activeChild.stdin.write(`${line}\n`);
  } catch {
    inboundQueue.push({ line, msg });
    if (!swapping && !shuttingDown) {
      void swapOrRespawnWorker({ isCrashRecovery: true });
    }
  }
}

function drainInboundQueue() {
  while (inboundQueue.length > 0 && !swapping && activeChild && activeChild.exitCode === null) {
    const next = inboundQueue.shift();
    sendLineToActiveChild(next.line, next.msg);
  }
}

function attachActiveChildIO(child, initialRemainder = '') {
  let stdoutBuf = initialRemainder;
  const processLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line || child !== activeChild) return;
    const msg = parseJsonLine(line);
    if (msg && msg.id !== undefined && typeof msg.method !== 'string') {
      inFlightClientIds.delete(String(msg.id));
    }
    writeHostLine(line);
    if (!shuttingDown && !swapping && cachedInitializedLine && inFlightClientIds.size === 0 && (reloadPending || hasPendingCodeUpdate())) {
      void swapOrRespawnWorker({ isCrashRecovery: false });
    }
  };

  if (stdoutBuf.includes('\n')) {
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      processLine(line);
    }
  }

  child.stdout.on('data', (chunk) => {
    if (child !== activeChild) return;
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      processLine(line);
    }
  });

  child.on('exit', (code, signal) => {
    if (child !== activeChild) return;
    activeChild = null;
    if (shuttingDown || hostStdinClosed) {
      process.exit(0);
      return;
    }
    failInFlightClientRequests(`Review Hub MCP worker exited unexpectedly (code=${code}, signal=${signal})`);
    if (!swapping) {
      process.stderr.write(
        `[review-hub-mcp-entry] active worker exited unexpectedly (code=${code}, signal=${signal}); respawning...\n`,
      );
      if (respawnTimer) clearTimeout(respawnTimer);
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        void swapOrRespawnWorker({ isCrashRecovery: true });
      }, 300);
    }
  });
}

function bootAndHandshakeWorker() {
  return new Promise((resolve, reject) => {
    const child = spawnWorkerProcess();
    if (!cachedInitLine) {
      let settled = false;
      const onError = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      child.once('error', onError);
      // No handshake yet (initial boot before host sends initialize)
      setImmediate(() => {
        if (settled) return;
        settled = true;
        child.off('error', onError);
        resolve({ child, initResult: null, remainder: '' });
      });
      return;
    }

    let settled = false;
    let buf = '';
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      fn(val);
    };

    const timer = setTimeout(() => {
      terminateChildGracefully(child);
      finish(reject, new Error('MCP worker handshake timed out during hot-reload'));
    }, HANDSHAKE_TIMEOUT_MS);

    const onError = (err) => finish(reject, err);
    const onExit = (code, signal) =>
      finish(reject, new Error(`MCP worker exited before handshake completed (code=${code}, signal=${signal})`));

    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = parseJsonLine(line);
        if (msg && msg.id === cachedInitId) {
          if (msg.error) {
            terminateChildGracefully(child);
            finish(reject, new Error(`MCP worker initialize error: ${msg.error.message || JSON.stringify(msg.error)}`));
            return;
          }
          if (cachedInitializedLine) {
            try {
              child.stdin.write(`${cachedInitializedLine}\n`);
            } catch {
              // ignore
            }
          }
          finish(resolve, { child, initResult: msg.result || null, remainder: buf });
          return;
        }
      }
    };

    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);

    try {
      child.stdin.write(`${cachedInitLine}\n`);
    } catch (err) {
      terminateChildGracefully(child);
      finish(reject, err);
    }
  });
}

async function swapOrRespawnWorker({ isCrashRecovery = false } = {}) {
  if (shuttingDown || hostStdinClosed) return;
  if (swapping) {
    reloadPending = true;
    return;
  }
  if (!isCrashRecovery && inFlightClientIds.size > 0) {
    reloadPending = true;
    return;
  }

  const nextStamp = readHotReloadStamp(PLUGIN_ROOT, TARGET_SCRIPT);
  if (!isCrashRecovery && (!nextStamp || nextStamp === loadedStamp || nextStamp === lastFailedStamp)) {
    reloadPending = false;
    return;
  }

  swapping = true;
  reloadPending = false;
  try {
    const { child: nextChild, initResult, remainder } = await bootAndHandshakeWorker();
    const oldChild = activeChild;
    activeChild = nextChild;
    loadedStamp = nextStamp;
    lastFailedStamp = '';
    attachActiveChildIO(nextChild, remainder);
    if (oldChild && oldChild !== nextChild) {
      terminateChildGracefully(oldChild);
    }
    if (!isCrashRecovery && cachedInitializedLine) {
      if (initResult?.capabilities?.tools?.listChanged) {
        writeHostLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
      }
      if (initResult?.capabilities?.resources?.listChanged) {
        writeHostLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' }));
      }
    }
    if (!isCrashRecovery) {
      process.stderr.write('[review-hub-mcp-entry] hot-reloaded MCP worker cleanly (zero disconnect)\n');
    }
  } catch (err) {
    if (!isCrashRecovery) {
      lastFailedStamp = nextStamp;
    }
    process.stderr.write(
      `[review-hub-mcp-entry] worker ${isCrashRecovery ? 'respawn' : 'hot-reload'} failed (${err?.message || err}); ${activeChild ? 'keeping previous worker alive' : 'will retry on next request'}\n`,
    );
  } finally {
    swapping = false;
    drainInboundQueue();
    if (reloadPending && inFlightClientIds.size === 0 && hasPendingCodeUpdate()) {
      void swapOrRespawnWorker({ isCrashRecovery: false });
    }
  }
}

function handleHostLine(rawLine) {
  const line = rawLine.replace(/\r$/, '');
  if (!line) return;
  const msg = parseJsonLine(line);
  if (msg?.method === 'initialize' && msg.id !== undefined) {
    cachedInitLine = line;
    cachedInitId = msg.id;
  } else if (msg?.method === 'notifications/initialized') {
    cachedInitializedLine = line;
  }

  if (swapping || !activeChild) {
    inboundQueue.push({ line, msg });
    if (!swapping && !activeChild && !shuttingDown) {
      void swapOrRespawnWorker({ isCrashRecovery: true });
    }
    return;
  }

  // Zero-lag hot-reload right before handling an idle post-handshake request after deploy!
  const isHandshakeMsg = msg?.method === 'initialize' || msg?.method === 'notifications/initialized';
  if (!isHandshakeMsg && cachedInitializedLine && inFlightClientIds.size === 0 && hasPendingCodeUpdate()) {
    inboundQueue.push({ line, msg });
    void swapOrRespawnWorker({ isCrashRecovery: false });
    return;
  }

  sendLineToActiveChild(line, msg);
}

function shutdownAll() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (pollTimer) clearInterval(pollTimer);
  if (respawnTimer) clearTimeout(respawnTimer);
  terminateChildGracefully(activeChild);
  const exitTimer = setTimeout(() => process.exit(0), 250);
  exitTimer.unref();
}

// Initial lightweight boot
loadedStamp = readHotReloadStamp(PLUGIN_ROOT, TARGET_SCRIPT);
activeChild = spawnWorkerProcess();
attachActiveChildIO(activeChild);

let hostStdinBuf = '';
process.stdin.on('data', (chunk) => {
  hostStdinBuf += chunk.toString('utf8');
  let idx;
  while ((idx = hostStdinBuf.indexOf('\n')) >= 0) {
    const line = hostStdinBuf.slice(0, idx);
    hostStdinBuf = hostStdinBuf.slice(idx + 1);
    handleHostLine(line);
  }
});

process.stdin.on('end', () => {
  if (hostStdinBuf.trim()) {
    handleHostLine(hostStdinBuf);
    hostStdinBuf = '';
  }
  hostStdinClosed = true;
  shutdownAll();
});

process.on('SIGINT', shutdownAll);
process.on('SIGTERM', shutdownAll);
process.on('SIGHUP', shutdownAll);

pollTimer = setInterval(() => {
  if (!shuttingDown && !swapping && cachedInitializedLine && inFlightClientIds.size === 0 && hasPendingCodeUpdate()) {
    void swapOrRespawnWorker({ isCrashRecovery: false });
  }
}, POLL_MS);
pollTimer.unref();
