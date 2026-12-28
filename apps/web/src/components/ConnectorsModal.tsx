import { useEffect, useState } from 'react';
import { Bot, Check, Copy, Plug, PlugZap, Plus, Server, Terminal, Trash2, X } from 'lucide-react';
import { api } from '../api';
import type { AgentConnector, ConnectorAgentKind, McpServer, McpTransport, Thread } from '../types';

interface ConnectorsModalProps {
  mcpServers: McpServer[];
  agentConnectors: AgentConnector[];
  threads: Thread[];
  onClose: () => void;
}

export function ConnectorsModal({ mcpServers, agentConnectors, threads, onClose }: ConnectorsModalProps) {
  const [tab, setTab] = useState<'mcp' | 'agents' | 'cli'>('mcp');
  const [cliSnippets, setCliSnippets] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState('');
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testOutput, setTestOutput] = useState<string | null>(null);

  // MCP form
  const [mcpName, setMcpName] = useState('');
  const [transport, setTransport] = useState<McpTransport>('stdio');
  const [command, setCommand] = useState('npx');
  const [argsText, setArgsText] = useState('-y @modelcontextprotocol/server-memory');
  const [mcpUrl, setMcpUrl] = useState('');

  // Connector agent form
  const [agentName, setAgentName] = useState('');
  const [agentKind, setAgentKind] = useState<ConnectorAgentKind>('a2a');
  const [agentDesc, setAgentDesc] = useState('');
  const [agentUrl, setAgentUrl] = useState('');
  const [agentAuth, setAgentAuth] = useState('');

  useEffect(() => {
    api.getConnectors().then((res) => setCliSnippets(res.cliSnippets)).catch(() => {});
  }, []);

  const addMcp = async () => {
    if (!mcpName.trim()) return;
    setError('');
    setBusyId('new_mcp');
    try {
      const args = argsText
        .split(/\s+/)
        .map((x) => x.trim())
        .filter(Boolean);
      await api.createMcpServer({
        name: mcpName.trim(),
        transport,
        command: transport === 'stdio' ? command.trim() : undefined,
        args: transport === 'stdio' ? args : undefined,
        url: transport === 'http' ? mcpUrl.trim() : undefined,
        autoConnect: true,
      });
      setMcpName('');
      setMcpUrl('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const addAgent = async () => {
    if (!agentName.trim() || !agentUrl.trim()) return;
    setError('');
    setBusyId('new_agent');
    try {
      await api.createAgentConnector({
        name: agentName.trim(),
        kind: agentKind,
        description: agentDesc.trim(),
        endpointUrl: agentUrl.trim(),
        authHeader: agentAuth.trim() || undefined,
      });
      setAgentName('');
      setAgentDesc('');
      setAgentUrl('');
      setAgentAuth('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const copy = (key: string, value: string) => {
    void navigator.clipboard.writeText(value);
    setCopied(key);
    window.setTimeout(() => setCopied(''), 1500);
  };

  const cliThreads = threads.filter((t) => t.kind === 'cli');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <PlugZap className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold text-white">MCP Servers, Connector Agents & CLI Hooks</h3>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 border-b border-slate-800 bg-slate-950/50 px-5 py-2 text-xs">
          <button
            onClick={() => setTab('mcp')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'mcp' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            <Server className="h-3.5 w-3.5" />
            MCP Servers ({mcpServers.length})
          </button>
          <button
            onClick={() => setTab('agents')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'agents' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            <Bot className="h-3.5 w-3.5" />
            Connector Agents ({agentConnectors.length})
          </button>
          <button
            onClick={() => setTab('cli')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'cli' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            <Terminal className="h-3.5 w-3.5" />
            CLI Agents ({cliThreads.length})
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-rose-200">
              {error}
            </div>
          )}
          {testOutput && (
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-2 font-mono text-[11px] text-emerald-100 whitespace-pre-wrap">
              {testOutput}
            </div>
          )}

          {tab === 'mcp' && (
            <>
              <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">Add MCP Server</span>
                  <div className="flex gap-1.5 text-[10px]">
                    <button
                      onClick={() => {
                        setMcpName('Memory MCP');
                        setTransport('stdio');
                        setCommand('npx');
                        setArgsText('-y @modelcontextprotocol/server-memory');
                      }}
                      className="rounded border border-slate-700 px-2 py-0.5 text-slate-300 hover:bg-slate-800"
                    >
                      Preset: Memory
                    </button>
                    <button
                      onClick={() => {
                        setMcpName('Filesystem MCP');
                        setTransport('stdio');
                        setCommand('npx');
                        setArgsText('-y @modelcontextprotocol/server-filesystem .');
                      }}
                      className="rounded border border-slate-700 px-2 py-0.5 text-slate-300 hover:bg-slate-800"
                    >
                      Preset: Filesystem
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                    placeholder="Server name (e.g. GitHub MCP)"
                    className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
                  />
                  <select
                    value={transport}
                    onChange={(e) => setTransport(e.target.value as McpTransport)}
                    className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
                  >
                    <option value="stdio">stdio (local subprocess JSON-RPC)</option>
                    <option value="http">http (remote JSON-RPC / Streamable HTTP)</option>
                  </select>

                  {transport === 'stdio' ? (
                    <>
                      <input
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        placeholder="Command (e.g. npx, node, uvx)"
                        className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100"
                      />
                      <input
                        value={argsText}
                        onChange={(e) => setArgsText(e.target.value)}
                        placeholder="Args separated by spaces"
                        className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100"
                      />
                    </>
                  ) : (
                    <input
                      value={mcpUrl}
                      onChange={(e) => setMcpUrl(e.target.value)}
                      placeholder="https://example.com/mcp"
                      className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100 sm:col-span-2"
                    />
                  )}
                </div>

                <button
                  disabled={busyId === 'new_mcp' || !mcpName.trim()}
                  onClick={() => void addMcp()}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {busyId === 'new_mcp' ? 'Connecting...' : 'Add & Connect'}
                </button>
              </div>

              <div className="space-y-2">
                {mcpServers.length === 0 ? (
                  <p className="py-4 text-center text-slate-500">
                    No MCP servers added yet. Connected MCP tools are automatically exposed to all LLM providers (`mcp__&lt;server&gt;__&lt;tool&gt;`) and respect Safe-Point Interrupts & Confirmation Gates.
                  </p>
                ) : (
                  mcpServers.map((s) => (
                    <div key={s.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              s.status === 'connected'
                                ? 'bg-emerald-400'
                                : s.status === 'error'
                                  ? 'bg-rose-400'
                                  : 'bg-slate-500'
                            }`}
                          />
                          <span className="font-semibold text-slate-100">{s.name}</span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                            {s.transport}
                          </span>
                          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                            {s.status} · {s.tools.length} tools
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {s.status === 'connected' ? (
                            <button
                              onClick={() => void api.disconnectMcpServer(s.id)}
                              className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                            >
                              Disconnect
                            </button>
                          ) : (
                            <button
                              disabled={busyId === s.id}
                              onClick={async () => {
                                setBusyId(s.id);
                                try {
                                  await api.connectMcpServer(s.id);
                                } finally {
                                  setBusyId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-1 text-[11px] text-white hover:bg-emerald-500"
                            >
                              <Plug className="h-3 w-3" />
                              Connect
                            </button>
                          )}
                          <button
                            onClick={() => void api.deleteMcpServer(s.id)}
                            className="p-1 text-slate-500 hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="mt-1 font-mono text-[10px] text-slate-500">
                        {s.transport === 'stdio' ? `${s.command} ${s.args.join(' ')}` : s.url}
                      </div>
                      {s.lastError && <p className="mt-1 text-[11px] text-rose-300">{s.lastError}</p>}
                      {s.tools.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {s.tools.slice(0, 12).map((t) => (
                            <span
                              key={t.name}
                              className="rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300"
                              title={t.description}
                            >
                              mcp__{s.slug}__{t.name}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {tab === 'agents' && (
            <>
              <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
                <div className="font-semibold text-slate-200">Register External Connector Agent (A2A / Webhook)</div>
                <p className="text-[11px] text-slate-400">
                  Enabled connector agents become callable tools (`agent__&lt;slug&gt;`) inside the orchestrator loop.
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    value={agentName}
                    onChange={(e) => setAgentName(e.target.value)}
                    placeholder="Agent name (e.g. Research Agent)"
                    className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
                  />
                  <select
                    value={agentKind}
                    onChange={(e) => setAgentKind(e.target.value as ConnectorAgentKind)}
                    className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
                  >
                    <option value="a2a">A2A (Agent-to-Agent HTTP JSON)</option>
                    <option value="webhook">Webhook (POST JSON)</option>
                  </select>
                  <input
                    value={agentUrl}
                    onChange={(e) => setAgentUrl(e.target.value)}
                    placeholder="Endpoint URL (https://...)"
                    className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100 sm:col-span-2"
                  />
                  <input
                    value={agentDesc}
                    onChange={(e) => setAgentDesc(e.target.value)}
                    placeholder="Description (when should the orchestrator delegate to it?)"
                    className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
                  />
                  <input
                    type="password"
                    value={agentAuth}
                    onChange={(e) => setAgentAuth(e.target.value)}
                    placeholder="Optional Bearer token / Auth header"
                    className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
                  />
                </div>
                <button
                  disabled={busyId === 'new_agent' || !agentName.trim() || !agentUrl.trim()}
                  onClick={() => void addAgent()}
                  className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Connector Agent
                </button>
              </div>

              <div className="space-y-2">
                {agentConnectors.length === 0 ? (
                  <p className="py-4 text-center text-slate-500">No external connector agents registered yet.</p>
                ) : (
                  agentConnectors.map((c) => (
                    <div key={c.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Bot className="h-3.5 w-3.5 text-indigo-400" />
                          <span className="font-semibold text-slate-100">{c.name}</span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                            agent__{c.slug}
                          </span>
                          {c.lastStatus && (
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-[9px] ${
                                c.lastStatus === 'ok' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                              }`}
                            >
                              {c.lastStatus}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={async () => {
                              setTestOutput(null);
                              const res = await api.testAgentConnector(c.id);
                              setTestOutput(`[${c.name}] ${res.result.ok ? 'OK' : 'ERROR'} (${res.result.durationMs}ms):\n${res.result.output}`);
                            }}
                            className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
                          >
                            Test
                          </button>
                          <input
                            type="checkbox"
                            checked={c.enabled}
                            onChange={(e) => void api.toggleAgentConnector(c.id, e.target.checked)}
                            className="h-4 w-4 accent-indigo-500"
                          />
                          <button
                            onClick={() => void api.deleteAgentConnector(c.id)}
                            className="p-1 text-slate-500 hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="mt-1 font-mono text-[10px] text-slate-500">{c.endpointUrl}</div>
                      {c.lastError && <p className="mt-1 text-[11px] text-rose-300">{c.lastError}</p>}
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {tab === 'cli' && (
            <div className="space-y-3">
              <p className="text-[11px] text-slate-400">
                Connect external CLI coding agents (Claude Code, OpenCode, Antigravity) using the orchestrator's{' '}
                <code className="font-mono text-slate-200">PreToolUse</code> /{' '}
                <code className="font-mono text-slate-200">PostToolUse</code> hooks and MCP steering poll endpoint.
              </p>

              {cliSnippets.claudeCodeHooksJson && (
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-300">
                    <span>Claude Code / OpenCode Hook Config</span>
                    <button
                      onClick={() => copy('hooks', cliSnippets.claudeCodeHooksJson)}
                      className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200"
                    >
                      {copied === 'hooks' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      {copied === 'hooks' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="max-h-56 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[10px] text-slate-300">
                    {cliSnippets.claudeCodeHooksJson}
                  </pre>
                </div>
              )}

              {cliSnippets.mcpSteeringPoll && (
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-300">
                    <span>Steering Queue Poll URL</span>
                    <button
                      onClick={() => copy('poll', cliSnippets.mcpSteeringPoll)}
                      className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200"
                    >
                      {copied === 'poll' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      {copied === 'poll' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="overflow-auto rounded-lg bg-slate-950 p-2 font-mono text-[10px] text-emerald-300">
                    {cliSnippets.mcpSteeringPoll}
                  </pre>
                </div>
              )}

              {cliThreads.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-300">Active CLI Sessions</div>
                  {cliThreads.map((t) => (
                    <div key={t.id} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 font-mono text-[11px]">
                      <span className="text-slate-200">{t.title}</span>
                      <span className="text-amber-300">{t.status} · step {t.stepIndex}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
