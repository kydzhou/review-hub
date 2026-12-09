import fs from 'node:fs/promises';
import path from 'node:path';
import { CodexAppServerClient, clearCodexCliCapabilityCache } from '../../scripts/providers.mjs';
import { CODEX_READONLY_DISABLED_FEATURES } from '../../scripts/providers/process-guard.mjs';

export function readonlyConfig() {
  return {
    sandbox_mode: 'read-only',
    approval_policy: 'never',
    notify: [],
    features: Object.fromEntries(CODEX_READONLY_DISABLED_FEATURES.map((feature) => [feature, false])),
    plugins: {},
    mcp_servers: {},
  };
}

// A local fake CLI executed through the real spawn/stdio/containment path. No model,
// user configuration, or real Codex/AgY service is used.
const FAKE_EXEC = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const crypto = require('node:crypto');",
  "const root = process.env.CODEX_HOME;",
  "const args = process.argv.slice(2);",
  "const config = JSON.parse(fs.readFileSync(path.join(root, 'fixture.json'), 'utf8'));",
  "let prompt = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', chunk => { prompt += chunk; });",
  "process.stdin.on('end', () => {",
  "  const resume = args[0] === 'resume';",
  "  const sid = resume ? args.at(-2) : crypto.randomUUID();",
  "  const file = path.join(root, sid + '.json');",
  "  const history = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];",
  "  const id = 'turn-' + (history.length + 1);",
  "  const reply = config.replies[Math.min(history.length, config.replies.length - 1)];",
  "  fs.appendFileSync(path.join(root, 'invocations.jsonl'), JSON.stringify({ args, sid, prompt, lockHeld: config.lockPath ? fs.existsSync(config.lockPath) : null }) + '\\n');",
  "  const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');",
  "  if (config.exitCode) {",
  "    if (config.failureEvent) emit(config.failureEvent);",
  "    else process.stderr.write('fixture exec failed');",
  "    process.exitCode = config.exitCode; return;",
  "  }",
  "  emit({ type: 'thread.started', thread_id: sid });",
  "  emit({ type: 'turn.started' });",
  "  emit({ type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'type sample.mjs' } });",
  "  emit({ type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: 'type sample.mjs' } });",
  "  emit({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: reply } });",
  "  history.push({ id, status: 'completed', items: [{ type: 'userMessage', text: prompt }, { type: 'agentMessage', phase: 'final_answer', text: reply }] });",
  "  fs.writeFileSync(file, JSON.stringify(history));",
  "  fs.writeFileSync(args[args.indexOf('-o') + 1], config.blankOutput ? ' \\n\\t' : reply, 'utf8');",
  "  emit({ type: 'turn.completed', ...(config.emitTurnId ? { turn_id: id } : {}) });",
  "});",
].join('\n');

export async function installExecFixture(t, rp, initial = {}) {
  if (!rp.isolated) throw new Error('The fake CLI requires isolated RuntimePaths');
  // Production checks every workspace ancestor. Pretend ancestors outside the test
  // fixture have no host Codex configuration, so an isolated run never reads it.
  const fixtureRoot = path.dirname(rp.defaultWorkspace);
  const isOutsideConfig = (file) => {
    if (typeof file !== 'string' || !['config.toml', 'hooks.json'].includes(path.basename(file))) return false;
    const relative = path.relative(fixtureRoot, file);
    return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
  };
  const readFile = fs.readFile.bind(fs);
  const access = fs.access.bind(fs);
  const absent = () => Object.assign(new Error('No configuration outside isolated fixture'), { code: 'ENOENT' });
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (isOutsideConfig(file)) throw absent();
    return readFile(file, ...args);
  });
  t.mock.method(fs, 'access', async (file, ...args) => {
    if (isOutsideConfig(file)) throw absent();
    return access(file, ...args);
  });
  rp.codexExe = process.execPath;
  await Promise.all([rp.defaultWorkspace, rp.codexHomeDir, rp.tmpBaseDir].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.writeFile(path.join(rp.defaultWorkspace, 'exec'), FAKE_EXEC, 'utf8');
  let settings = { replies: ['fixture reply'], emitTurnId: false, ...initial };
  const configPath = path.join(rp.codexHomeDir, 'fixture.json');
  const configure = async (next) => {
    settings = { ...settings, ...next };
    await fs.writeFile(configPath, JSON.stringify(settings), 'utf8');
  };
  await configure({});

  const calls = [];
  const readTurns = async (sid) => {
    try {
      return JSON.parse(await fs.readFile(path.join(rp.codexHomeDir, sid + '.json'), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  };
  let rpcOverride = null;
  clearCodexCliCapabilityCache();
  t.mock.method(CodexAppServerClient.prototype, 'start', async function () {
    calls.push({ method: 'start', client: this, flags: this.startupFlags, cwd: this.cwd });
    return {};
  });
  t.mock.method(CodexAppServerClient.prototype, 'initialize', async () => ({}));
  t.mock.method(CodexAppServerClient.prototype, 'close', async function () {
    calls.push({ method: 'close', client: this });
    return { stopped: true, rootStopped: true, jobReleased: true };
  });
  t.mock.method(CodexAppServerClient.prototype, 'rpc', async function (method, params) {
    calls.push({ method, params, client: this });
    const overridden = await rpcOverride?.(method, params, this);
    if (overridden !== undefined) return overridden;
    if (method === 'config/read') return { config: readonlyConfig() };
    if (method === 'thread/read') return { thread: { id: params.threadId, source: 'exec', status: { type: 'notLoaded' } } };
    if (method === 'thread/turns/list') {
      const turns = await readTurns(params.threadId);
      return { data: turns.map(({ id, status }) => ({ id, status })), nextCursor: null };
    }
    if (method === 'thread/items/list') {
      const turn = (await readTurns(params.threadId)).find((entry) => entry.id === params.turnId);
      return { data: (turn?.items || []).map((item) => ({ item })), nextCursor: null };
    }
    throw new Error('Unexpected fixture RPC: ' + method);
  });
  t.after(() => clearCodexCliCapabilityCache());
  return {
    calls,
    configure,
    readTurns,
    setRpcOverride(fn) { rpcOverride = fn; },
    async invocations() {
      try {
        const raw = await fs.readFile(path.join(rp.codexHomeDir, 'invocations.jsonl'), 'utf8');
        return raw.trim().split('\n').filter(Boolean).map(JSON.parse);
      } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
      }
    },
  };
}
