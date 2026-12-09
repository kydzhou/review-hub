import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEPLOY_STAMP_FILENAME,
  HOT_RELOAD_EXIT_CODE,
  readHotReloadStamp,
} from '../scripts/hot-reload-stamp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeJsonRpcClient(child) {
  let buf = '';
  const waiters = new Map();
  const notifications = [];

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '').trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w(msg);
        }
      } else if (msg.method) {
        notifications.push(msg);
      }
    }
  });

  const callRpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`RPC timeout: ${method} (id=${id})`));
      }, 8000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const sendNotif = (method, params) => {
    const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    child.stdin.write(JSON.stringify(payload) + '\n');
  };

  return { callRpc, sendNotif, notifications };
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Process exit timeout')), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(t);
      resolve({ code, signal });
    });
  });
}

function makeMockMcpWorkerSource(versionLabel) {
  return `
process.stdin.setEncoding('utf8');
let buf = '';
let initialized = false;
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
          serverInfo: { name: 'mock-mcp', version: ${JSON.stringify(versionLabel)} },
        },
      }) + '\\n');
    } else if (msg.method === 'notifications/initialized') {
      initialized = true;
    } else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { version: ${JSON.stringify(versionLabel)}, pid: process.pid, initialized },
      }) + '\\n');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;
}

test('readHotReloadStamp treats .deploy-stamp.json as atomic commit barrier over mid-copy script changes', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-stamp-'));
  try {
    const scriptPath = path.join(tmpDir, 'worker.mjs');
    const stampPath = path.join(tmpDir, DEPLOY_STAMP_FILENAME);
    await fs.writeFile(scriptPath, 'export const v = 1;\n', 'utf8');

    const fallback1 = readHotReloadStamp(tmpDir, scriptPath);
    assert.ok(fallback1.startsWith('script:'));

    await fs.writeFile(stampPath, JSON.stringify({ generation: 'gen-1' }), 'utf8');
    const s1 = readHotReloadStamp(tmpDir, scriptPath);
    assert.equal(s1, 'stamp:gen-1');

    // Editing the script BEFORE updating .deploy-stamp.json MUST NOT change the stamp (prevents mid-copy reload!)
    await fs.writeFile(scriptPath, 'export const v = 2; // longer file\n', 'utf8');
    assert.equal(readHotReloadStamp(tmpDir, scriptPath), 'stamp:gen-1');

    // Atomically updating .deploy-stamp.json flips generation cleanly
    await fs.writeFile(stampPath, JSON.stringify({ generation: 'gen-2' }), 'utf8');
    assert.equal(readHotReloadStamp(tmpDir, scriptPath), 'stamp:gen-2');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('mcp-entry.mjs hot-reloads MCP worker transparently over one persistent stdio pipe and keeps old worker on bad deploy', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-mcp-entry-'));
  let entry = null;
  try {
    const workerPath = path.join(tmpDir, 'mock-mcp-worker.mjs');
    const stampPath = path.join(tmpDir, DEPLOY_STAMP_FILENAME);
    await fs.writeFile(workerPath, makeMockMcpWorkerSource('v1'), 'utf8');
    await fs.writeFile(stampPath, JSON.stringify({ generation: 'gen-1' }), 'utf8');

    entry = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'mcp-entry.mjs')], {
      env: {
        ...process.env,
        REVIEW_HUB_PLUGIN_ROOT: tmpDir,
        REVIEW_HUB_MCP_TARGET: workerPath,
        REVIEW_HUB_HOT_RELOAD_POLL_MS: '5000',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const rpc = makeJsonRpcClient(entry);
    const initRes = await rpc.callRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-host', version: '1.0.0' },
    });
    assert.equal(initRes.result.serverInfo.version, 'v1');
    rpc.sendNotif('notifications/initialized');

    const call1 = await rpc.callRpc(2, 'tools/call', { name: 'ping' });
    assert.equal(call1.result.version, 'v1');
    assert.equal(call1.result.initialized, true);
    const pid1 = call1.result.pid;

    // Deploy v2 and atomically update .deploy-stamp.json: ZERO disconnect, next request hits v2 immediately!
    await fs.writeFile(workerPath, makeMockMcpWorkerSource('v2'), 'utf8');
    await fs.writeFile(stampPath, JSON.stringify({ generation: 'gen-2' }), 'utf8');

    const call2 = await rpc.callRpc(3, 'tools/call', { name: 'ping' });
    assert.equal(call2.result.version, 'v2');
    assert.equal(call2.result.initialized, true);
    assert.notEqual(call2.result.pid, pid1);
    assert.ok(
      rpc.notifications.some((n) => n.method === 'notifications/tools/list_changed'),
      'hot-swap must emit notifications/tools/list_changed when advertised',
    );
    const pid2 = call2.result.pid;

    // Deploy broken syntax v3 + gen-3 -> fail-safe rollback keeps v2 alive without dropping the request!
    await fs.writeFile(workerPath, 'this is invalid javascript {{{{', 'utf8');
    await fs.writeFile(stampPath, JSON.stringify({ generation: 'gen-3' }), 'utf8');

    const call3 = await rpc.callRpc(4, 'tools/call', { name: 'ping' });
    assert.equal(call3.result.version, 'v2');
    assert.equal(call3.result.pid, pid2);

    // Closing host stdin shuts down entry cleanly
    entry.stdin.end();
    const exit = await waitForExit(entry, 5000);
    assert.equal(exit.code, 0);
    entry = null;
  } finally {
    if (entry && entry.exitCode === null) {
      try { entry.kill(); } catch {}
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('mcp-entry.mjs proxies real scripts/mcp-server.mjs cleanly end-to-end', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-mcp-real-'));
  let entry = null;
  try {
    entry = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'mcp-entry.mjs')], {
      cwd: PLUGIN_ROOT,
      env: {
        ...process.env,
        REVIEW_HUB_STATE_DIR: path.join(tmpDir, 'state'),
        REVIEW_HUB_DEFAULT_WORKSPACE: tmpDir,
        CODEX_HOME: path.join(tmpDir, 'codex'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const rpc = makeJsonRpcClient(entry);
    const initRes = await rpc.callRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'real-entry-test', version: '1.0.0' },
    });
    assert.equal(initRes.result?.serverInfo?.name, 'review-hub');
    assert.equal(initRes.result?.capabilities?.tools?.listChanged, true);
    rpc.sendNotif('notifications/initialized');

    const listRes = await rpc.callRpc(2, 'tools/list', {});
    const names = (listRes.result?.tools || []).map((t) => t.name);
    assert.ok(names.includes('open_review_hub'));
    assert.ok(names.includes('app_dispatch_action'));

    entry.stdin.end();
    const exit = await waitForExit(entry, 5000);
    assert.equal(exit.code, 0);
    entry = null;
  } finally {
    if (entry && entry.exitCode === null) {
      try { entry.kill(); } catch {}
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('orchestrator-entry.mjs respawns immediately on HOT_RELOAD_EXIT_CODE without disturbing busy tasks and inherits env', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-orch-entry-'));
  let sup = null;
  try {
    const workerPath = path.join(tmpDir, 'mock-orch-worker.mjs');
    const stampPath = path.join(tmpDir, DEPLOY_STAMP_FILENAME);
    const busyPath = path.join(tmpDir, 'busy.flag');
    const logPath = path.join(tmpDir, 'boots.jsonl');
    await fs.writeFile(stampPath, JSON.stringify({ generation: 'gen-1' }), 'utf8');
    await fs.writeFile(busyPath, 'running', 'utf8');

    const workerCode = `
import fs from 'node:fs';
import { readHotReloadStamp, HOT_RELOAD_EXIT_CODE } from ${JSON.stringify(new URL('../scripts/hot-reload-stamp.mjs', import.meta.url).href)};
const root = ${JSON.stringify(tmpDir)};
const busyPath = ${JSON.stringify(busyPath)};
const logPath = ${JSON.stringify(logPath)};
const initialStamp = readHotReloadStamp(root, '');
fs.appendFileSync(logPath, JSON.stringify({
  pid: process.pid,
  supervised: process.env.REVIEW_HUB_SUPERVISED,
  token: process.env.TEST_INHERITED_TOKEN,
  stamp: initialStamp,
}) + '\\n');
setInterval(() => {
  const latest = readHotReloadStamp(root, '');
  if (latest !== initialStamp && !fs.existsSync(busyPath)) {
    process.exit(HOT_RELOAD_EXIT_CODE);
  }
}, 50);
`;
    await fs.writeFile(workerPath, workerCode, 'utf8');

    sup = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'orchestrator-entry.mjs')], {
      env: {
        ...process.env,
        REVIEW_HUB_ORCHESTRATOR_TARGET: workerPath,
        TEST_INHERITED_TOKEN: 'ls-token-ok',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const readBoots = async () => {
      const raw = await fs.readFile(logPath, 'utf8').catch(() => '');
      return raw.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    };

    // Wait for boot #1
    const deadline1 = Date.now() + 5000;
    while (Date.now() < deadline1 && (await readBoots()).length < 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const boots1 = await readBoots();
    assert.equal(boots1.length, 1);
    assert.equal(boots1[0].supervised, '1');
    assert.equal(boots1[0].token, 'ls-token-ok');
    assert.equal(boots1[0].stamp, 'stamp:gen-1');

    // Update stamp while busy.flag exists -> worker MUST NOT restart while task is busy!
    await fs.writeFile(stampPath, JSON.stringify({ generation: 'gen-2' }), 'utf8');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal((await readBoots()).length, 1, 'busy worker MUST NOT abort active run during deploy');

    // Clear busy.flag -> worker exits with HOT_RELOAD_EXIT_CODE and supervisor immediately respawns gen-2!
    await fs.unlink(busyPath);
    const deadline2 = Date.now() + 5000;
    while (Date.now() < deadline2 && (await readBoots()).length < 2) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const boots2 = await readBoots();
    assert.equal(boots2.length, 2);
    assert.notEqual(boots2[1].pid, boots2[0].pid);
    assert.equal(boots2[1].stamp, 'stamp:gen-2');
    assert.equal(boots2[1].token, 'ls-token-ok');

    sup.kill('SIGTERM');
    await waitForExit(sup, 5000);
    sup = null;
  } finally {
    if (sup && sup.exitCode === null) {
      try { sup.kill(); } catch {}
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
