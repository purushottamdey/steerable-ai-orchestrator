import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { ApiAgentAdapter } from './adapters/apiAdapter.js';
import { CliHookAdapter } from './adapters/cliHookAdapter.js';
import { MockAgentAdapter } from './adapters/mockAdapter.js';
import type { AgentAdapter } from './adapters/types.js';
import { loadConfig } from './config.js';
import { ConnectorRegistry } from './connectors/connectorRegistry.js';
import { McpManager, slugify } from './connectors/mcpManager.js';
import { OrchestratorDB } from './db.js';
import { EventBus } from './events.js';
import { ImpactCoordinator } from './orchestrator/coordinator.js';
import { OrchestratorEngine } from './orchestrator/engine.js';
import { MAIN_CHAT_ID, PoliteOrchestrator } from './orchestrator/politeEngine.js';
import { IntentRouter } from './orchestrator/router.js';
import type {
  ConnectorAgentKind,
  McpTransport,
  OrchestratorStateSnapshot,
  ProviderType,
  SteeringApplyMode,
  ThreadKind,
  ThreadSnapshot,
  WsEvent,
} from './types.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(body));
}

async function readBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

export function createOrchestratorApp(options?: { db?: OrchestratorDB }) {
  const config = loadConfig();
  const db = options?.db ?? OrchestratorDB.inDir(config.dataDir);
  const bus = new EventBus();

  // Restore non-secret persisted settings if any
  const savedSettings = db.getSetting<Record<string, unknown>>('provider_settings');
  if (savedSettings) {
    Object.assign(config.settings, savedSettings, {
      openaiApiKeySet: Boolean(config.secrets.openaiApiKey),
      anthropicApiKeySet: Boolean(config.secrets.anthropicApiKey),
      geminiApiKeySet: Boolean(config.secrets.geminiApiKey),
    });
  }

  const mockAdapter = new MockAgentAdapter(() => config.settings.mockStepDelayMs);
  const getAdapter = (provider: ProviderType): AgentAdapter => {
    if (provider === 'mock') return mockAdapter;
    return new ApiAgentAdapter(provider, config);
  };

  const engine = new OrchestratorEngine(db, bus, config, getAdapter);
  const router = new IntentRouter(config);
  const coordinator = new ImpactCoordinator(db, bus);
  const cliHooks = new CliHookAdapter(db, bus);
  const mcpManager = new McpManager(db);
  const connectorRegistry = new ConnectorRegistry(db);
  const polite = new PoliteOrchestrator(db, bus, engine, getAdapter, () => config.settings);

  const emitConnectors = () => {
    bus.publish({
      type: 'connectors.updated',
      payload: {
        mcpServers: mcpManager.listServers(),
        agentConnectors: connectorRegistry.listConnectors(),
      },
    });
  };

  engine.setExternalTools(
    () => [...mcpManager.getToolDefinitions(), ...connectorRegistry.getToolDefinitions()],
    async (name, args) => {
      const mcpRes = await mcpManager.callPrefixedTool(name, args);
      if (mcpRes) return mcpRes;
      return connectorRegistry.callPrefixedTool(name, args);
    }
  );

  engine.setOnAssistantCompleted(async (thread, msg) => {
    await coordinator.inspectTurn(thread, msg);
  });

  // Always ensure the single main ChatGPT-style conversation stream exists
  polite.ensureMainChat();

  function getThreadSnapshot(threadId: string): ThreadSnapshot | null {
    const thread = db.getThread(threadId);
    if (!thread) return null;
    return {
      thread,
      messages: db.listMessages(threadId),
      checkpoints: db.listCheckpoints(threadId),
      steeringUpdates: db.listSteering(threadId),
      pendingGates: db.listGates(threadId, true),
    };
  }

  function getStateSnapshot(): OrchestratorStateSnapshot {
    const allThreads = db.listThreads();
    const bgThreads = allThreads.filter((t) => t.kind !== 'chat');
    const taskSnapshots: Record<string, ThreadSnapshot> = {};
    for (const t of bgThreads) {
      const snap = getThreadSnapshot(t.id);
      if (snap) taskSnapshots[t.id] = snap;
    }
    return {
      chatThreadId: MAIN_CHAT_ID,
      chatMessages: db.listMessages(MAIN_CHAT_ID),
      threads: bgThreads,
      taskSnapshots,
      impactAlerts: db.listImpactAlerts(),
      confirmationGates: db.listGates(),
      rules: db.listRules(),
      mcpServers: mcpManager.listServers(),
      agentConnectors: connectorRegistry.listConnectors(),
      settings: config.settings,
    };
  }

  const webDistDir = path.resolve(process.cwd(), 'apps', 'web', 'dist');
  const altWebDistDir = path.resolve(process.cwd(), '..', 'web', 'dist');
  const staticDir = fs.existsSync(webDistDir) ? webDistDir : fs.existsSync(altWebDistDir) ? altWebDistDir : null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    try {
      // ---- Health & State ----
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, provider: config.settings.defaultProvider });
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, getStateSnapshot());
        return;
      }

      // ---- Single-Box Chat & Polite Interruption Engine ----
      if (method === 'GET' && pathname === '/api/chat') {
        sendJson(res, 200, getStateSnapshot());
        return;
      }

      if (method === 'POST' && pathname === '/api/chat/classify') {
        const body = await readBody<{ prompt?: string }>(req);
        if (!body.prompt?.trim()) return sendJson(res, 400, { error: 'prompt is required' });
        return sendJson(res, 200, polite.classify(body.prompt));
      }

      if (method === 'POST' && pathname === '/api/chat/send') {
        const body = await readBody<{ prompt?: string }>(req);
        if (!body.prompt?.trim()) return sendJson(res, 400, { error: 'prompt is required' });
        const result = await polite.sendFromSingleBox(body.prompt.trim());
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/chat/reset') {
        const chat = polite.ensureMainChat();
        db.deleteThread(chat.id);
        polite.ensureMainChat();
        const snap = getStateSnapshot();
        bus.publish({ type: 'snapshot', payload: snap });
        return sendJson(res, 200, snap);
      }

      // ---- Threads ----
      if (method === 'GET' && pathname === '/api/threads') {
        sendJson(res, 200, { threads: db.listThreads() });
        return;
      }

      if (method === 'POST' && pathname === '/api/threads') {
        const body = await readBody<{
          title?: string;
          goal?: string;
          kind?: ThreadKind;
          provider?: ProviderType;
          model?: string;
          initialPrompt?: string;
        }>(req);
        const thread = engine.createThread({
          title: body.title ?? 'New Thread',
          goal: body.goal ?? body.initialPrompt ?? '',
          kind: body.kind ?? 'main',
          provider: body.provider,
          model: body.model,
        });
        if (body.initialPrompt?.trim()) {
          void engine.sendUserMessage(thread.id, body.initialPrompt.trim());
        }
        sendJson(res, 201, { thread });
        return;
      }

      const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
      if (threadMatch) {
        const threadId = decodeURIComponent(threadMatch[1]);
        if (method === 'GET') {
          const snap = getThreadSnapshot(threadId);
          if (!snap) return sendJson(res, 404, { error: 'Thread not found' });
          return sendJson(res, 200, snap);
        }
        if (method === 'PATCH') {
          const body = await readBody<{ title?: string; goal?: string; provider?: ProviderType; model?: string }>(req);
          const updated = db.updateThread(threadId, body);
          if (!updated) return sendJson(res, 404, { error: 'Thread not found' });
          bus.publish({ type: 'thread.updated', payload: updated });
          return sendJson(res, 200, { thread: updated });
        }
        if (method === 'DELETE') {
          const deleted = engine.deleteThread(threadId);
          if (!deleted) return sendJson(res, 404, { error: 'Thread not found' });
          return sendJson(res, 200, { ok: true });
        }
      }

      const msgMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (method === 'POST' && msgMatch) {
        const threadId = decodeURIComponent(msgMatch[1]);
        const body = await readBody<{ content?: string }>(req);
        if (!body.content?.trim()) return sendJson(res, 400, { error: 'Message content is required' });
        const message = await engine.sendUserMessage(threadId, body.content.trim());
        return sendJson(res, 201, { message });
      }

      const pauseMatch = pathname.match(/^\/api\/threads\/([^/]+)\/pause$/);
      if (method === 'POST' && pauseMatch) {
        const threadId = decodeURIComponent(pauseMatch[1]);
        const body = await readBody<{ reason?: string }>(req);
        const thread = engine.requestPause(threadId, body.reason);
        return sendJson(res, 200, { thread });
      }

      const haltMatch = pathname.match(/^\/api\/threads\/([^/]+)\/halt$/);
      if (method === 'POST' && haltMatch) {
        const threadId = decodeURIComponent(haltMatch[1]);
        const body = await readBody<{ reason?: string }>(req);
        const thread = engine.haltTask(threadId, body.reason);
        return sendJson(res, 200, { thread });
      }

      const resumeMatch = pathname.match(/^\/api\/threads\/([^/]+)\/resume$/);
      if (method === 'POST' && resumeMatch) {
        const threadId = decodeURIComponent(resumeMatch[1]);
        const thread = await engine.resumeThread(threadId);
        return sendJson(res, 200, { thread });
      }

      const steerMatch = pathname.match(/^\/api\/threads\/([^/]+)\/steer$/);
      if (method === 'POST' && steerMatch) {
        const threadId = decodeURIComponent(steerMatch[1]);
        const body = await readBody<{ content?: string; mode?: SteeringApplyMode; sourceThreadId?: string | null }>(req);
        if (!body.content?.trim()) return sendJson(res, 400, { error: 'Steering content is required' });
        const result = engine.enqueueSteering({
          threadId,
          content: body.content.trim(),
          mode: body.mode === 'pause_and_apply' ? 'pause_and_apply' : 'queue',
          sourceThreadId: body.sourceThreadId ?? null,
        });
        return sendJson(res, 201, result);
      }

      const steeringCancelMatch = pathname.match(/^\/api\/steering\/([^/]+)\/cancel$/);
      if (method === 'POST' && steeringCancelMatch) {
        const id = decodeURIComponent(steeringCancelMatch[1]);
        const cancelled = db.cancelSteering(id);
        if (!cancelled) return sendJson(res, 404, { error: 'Steering item not found' });
        bus.publish({ type: 'steering.updated', payload: cancelled });
        return sendJson(res, 200, { steering: cancelled });
      }

      const forkMatch = pathname.match(/^\/api\/threads\/([^/]+)\/fork$/);
      if (method === 'POST' && forkMatch) {
        const sourceThreadId = decodeURIComponent(forkMatch[1]);
        const body = await readBody<{ upToMessageId?: string | null; title?: string; initialPrompt?: string }>(req);
        const result = engine.forkThread({
          sourceThreadId,
          upToMessageId: body.upToMessageId ?? null,
          title: body.title,
          initialPrompt: body.initialPrompt,
        });
        return sendJson(res, 201, result);
      }

      const mergeSummaryMatch = pathname.match(/^\/api\/threads\/([^/]+)\/merge-summary$/);
      if (method === 'POST' && mergeSummaryMatch) {
        const sourceThreadId = decodeURIComponent(mergeSummaryMatch[1]);
        const body = await readBody<{ targetThreadId?: string }>(req);
        const source = db.getThread(sourceThreadId);
        if (!source) return sendJson(res, 404, { error: 'Source thread not found' });
        const target = body.targetThreadId ? db.getThread(body.targetThreadId) : null;
        const adapter = getAdapter(source.provider);
        const messages = db.listMessages(sourceThreadId);
        const summary = adapter.summarizeThread
          ? await adapter.summarizeThread(messages, target?.goal || target?.title)
          : messages
              .filter((m) => m.role === 'assistant')
              .slice(-1)
              .map((m) => m.content)
              .join('\n');
        return sendJson(res, 200, { summary });
      }

      const mergeMatch = pathname.match(/^\/api\/threads\/([^/]+)\/merge$/);
      if (method === 'POST' && mergeMatch) {
        const sourceThreadId = decodeURIComponent(mergeMatch[1]);
        const body = await readBody<{ targetThreadId?: string; summary?: string; mode?: SteeringApplyMode }>(req);
        if (!body.targetThreadId || !body.summary?.trim()) {
          return sendJson(res, 400, { error: 'targetThreadId and summary are required' });
        }
        const result = engine.enqueueSteering({
          threadId: body.targetThreadId,
          sourceThreadId,
          content: `[Merged from side thread]: ${body.summary.trim()}`,
          mode: body.mode === 'pause_and_apply' ? 'pause_and_apply' : 'queue',
        });
        return sendJson(res, 200, result);
      }

      // ---- Auto-Router ----
      if (method === 'POST' && pathname === '/api/router/classify') {
        const body = await readBody<{ prompt?: string; activeThreadId?: string | null }>(req);
        if (!body.prompt?.trim()) return sendJson(res, 400, { error: 'prompt is required' });
        const activeThread = body.activeThreadId ? db.getThread(body.activeThreadId) : null;
        const result = await router.route({
          prompt: body.prompt,
          activeThread,
          threads: db.listThreads(),
        });
        return sendJson(res, 200, result);
      }

      // ---- Cross-Thread Impact Alerts ----
      if (method === 'GET' && pathname === '/api/impacts') {
        return sendJson(res, 200, { impactAlerts: db.listImpactAlerts() });
      }

      const impactActionMatch = pathname.match(/^\/api\/impacts\/([^/]+)\/resolve$/);
      if (method === 'POST' && impactActionMatch) {
        const id = decodeURIComponent(impactActionMatch[1]);
        const body = await readBody<{ action?: 'pause_and_apply' | 'queue' | 'ignore' }>(req);
        const alert = db.getImpactAlert(id);
        if (!alert) return sendJson(res, 404, { error: 'Impact alert not found' });

        if (body.action === 'ignore') {
          const updated = db.resolveImpactAlert(id, 'ignored')!;
          bus.publish({ type: 'impact.updated', payload: updated });
          return sendJson(res, 200, { impactAlert: updated });
        }

        const mode: SteeringApplyMode = body.action === 'pause_and_apply' ? 'pause_and_apply' : 'queue';
        const steeringRes = engine.enqueueSteering({
          threadId: alert.targetThreadId,
          sourceThreadId: alert.sourceThreadId,
          content: alert.directive,
          mode,
        });
        const updated = db.resolveImpactAlert(id, mode === 'pause_and_apply' ? 'applied' : 'queued')!;
        bus.publish({ type: 'impact.updated', payload: updated });
        return sendJson(res, 200, { impactAlert: updated, ...steeringRes });
      }

      // ---- Confirmation Gates & Rules ----
      if (method === 'GET' && pathname === '/api/gates') {
        return sendJson(res, 200, { confirmationGates: db.listGates() });
      }

      const gateResolveMatch = pathname.match(/^\/api\/gates\/([^/]+)\/resolve$/);
      if (method === 'POST' && gateResolveMatch) {
        const gateId = decodeURIComponent(gateResolveMatch[1]);
        const body = await readBody<{
          decision?: 'approve' | 'reject' | 'tweak';
          tweakedArgs?: Record<string, unknown>;
          note?: string;
        }>(req);
        if (body.decision !== 'approve' && body.decision !== 'reject' && body.decision !== 'tweak') {
          return sendJson(res, 400, { error: 'decision must be approve, reject, or tweak' });
        }
        const result = await engine.resolveConfirmationGate({
          gateId,
          decision: body.decision,
          tweakedArgs: body.tweakedArgs,
          note: body.note,
        });
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/rules') {
        return sendJson(res, 200, { rules: db.listRules() });
      }

      if (method === 'POST' && pathname === '/api/rules') {
        const body = await readBody<{ name?: string; toolPattern?: string; argPattern?: string; threadId?: string | null }>(req);
        if (!body.name?.trim() || !body.toolPattern?.trim() || !body.argPattern?.trim()) {
          return sendJson(res, 400, { error: 'name, toolPattern, and argPattern are required' });
        }
        const rule = db.createRule({
          name: body.name.trim(),
          toolPattern: body.toolPattern.trim(),
          argPattern: body.argPattern.trim(),
          threadId: body.threadId ?? null,
        });
        bus.publish({ type: 'rule.updated', payload: db.listRules() });
        return sendJson(res, 201, { rule, rules: db.listRules() });
      }

      const ruleMatch = pathname.match(/^\/api\/rules\/([^/]+)$/);
      if (ruleMatch) {
        const id = decodeURIComponent(ruleMatch[1]);
        if (method === 'PATCH') {
          const body = await readBody<{ enabled?: boolean }>(req);
          const rule = db.toggleRule(id, Boolean(body.enabled));
          if (!rule) return sendJson(res, 404, { error: 'Rule not found' });
          bus.publish({ type: 'rule.updated', payload: db.listRules() });
          return sendJson(res, 200, { rule, rules: db.listRules() });
        }
        if (method === 'DELETE') {
          const ok = db.deleteRule(id);
          if (!ok) return sendJson(res, 400, { error: 'Rule not found or is built-in' });
          bus.publish({ type: 'rule.updated', payload: db.listRules() });
          return sendJson(res, 200, { ok: true, rules: db.listRules() });
        }
      }

      // ---- Settings ----
      if (method === 'GET' && pathname === '/api/settings') {
        return sendJson(res, 200, {
          settings: config.settings,
          cliSnippets: cliHooks.buildHookSnippets(`http://${config.host}:${config.port}`),
        });
      }

      if (method === 'PATCH' && pathname === '/api/settings') {
        const body = await readBody<{
          defaultProvider?: ProviderType;
          mockStepDelayMs?: number;
          openaiBaseUrl?: string;
          openaiModel?: string;
          openaiApiKey?: string;
          anthropicModel?: string;
          anthropicApiKey?: string;
          geminiModel?: string;
          geminiApiKey?: string;
          ollamaBaseUrl?: string;
          ollamaModel?: string;
          routerProvider?: 'auto' | 'heuristic' | ProviderType;
        }>(req);

        if (body.defaultProvider) config.settings.defaultProvider = body.defaultProvider;
        if (typeof body.mockStepDelayMs === 'number') {
          config.settings.mockStepDelayMs = Math.max(0, Math.min(body.mockStepDelayMs, 5000));
        }
        if (body.openaiBaseUrl) config.settings.openaiBaseUrl = body.openaiBaseUrl;
        if (body.openaiModel) config.settings.openaiModel = body.openaiModel;
        if (body.anthropicModel) config.settings.anthropicModel = body.anthropicModel;
        if (body.geminiModel) config.settings.geminiModel = body.geminiModel;
        if (body.ollamaBaseUrl) config.settings.ollamaBaseUrl = body.ollamaBaseUrl;
        if (body.ollamaModel) config.settings.ollamaModel = body.ollamaModel;
        if (body.routerProvider) config.settings.routerProvider = body.routerProvider;

        // Secrets stay in runtime memory only (never returned or persisted in SQLite)
        if (typeof body.openaiApiKey === 'string' && body.openaiApiKey.trim()) {
          config.secrets.openaiApiKey = body.openaiApiKey.trim();
        }
        if (typeof body.anthropicApiKey === 'string' && body.anthropicApiKey.trim()) {
          config.secrets.anthropicApiKey = body.anthropicApiKey.trim();
        }
        if (typeof body.geminiApiKey === 'string' && body.geminiApiKey.trim()) {
          config.secrets.geminiApiKey = body.geminiApiKey.trim();
        }

        config.settings.openaiApiKeySet = Boolean(config.secrets.openaiApiKey);
        config.settings.anthropicApiKeySet = Boolean(config.secrets.anthropicApiKey);
        config.settings.geminiApiKeySet = Boolean(config.secrets.geminiApiKey);

        db.setSetting('provider_settings', {
          defaultProvider: config.settings.defaultProvider,
          mockStepDelayMs: config.settings.mockStepDelayMs,
          openaiBaseUrl: config.settings.openaiBaseUrl,
          openaiModel: config.settings.openaiModel,
          anthropicModel: config.settings.anthropicModel,
          geminiModel: config.settings.geminiModel,
          ollamaBaseUrl: config.settings.ollamaBaseUrl,
          ollamaModel: config.settings.ollamaModel,
          routerProvider: config.settings.routerProvider,
        });

        bus.publish({ type: 'settings.updated', payload: config.settings });
        return sendJson(res, 200, { settings: config.settings });
      }

      // ---- MCP Servers & Connector Agents ----
      if (method === 'GET' && pathname === '/api/connectors') {
        return sendJson(res, 200, {
          mcpServers: mcpManager.listServers(),
          agentConnectors: connectorRegistry.listConnectors(),
          discoveredTools: [...mcpManager.getToolDefinitions(), ...connectorRegistry.getToolDefinitions()],
          cliSnippets: cliHooks.buildHookSnippets(`http://${config.host}:${config.port}`),
        });
      }

      if (method === 'POST' && pathname === '/api/mcp/servers') {
        const body = await readBody<{
          name?: string;
          transport?: McpTransport;
          command?: string;
          args?: string[];
          env?: Record<string, string>;
          url?: string;
          headers?: Record<string, string>;
          autoConnect?: boolean;
        }>(req);
        if (!body.name?.trim()) return sendJson(res, 400, { error: 'Server name is required' });
        const transport: McpTransport = body.transport === 'http' ? 'http' : 'stdio';
        const baseSlug = slugify(body.name);
        const existingSlugs = new Set(mcpManager.listServers().map((s) => s.slug));
        let slug = baseSlug;
        let idx = 2;
        while (existingSlugs.has(slug)) {
          slug = `${baseSlug}_${idx++}`;
        }
        let server = db.createMcpServer({
          name: body.name.trim(),
          slug,
          transport,
          command: body.command?.trim() ?? '',
          args: Array.isArray(body.args) ? body.args : [],
          env: body.env ?? {},
          url: body.url?.trim() ?? '',
          headers: body.headers ?? {},
        });
        if (body.autoConnect) {
          server = await mcpManager.connect(server.id);
        }
        emitConnectors();
        return sendJson(res, 201, { server, mcpServers: mcpManager.listServers() });
      }

      const mcpConnectMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/connect$/);
      if (method === 'POST' && mcpConnectMatch) {
        const serverId = decodeURIComponent(mcpConnectMatch[1]);
        const server = await mcpManager.connect(serverId);
        emitConnectors();
        return sendJson(res, 200, { server, mcpServers: mcpManager.listServers() });
      }

      const mcpDisconnectMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/disconnect$/);
      if (method === 'POST' && mcpDisconnectMatch) {
        const serverId = decodeURIComponent(mcpDisconnectMatch[1]);
        const server = mcpManager.disconnect(serverId);
        if (!server) return sendJson(res, 404, { error: 'MCP server not found' });
        emitConnectors();
        return sendJson(res, 200, { server, mcpServers: mcpManager.listServers() });
      }

      const mcpCallMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/call$/);
      if (method === 'POST' && mcpCallMatch) {
        const serverId = decodeURIComponent(mcpCallMatch[1]);
        const body = await readBody<{ toolName?: string; args?: Record<string, unknown> }>(req);
        if (!body.toolName?.trim()) return sendJson(res, 400, { error: 'toolName is required' });
        const result = await mcpManager.callTool(serverId, body.toolName.trim(), body.args ?? {});
        return sendJson(res, 200, { result });
      }

      const mcpDeleteMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)$/);
      if (method === 'DELETE' && mcpDeleteMatch) {
        const serverId = decodeURIComponent(mcpDeleteMatch[1]);
        const ok = mcpManager.delete(serverId);
        if (!ok) return sendJson(res, 404, { error: 'MCP server not found' });
        emitConnectors();
        return sendJson(res, 200, { ok: true, mcpServers: mcpManager.listServers() });
      }

      if (method === 'POST' && pathname === '/api/connectors/agents') {
        const body = await readBody<{
          name?: string;
          kind?: ConnectorAgentKind;
          description?: string;
          endpointUrl?: string;
          authHeader?: string;
        }>(req);
        if (!body.name?.trim() || !body.endpointUrl?.trim()) {
          return sendJson(res, 400, { error: 'name and endpointUrl are required' });
        }
        const baseSlug = slugify(body.name);
        const existingSlugs = new Set(connectorRegistry.listConnectors().map((c) => c.slug));
        let slug = baseSlug;
        let idx = 2;
        while (existingSlugs.has(slug)) {
          slug = `${baseSlug}_${idx++}`;
        }
        const connector = db.createAgentConnector({
          name: body.name.trim(),
          slug,
          kind: body.kind === 'a2a' || body.kind === 'cli' ? body.kind : 'webhook',
          description: body.description?.trim() ?? '',
          endpointUrl: body.endpointUrl.trim(),
          authHeader: body.authHeader?.trim() ?? '',
        });
        emitConnectors();
        return sendJson(res, 201, { connector, agentConnectors: connectorRegistry.listConnectors() });
      }

      const connToggleMatch = pathname.match(/^\/api\/connectors\/agents\/([^/]+)\/toggle$/);
      if (method === 'POST' && connToggleMatch) {
        const id = decodeURIComponent(connToggleMatch[1]);
        const body = await readBody<{ enabled?: boolean }>(req);
        const connector = db.toggleAgentConnector(id, Boolean(body.enabled));
        if (!connector) return sendJson(res, 404, { error: 'Connector not found' });
        emitConnectors();
        return sendJson(res, 200, { connector, agentConnectors: connectorRegistry.listConnectors() });
      }

      const connTestMatch = pathname.match(/^\/api\/connectors\/agents\/([^/]+)\/test$/);
      if (method === 'POST' && connTestMatch) {
        const id = decodeURIComponent(connTestMatch[1]);
        const body = await readBody<{ prompt?: string }>(req);
        const result = await connectorRegistry.invoke(id, body.prompt?.trim() || 'Ping from Steerable AI Orchestrator');
        emitConnectors();
        return sendJson(res, 200, { result });
      }

      const connDeleteMatch = pathname.match(/^\/api\/connectors\/agents\/([^/]+)$/);
      if (method === 'DELETE' && connDeleteMatch) {
        const id = decodeURIComponent(connDeleteMatch[1]);
        const ok = db.deleteAgentConnector(id);
        if (!ok) return sendJson(res, 404, { error: 'Connector not found' });
        emitConnectors();
        return sendJson(res, 200, { ok: true, agentConnectors: connectorRegistry.listConnectors() });
      }

      // ---- Phase 3 CLI Hook & MCP Steering Endpoints ----
      if (method === 'POST' && pathname === '/api/hooks/pre-tool-use') {
        const body = await readBody<{
          threadId?: string;
          toolName?: string;
          args?: Record<string, unknown>;
          agentLabel?: string;
        }>(req);
        if (!body.threadId || !body.toolName) {
          return sendJson(res, 400, { error: 'threadId and toolName are required' });
        }
        const decision = cliHooks.preToolUse({
          threadId: body.threadId,
          toolName: body.toolName,
          args: body.args ?? {},
          agentLabel: body.agentLabel,
        });
        return sendJson(res, 200, decision);
      }

      if (method === 'POST' && pathname === '/api/hooks/post-tool-use') {
        const body = await readBody<{
          threadId?: string;
          toolName?: string;
          output?: string;
          ok?: boolean;
          agentLabel?: string;
        }>(req);
        if (!body.threadId || !body.toolName) {
          return sendJson(res, 400, { error: 'threadId and toolName are required' });
        }
        const result = cliHooks.postToolUse({
          threadId: body.threadId,
          toolName: body.toolName,
          output: body.output ?? '',
          ok: body.ok,
          agentLabel: body.agentLabel,
        });
        return sendJson(res, 200, result);
      }

      const mcpMatch = pathname.match(/^\/api\/mcp\/steering\/([^/]+)$/);
      if (method === 'GET' && mcpMatch) {
        const threadId = decodeURIComponent(mcpMatch[1]);
        const thread = db.getThread(threadId);
        const pending = db.listSteering(threadId, true);
        return sendJson(res, 200, {
          threadId,
          pauseRequested: thread?.pauseRequested ?? false,
          status: thread?.status ?? 'IDLE',
          pendingSteering: pending,
        });
      }

      // ---- Static UI in production ----
      if (staticDir && !pathname.startsWith('/api')) {
        const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const candidate = path.resolve(staticDir, requested);
        const safePath =
          candidate.startsWith(staticDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
            ? candidate
            : path.join(staticDir, 'index.html');
        if (fs.existsSync(safePath)) {
          const ext = path.extname(safePath);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
          fs.createReadStream(safePath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  // ---- WebSocket Server ----
  const wss = new WebSocketServer({ server, path: '/ws' });
  const unsubscribe = bus.subscribe((event: WsEvent) => {
    const payload = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  wss.on('connection', (ws) => {
    const snap: WsEvent = { type: 'snapshot', payload: getStateSnapshot() };
    ws.send(JSON.stringify(snap));
  });

  const close = async () => {
    unsubscribe();
    mcpManager.closeAll();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  };

  return { server, wss, db, bus, engine, polite, router, coordinator, cliHooks, mcpManager, connectorRegistry, config, close };
}

// Start server when run directly
const isMain = process.argv[1] && (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js'));
if (isMain) {
  const app = createOrchestratorApp();
  app.server.listen(app.config.port, app.config.host, () => {
    console.log(
      `Steerable AI Orchestrator Daemon listening on http://${app.config.host}:${app.config.port} (provider: ${app.config.settings.defaultProvider})`
    );
    console.log(`Sandbox workspace: ${app.config.settings.sandboxDir}`);
  });
}
