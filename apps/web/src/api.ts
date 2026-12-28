import type {
  AgentConnector,
  ConfirmationGate,
  ConfirmationRule,
  ConnectorAgentKind,
  McpServer,
  McpTransport,
  OrchestratorStateSnapshot,
  ProviderSettings,
  SingleBoxRouteResult,
  SteeringApplyMode,
  Thread,
  ThreadSnapshot,
  WsEvent,
} from './types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  getChatState: () => request<OrchestratorStateSnapshot>('/api/chat'),
  classifySingleBox: (prompt: string) =>
    request<SingleBoxRouteResult>('/api/chat/classify', {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),
  sendSingleBox: (prompt: string) =>
    request<{ route: SingleBoxRouteResult; createdTask?: Thread }>('/api/chat/send', {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),
  resetChat: () => request<OrchestratorStateSnapshot>('/api/chat/reset', { method: 'POST' }),
  getThread: (threadId: string) => request<ThreadSnapshot>(`/api/threads/${threadId}`),
  sendMessage: (threadId: string, content: string) =>
    request(`/api/threads/${threadId}/messages`, { method: 'POST', body: JSON.stringify({ content }) }),
  pauseThread: (threadId: string, reason?: string) =>
    request<{ thread: Thread }>(`/api/threads/${threadId}/pause`, { method: 'POST', body: JSON.stringify({ reason }) }),
  haltThread: (threadId: string, reason?: string) =>
    request<{ thread: Thread }>(`/api/threads/${threadId}/halt`, { method: 'POST', body: JSON.stringify({ reason }) }),
  resumeThread: (threadId: string) =>
    request<{ thread: Thread }>(`/api/threads/${threadId}/resume`, { method: 'POST' }),
  steerThread: (threadId: string, content: string, mode: SteeringApplyMode) =>
    request(`/api/threads/${threadId}/steer`, { method: 'POST', body: JSON.stringify({ content, mode }) }),
  cancelSteering: (steeringId: string) =>
    request(`/api/steering/${steeringId}/cancel`, { method: 'POST' }),
  deleteThread: (threadId: string) => request<{ ok: boolean }>(`/api/threads/${threadId}`, { method: 'DELETE' }),
  resolveImpact: (impactId: string, action: 'pause_and_apply' | 'queue' | 'ignore') =>
    request(`/api/impacts/${impactId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  resolveGate: (gateId: string, decision: 'approve' | 'reject' | 'tweak', tweakedArgs?: Record<string, unknown>, note?: string) =>
    request<{ gate: ConfirmationGate; thread: Thread }>(`/api/gates/${gateId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ decision, tweakedArgs, note }),
    }),
  createRule: (input: { name: string; toolPattern: string; argPattern: string; threadId?: string | null }) =>
    request<{ rule: ConfirmationRule; rules: ConfirmationRule[] }>('/api/rules', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  toggleRule: (ruleId: string, enabled: boolean) =>
    request<{ rules: ConfirmationRule[] }>(`/api/rules/${ruleId}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteRule: (ruleId: string) =>
    request<{ rules: ConfirmationRule[] }>(`/api/rules/${ruleId}`, { method: 'DELETE' }),
  getSettings: () =>
    request<{ settings: ProviderSettings; cliSnippets: Record<string, string> }>('/api/settings'),
  updateSettings: (patch: Record<string, unknown>) =>
    request<{ settings: ProviderSettings }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getConnectors: () =>
    request<{
      mcpServers: McpServer[];
      agentConnectors: AgentConnector[];
      discoveredTools: Array<{ name: string; description: string }>;
      cliSnippets: Record<string, string>;
    }>('/api/connectors'),
  createMcpServer: (input: {
    name: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    url?: string;
    headers?: Record<string, string>;
    autoConnect?: boolean;
  }) =>
    request<{ server: McpServer; mcpServers: McpServer[] }>('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  connectMcpServer: (id: string) =>
    request<{ server: McpServer; mcpServers: McpServer[] }>(`/api/mcp/servers/${id}/connect`, { method: 'POST' }),
  disconnectMcpServer: (id: string) =>
    request<{ server: McpServer; mcpServers: McpServer[] }>(`/api/mcp/servers/${id}/disconnect`, { method: 'POST' }),
  deleteMcpServer: (id: string) =>
    request<{ ok: boolean }>(`/api/mcp/servers/${id}`, { method: 'DELETE' }),
  createAgentConnector: (input: {
    name: string;
    kind: ConnectorAgentKind;
    description: string;
    endpointUrl: string;
    authHeader?: string;
  }) =>
    request<{ connector: AgentConnector; agentConnectors: AgentConnector[] }>('/api/connectors/agents', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  toggleAgentConnector: (id: string, enabled: boolean) =>
    request<{ connector: AgentConnector }>(`/api/connectors/agents/${id}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  testAgentConnector: (id: string, prompt?: string) =>
    request<{ result: { ok: boolean; output: string; durationMs: number } }>(`/api/connectors/agents/${id}/test`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),
  deleteAgentConnector: (id: string) =>
    request<{ ok: boolean }>(`/api/connectors/agents/${id}`, { method: 'DELETE' }),
};

export function connectWs(onEvent: (event: WsEvent) => void, onStatus: (connected: boolean) => void): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let timer: number | undefined;

  const connect = () => {
    if (closed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${protocol}://${window.location.host}/ws`);

    ws.onopen = () => onStatus(true);
    ws.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(String(evt.data)) as WsEvent;
        onEvent(parsed);
      } catch {
        // Ignore malformed event
      }
    };
    ws.onclose = () => {
      onStatus(false);
      if (!closed) {
        timer = window.setTimeout(connect, 1800);
      }
    };
    ws.onerror = () => ws?.close();
  };

  connect();
  return () => {
    closed = true;
    if (timer) window.clearTimeout(timer);
    ws?.close();
  };
}
