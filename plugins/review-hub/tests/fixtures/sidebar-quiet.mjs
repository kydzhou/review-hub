import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRuntimePaths } from '../../scripts/paths.mjs';
import { ReviewHubStore } from '../../scripts/engine.mjs';

const fence = (obj) => '```review-hub-json\n' + JSON.stringify(obj) + '\n```';
export const reviewReply = (summary) => fence({ verdict: 'pass', patch_risk: 'none', issues: [], summary });
export const workReply = fence({
  invariants: [], anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
  needs_user_decision: false, summary: 'fixture work completed',
});
export const slot = (id, provider = 'agy', sessionId = null) => ({
  id, provider, sessionId, label: id, defaultWritePolicy: id.startsWith('reviewer') ? 'read-only' : 'workspace-write',
});
export const reviewStep = (id, onPass = 'complete', participants = ['reviewer1', 'reviewer2']) => ({
  id, name: id, kind: 'parallel_review', participants, onPass,
});

export async function isolated(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-sidebar-quiet-'));
  const rp = createRuntimePaths({ stateDir: path.join(root, 'state'), defaultWorkspace: path.join(root, 'ws') });
  await Promise.all([rp.defaultWorkspace, rp.tmpBaseDir, rp.codexHomeDir].map((dir) => fs.mkdir(dir, { recursive: true })));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, rp, store: new ReviewHubStore(rp) };
}

export async function installAgyFixture(rp, { archiveFailsFirst = false, replyText = reviewReply('AgY fixture pass'), onArchive = null } = {}) {
  const calls = [];
  const sid = crypto.randomUUID();
  const log = path.join(rp.agyBrainDir, sid, '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(log), { recursive: true });
  let stepIndex = 0;
  let archives = 0;
  rp.agyClient = {
    async execAgentApi(args) {
      calls.push(args[0]);
      const nonce = String(args.at(-1)).match(/\[RH-ATTEMPT:([^\]]+)\]/)?.[1];
      assert.ok(nonce);
      await fs.appendFile(log, [
        { step_index: ++stepIndex, type: 'USER_INPUT', content: '[RH-ATTEMPT:' + nonce + '] prompt' },
        { step_index: ++stepIndex, type: 'PLANNER_RESPONSE', input_tokens: 200, model: 'gemini-4-neon-xhigh', content: replyText },
      ].map(JSON.stringify).join('\n') + '\n');
      return { stdout: sid, stderr: '' };
    },
    async getRunState() {
      calls.push('poll');
      return 'RUN_STATE_IDLE';
    },
    async callService(method, body) {
      assert.equal(method, 'UpdateConversation');
      assert.equal(body.conversationId, sid);
      assert.equal(body.annotations.archived, true);
      calls.push('archive');
      archives += 1;
      if (archiveFailsFirst && archives === 1) throw new Error('temporary archive error');
      await onArchive?.();
      return { ok: true, data: { archived: true } };
    },
  };
  return { calls, sid };
}
