import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { OrchestratorDB } from '../db.js';
import type { ToolDefinition, ToolExecutionResult } from '../tools/sandboxTools.js';
import type { McpServer, McpToolInfo } from '../types.js';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class StdioMcpConnection {
  private readonly proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private closed = false;

  constructor(command: string, args: string[], env: Record<string, string>) {
    this.proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });

    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as {
            id?: number;
            result?: unknown;
            error?: { message?: string; code?: number };
          };
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
              p.reject(new Error(msg.error.message || `MCP RPC error ${msg.error.code ?? ''}`));
            } else {
              p.resolve(msg.result);
            }
          }
        } catch {
          // Ignore non-JSON log lines printed by MCP servers
        }
      }
    });

    this.proc.on('exit', (code) => {
      this.closed = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP stdio process exited (code ${code ?? 'unknown'})`));
      }
      this.pending.clear();
    });

    this.proc.on('error', (err) => {
      this.closed = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    });
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('MCP stdio connection is closed'));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(payload);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    if (this.closed) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.proc.kill('SIGTERM');
    }
  }
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 28) || 'server'
  );
}

function parseJsonOrSse(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLine = trimmed
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith('data:'));
  if (dataLine) {
    return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
  }
  throw new Error('MCP HTTP server returned non-JSON response');
}

function schemaToToolProps(inputSchema: Record<string, unknown>) {
  const rawProps = (inputSchema.properties ?? {}) as Record<string, { type?: string; description?: string }>;
  const properties: Record<string, { type: string; description: string }> = {};
  for (const [k, v] of Object.entries(rawProps)) {
    properties[k] = {
      type: typeof v?.type === 'string' ? v.type : 'string',
      description: typeof v?.description === 'string' ? v.description : '',
    };
  }
  const required = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((x): x is string => typeof x === 'string')
    : undefined;
  return {
    type: 'object' as const,
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

/**
 * Real MCP Client Manager supporting both stdio (subprocess JSON-RPC 2.0)
 * and HTTP/Streamable JSON-RPC MCP servers.
 */
export class McpManager {
  private readonly stdioConns = new Map<string, StdioMcpConnection>();
  private readonly httpSessions = new Map<string, string>();

  constructor(private readonly db: OrchestratorDB) {}

  listServers(): McpServer[] {
    return this.db.listMcpServers();
  }

  private async httpRpc(
    serverId: string,
    url: string,
    headers: Record<string, string>,
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<unknown> {
    const sessionId = this.httpSessions.get(serverId);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method,
        params,
      }),
    });
    const nextSession = res.headers.get('mcp-session-id');
    if (nextSession) this.httpSessions.set(serverId, nextSession);
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
    }
    const parsed = parseJsonOrSse(await res.text()) as {
      result?: unknown;
      error?: { message?: string; code?: number };
    };
    if (parsed.error) {
      throw new Error(parsed.error.message || `MCP HTTP RPC error ${parsed.error.code ?? ''}`);
    }
    return parsed.result;
  }

  async connect(serverId: string): Promise<McpServer> {
    const entry = this.db.getMcpServerInternal(serverId);
    if (!entry) throw new Error(`MCP server not found: ${serverId}`);

    this.disconnect(serverId);
    this.db.updateMcpServerStatus(serverId, 'connecting', null);

    try {
      let toolsResult: { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> };

      if (entry.publicServer.transport === 'stdio') {
        if (!entry.publicServer.command.trim()) {
          throw new Error('stdio MCP server requires a command');
        }
        const conn = new StdioMcpConnection(entry.publicServer.command, entry.publicServer.args, entry.env);
        this.stdioConns.set(serverId, conn);

        await conn.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'steerable-ai-orchestrator', version: '0.1.0' },
        });
        conn.notify('notifications/initialized', {});
        toolsResult = (await conn.request('tools/list', {})) as typeof toolsResult;
      } else {
        if (!entry.publicServer.url.trim()) {
          throw new Error('http MCP server requires a URL');
        }
        await this.httpRpc(serverId, entry.publicServer.url, entry.headers, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'steerable-ai-orchestrator', version: '0.1.0' },
        });
        toolsResult = (await this.httpRpc(serverId, entry.publicServer.url, entry.headers, 'tools/list', {})) as typeof toolsResult;
      }

      const tools: McpToolInfo[] = (toolsResult?.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      }));

      return this.db.updateMcpServerStatus(serverId, 'connected', null, tools)!;
    } catch (err) {
      this.disconnect(serverId);
      const message = err instanceof Error ? err.message : String(err);
      return this.db.updateMcpServerStatus(serverId, 'error', message, [])!;
    }
  }

  disconnect(serverId: string): McpServer | null {
    const conn = this.stdioConns.get(serverId);
    if (conn) {
      conn.close();
      this.stdioConns.delete(serverId);
    }
    this.httpSessions.delete(serverId);
    return this.db.updateMcpServerStatus(serverId, 'disconnected', null);
  }

  delete(serverId: string): boolean {
    this.disconnect(serverId);
    return this.db.deleteMcpServer(serverId);
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const start = Date.now();
    const entry = this.db.getMcpServerInternal(serverId);
    if (!entry) {
      return { ok: false, output: `MCP server not found: ${serverId}`, durationMs: Date.now() - start };
    }
    try {
      let result: unknown;
      if (entry.publicServer.transport === 'stdio') {
        const conn = this.stdioConns.get(serverId);
        if (!conn) {
          await this.connect(serverId);
        }
        const active = this.stdioConns.get(serverId);
        if (!active) throw new Error('Failed to connect stdio MCP server');
        result = await active.request('tools/call', { name: toolName, arguments: args }, 30000);
      } else {
        result = await this.httpRpc(serverId, entry.publicServer.url, entry.headers, 'tools/call', {
          name: toolName,
          arguments: args,
        });
      }

      const contentBlocks = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
      const text = Array.isArray(contentBlocks)
        ? contentBlocks.map((b) => (typeof b.text === 'string' ? b.text : JSON.stringify(b))).join('\n')
        : JSON.stringify(result, null, 2);

      return { ok: true, output: text.slice(0, 16000), durationMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        output: `MCP tool error (${entry.publicServer.slug}/${toolName}): ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - start,
      };
    }
  }

  getToolDefinitions(): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    for (const s of this.db.listMcpServers()) {
      if (!s.enabled || s.status !== 'connected') continue;
      for (const tool of s.tools) {
        defs.push({
          name: `mcp__${s.slug}__${tool.name}`,
          description: `[MCP: ${s.name}] ${tool.description}`.slice(0, 500),
          parameters: schemaToToolProps(tool.inputSchema),
        });
      }
    }
    return defs;
  }

  async callPrefixedTool(prefixedName: string, args: Record<string, unknown>): Promise<ToolExecutionResult | null> {
    if (!prefixedName.startsWith('mcp__')) return null;
    const rest = prefixedName.slice(5);
    const sep = rest.indexOf('__');
    if (sep === -1) return null;
    const slug = rest.slice(0, sep);
    const toolName = rest.slice(sep + 2);
    const server = this.db.listMcpServers().find((s) => s.slug === slug);
    if (!server) {
      return { ok: false, output: `No MCP server found for slug "${slug}"`, durationMs: 0 };
    }
    return this.callTool(server.id, toolName, args);
  }

  closeAll(): void {
    for (const id of [...this.stdioConns.keys()]) {
      this.disconnect(id);
    }
  }
}
