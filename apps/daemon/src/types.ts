export type ThreadKind = 'chat' | 'main' | 'fork' | 'fresh' | 'cli';

export type ThreadStatus =
  | 'IDLE'
  | 'RUNNING'
  | 'PAUSING'
  | 'PAUSED'
  | 'NEEDS_INPUT'
  | 'HALTED_BY_USER'
  | 'WAITING_CONFIRMATION'
  | 'COMPLETED'
  | 'FAILED';

export type ProviderType = 'mock' | 'openai' | 'anthropic' | 'gemini' | 'ollama';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool' | 'steering' | 'event';

export type SteeringApplyMode = 'queue' | 'pause_and_apply';

export type SteeringStatus = 'pending' | 'applied' | 'cancelled';

export type RouterDecision = 'CONTINUE' | 'FORK' | 'NEW';

export type SingleBoxIntent =
  | 'START_TASK'
  | 'ANSWER_CHECKIN'
  | 'SHOW_TASK'
  | 'DEFERRAL'
  | 'RESUME_TASK'
  | 'STEER_TASK'
  | 'SIDE_CHAT';

export type ImpactStatus = 'open' | 'applied' | 'queued' | 'ignored';

export type GateStatus = 'pending' | 'approved' | 'rejected' | 'tweaked';

export type McpTransport = 'stdio' | 'http';
export type McpStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServer {
  id: string;
  name: string;
  slug: string;
  transport: McpTransport;
  command: string;
  args: string[];
  envKeys: string[];
  url: string;
  headerKeys: string[];
  enabled: boolean;
  status: McpStatus;
  lastError: string | null;
  tools: McpToolInfo[];
  createdAt: string;
  updatedAt: string;
}

export type ConnectorAgentKind = 'webhook' | 'a2a' | 'cli';

export interface AgentConnector {
  id: string;
  name: string;
  slug: string;
  kind: ConnectorAgentKind;
  description: string;
  endpointUrl: string;
  hasAuthHeader: boolean;
  enabled: boolean;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Thread {
  id: string;
  title: string;
  goal: string;
  kind: ThreadKind;
  status: ThreadStatus;
  parentThreadId: string | null;
  forkedFromMessageId: string | null;
  provider: ProviderType;
  model: string;
  pauseRequested: boolean;
  stepIndex: number;
  activeToolName: string | null;
  activeToolCallId: string | null;
  checkinNotified: boolean;
  completionNotified: boolean;
  createdAt: string;
  updatedAt: string;
  errorMessage: string | null;
}

export interface ToolCallSpec {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface Message {
  id: string;
  threadId: string;
  role: MessageRole;
  content: string;
  toolCalls: ToolCallSpec[] | null;
  toolCallId: string | null;
  toolName: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface Checkpoint {
  id: string;
  threadId: string;
  stepIndex: number;
  messageCount: number;
  lastMessageId: string | null;
  reason: string;
  stateJson: Record<string, unknown>;
  createdAt: string;
}

export interface SteeringUpdate {
  id: string;
  threadId: string;
  sourceThreadId: string | null;
  content: string;
  mode: SteeringApplyMode;
  status: SteeringStatus;
  createdAt: string;
  appliedAt: string | null;
}

export interface ImpactAlert {
  id: string;
  sourceThreadId: string;
  targetThreadId: string;
  summary: string;
  directive: string;
  reason: string;
  confidence: number;
  status: ImpactStatus;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ConfirmationRule {
  id: string;
  name: string;
  toolPattern: string;
  argPattern: string;
  enabled: boolean;
  isBuiltin: boolean;
  threadId: string | null;
  createdAt: string;
}

export interface ConfirmationGate {
  id: string;
  threadId: string;
  ruleId: string | null;
  ruleName: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  tweakedArgs: Record<string, unknown> | null;
  reason: string;
  status: GateStatus;
  resolutionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ProviderSettings {
  defaultProvider: ProviderType;
  mockStepDelayMs: number;
  sandboxDir: string;
  openaiBaseUrl: string;
  openaiModel: string;
  openaiApiKeySet: boolean;
  anthropicModel: string;
  anthropicApiKeySet: boolean;
  geminiModel: string;
  geminiApiKeySet: boolean;
  ollamaBaseUrl: string;
  ollamaModel: string;
  routerProvider: 'auto' | 'heuristic' | ProviderType;
}

export interface RouteResult {
  decision: RouterDecision;
  targetThreadId: string | null;
  confidence: number;
  reason: string;
  suggestedTitle: string;
}

export interface SingleBoxRouteResult {
  intent: SingleBoxIntent;
  targetTaskId: string | null;
  confidence: number;
  reason: string;
  suggestedTitle: string;
  directive?: string;
}

export interface ThreadSnapshot {
  thread: Thread;
  messages: Message[];
  checkpoints: Checkpoint[];
  steeringUpdates: SteeringUpdate[];
  pendingGates: ConfirmationGate[];
}

export interface OrchestratorStateSnapshot {
  chatThreadId: string;
  chatMessages: Message[];
  threads: Thread[];
  taskSnapshots: Record<string, ThreadSnapshot>;
  impactAlerts: ImpactAlert[];
  confirmationGates: ConfirmationGate[];
  rules: ConfirmationRule[];
  mcpServers: McpServer[];
  agentConnectors: AgentConnector[];
  settings: ProviderSettings;
}

export type WsEvent =
  | { type: 'snapshot'; payload: OrchestratorStateSnapshot }
  | { type: 'thread.updated'; payload: Thread }
  | { type: 'thread.deleted'; payload: { threadId: string } }
  | { type: 'message.created'; payload: Message }
  | { type: 'checkpoint.created'; payload: Checkpoint }
  | { type: 'steering.updated'; payload: SteeringUpdate }
  | { type: 'impact.created'; payload: ImpactAlert }
  | { type: 'impact.updated'; payload: ImpactAlert }
  | { type: 'gate.created'; payload: ConfirmationGate }
  | { type: 'gate.updated'; payload: ConfirmationGate }
  | { type: 'rule.updated'; payload: ConfirmationRule[] }
  | { type: 'connectors.updated'; payload: { mcpServers: McpServer[]; agentConnectors: AgentConnector[] } }
  | { type: 'settings.updated'; payload: ProviderSettings }
  | { type: 'ui.maximize_task'; payload: { taskId: string } }
  | { type: 'tool.started'; payload: { threadId: string; toolCallId: string; toolName: string; args: Record<string, unknown> } }
  | { type: 'tool.finished'; payload: { threadId: string; toolCallId: string; toolName: string; ok: boolean; durationMs: number } };
