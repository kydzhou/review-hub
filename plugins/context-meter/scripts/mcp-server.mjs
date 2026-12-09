import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { resolveDataDir } from './paths.mjs';
import { ContextMeterStore } from './metrics.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://context-meter/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

const dataDir = resolveDataDir();
const store = new ContextMeterStore(dataDir);

let cachedHtml = { path: '', mtimeMs: 0, text: '' };
async function readUiHtml() {
  const htmlPath = process.env.CONTEXT_METER_HTML || path.join(PLUGIN_ROOT, 'ui', 'app.html');
  const st = await fs.stat(htmlPath);
  if (cachedHtml.path === htmlPath && cachedHtml.mtimeMs === st.mtimeMs && cachedHtml.text) {
    return cachedHtml.text;
  }
  const text = await fs.readFile(htmlPath, 'utf8');
  cachedHtml = { path: htmlPath, mtimeMs: st.mtimeMs, text };
  return text;
}

function getHostConvMeta(extra) {
  const meta = extra?._meta || {};
  const owningConversationId =
    meta['antigravity.google/conversation_id'] ||
    meta['conversation_id'] ||
    meta['conversationId'] ||
    null;
  const artifactsDir = meta['antigravity.google/artifacts_dir'] || null;
  return { owningConversationId, artifactsDir };
}

function injectBootPayload(html, bootData) {
  if (!bootData) return html;
  const safeJson = JSON.stringify(bootData).replace(/</g, '\\u003c');
  return html.replace(
    '<!--__CM_BOOT__-->',
    `<script>window.__CM_BOOT__=${safeJson};</script>`,
  );
}

const server = new McpServer(
  {
    name: 'context-meter',
    version: '1.2.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.registerResource(
  'Context Meter UI',
  APP_URI,
  {
    description: 'Ultra-lightweight single-conversation context meter and full-page dashboard.',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async (_uri, extra = {}) => {
    let html = await readUiHtml();
    // If Antigravity passes conversation_id on resources/read, inline exact initial data for 0ms first paint!
    const { owningConversationId, artifactsDir } = getHostConvMeta(extra);
    if (owningConversationId) {
      const boot = await store.getSingleMeter({ owningConversationId, artifactsDir });
      html = injectBootPayload(html, boot);
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  },
);

// Tool 1: Ultra-light side panel (aux_pane) — binds directly to the exact owning conversation!
server.registerTool(
  'open_context_meter',
  {
    title: '上下文监控',
    description:
      '在侧边栏打开当前对话的实时上下文监控卡（精确绑定本对话、尾读 128 KB），显示 token 占用与 75%/90% 预警线。',
    inputSchema: z.object({
      conversationId: z.string().optional().describe('可选：指定要查看的对话 ID（留空自动绑定当前所在对话）'),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'aux_pane', title: '上下文监控' }],
      },
    },
  },
  async (args = {}, extra = {}) => {
    const { owningConversationId, artifactsDir } = getHostConvMeta(extra);
    const data = await store.getSingleMeter({
      selectedId: args?.conversationId,
      owningConversationId,
      artifactsDir,
    });
    return {
      content: [{ type: 'text', text: store.buildSingleTextSummary(data) }],
      structuredContent: data,
    };
  },
);

// Tool 2: Full-page global dashboard in left sidebar
server.registerTool(
  'open_context_dashboard',
  {
    title: '上下文总览',
    description:
      '在全屏页面打开所有本地主对话的上下文容量排行与筛选总览（默认隐藏子代理）。',
    inputSchema: z.object({
      includeSubagents: z.boolean().optional().describe('可选：是否显示子代理对话（默认隐藏）'),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'global', title: '上下文总览' }],
      },
    },
  },
  async (args = {}) => {
    const snap = await store.getDashboardSnapshot({ includeSubagents: args?.includeSubagents });
    return {
      content: [{ type: 'text', text: store.buildDashboardTextSummary(snap) }],
      structuredContent: snap,
    };
  },
);

// Tool 3 (App-only): Fast single-conversation refresh for side panel
server.registerTool(
  'app_get_single',
  {
    title: 'Refresh single conversation meter',
    description: 'Internal app-only tool to refresh the owning/selected conversation meter via tail-only read.',
    inputSchema: z.object({
      selectedId: z.string().optional(),
    }),
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args = {}, extra = {}) => {
    const { owningConversationId, artifactsDir } = getHostConvMeta(extra);
    const data = await store.getSingleMeter({
      selectedId: args?.selectedId,
      owningConversationId,
      artifactsDir,
    });
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: data,
    };
  },
);

// Tool 4 (App-only): Dashboard refresh for full-page view
server.registerTool(
  'app_get_dashboard',
  {
    title: 'Refresh dashboard snapshot',
    description: 'Internal app-only tool to refresh all conversations via fast tail-only reads.',
    inputSchema: z.object({
      includeSubagents: z.boolean().optional(),
      includeArchived: z.boolean().optional(),
    }),
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args = {}) => {
    const snap = await store.getDashboardSnapshot({
      includeSubagents: args?.includeSubagents,
      includeArchived: args?.includeArchived,
    });
    return {
      content: [{ type: 'text', text: `OK (${snap.conversations.length})` }],
      structuredContent: snap,
    };
  },
);

// Tool 5 (App-only): Save settings and return matching view payload
server.registerTool(
  'app_save_settings',
  {
    title: 'Save context meter settings',
    description: 'Internal app-only tool to persist thresholds, chat alert toggle, subagent visibility, and model limits.',
    inputSchema: z.object({
      viewMode: z.enum(['aux_pane', 'global']).optional(),
      selectedId: z.string().optional(),
      warnPct: z.number().optional(),
      critPct: z.number().optional(),
      showSubagents: z.boolean().optional(),
      showArchived: z.boolean().optional(),
      chatAlertEnabled: z.boolean().optional(),
      autoRefreshSec: z.number().optional(),
      modelLimitOverrides: z.record(z.string(), z.number()).optional(),
    }),
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args = {}, extra = {}) => {
    const { viewMode, selectedId, ...patch } = args || {};
    const { owningConversationId, artifactsDir } = getHostConvMeta(extra);
    await store.saveSettings(patch);
    const data =
      viewMode === 'global'
        ? await store.getDashboardSnapshot()
        : await store.getSingleMeter({ selectedId, owningConversationId, artifactsDir });
    return {
      content: [{ type: 'text', text: 'Settings saved' }],
      structuredContent: data,
    };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[context-meter] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
