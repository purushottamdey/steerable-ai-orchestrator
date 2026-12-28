import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Bell,
  CheckCircle2,
  Compass,
  GitBranch,
  Maximize2,
  Pause,
  PlugZap,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { api, connectWs } from './api';
import { ConnectorsModal } from './components/ConnectorsModal';
import { MaximizeModal } from './components/MaximizeModal';
import { RulesModal } from './components/RulesModal';
import { SettingsModal } from './components/SettingsModal';
import { TaskFrame } from './components/TaskFrame';
import type {
  AgentConnector,
  ConfirmationGate,
  ConfirmationRule,
  ImpactAlert,
  McpServer,
  Message,
  ProviderSettings,
  SingleBoxIntent,
  SingleBoxRouteResult,
  SteeringApplyMode,
  Thread,
  ThreadSnapshot,
  WsEvent,
} from './types';

function upsertById<T extends { id: string }>(list: T[], item: T, prepend = false): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return prepend ? [item, ...list] : [...list, item];
  const copy = list.slice();
  copy[idx] = item;
  return copy;
}

const INTENT_CHIP: Record<SingleBoxIntent, { label: string; style: string }> = {
  START_TASK: { label: 'Starts inline TaskFrame', style: 'text-emerald-300 bg-emerald-500/15 border-emerald-500/30' },
  SIDE_CHAT: { label: 'Main chat (isolated context)', style: 'text-slate-300 bg-slate-800 border-slate-700' },
  ANSWER_CHECKIN: { label: 'Routes decision to waiting task', style: 'text-amber-300 bg-amber-500/15 border-amber-500/30' },
  DEFERRAL: { label: 'Halts task silently (HALTED_BY_USER)', style: 'text-sky-300 bg-sky-500/15 border-sky-500/30' },
  RESUME_TASK: { label: 'Resumes halted task', style: 'text-emerald-300 bg-emerald-500/15 border-emerald-500/30' },
  SHOW_TASK: { label: 'Maximizes task view', style: 'text-indigo-300 bg-indigo-500/15 border-indigo-500/30' },
  STEER_TASK: { label: 'Queues safe-point steering confirmation', style: 'text-violet-300 bg-violet-500/15 border-violet-500/30' },
};

export default function App() {
  const [connected, setConnected] = useState(false);
  const [chatThreadId, setChatThreadId] = useState('main_chat');
  const [chatMessages, setChatMessages] = useState<Message[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [taskSnapshots, setTaskSnapshots] = useState<Record<string, ThreadSnapshot>>({});
  const [impactAlerts, setImpactAlerts] = useState<ImpactAlert[]>([]);
  const [gates, setGates] = useState<ConfirmationGate[]>([]);
  const [rules, setRules] = useState<ConfirmationRule[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [agentConnectors, setAgentConnectors] = useState<AgentConnector[]>([]);
  const [settings, setSettings] = useState<ProviderSettings | null>(null);

  const [maximizedTaskId, setMaximizedTaskId] = useState<string | null>(null);
  const [showConnectors, setShowConnectors] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [input, setInput] = useState('');
  const [routePreview, setRoutePreview] = useState<SingleBoxRouteResult | null>(null);
  const [sending, setSending] = useState(false);
  const [errorToast, setErrorToast] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);

  const notifyError = useCallback((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    setErrorToast(msg);
    window.setTimeout(() => setErrorToast((curr) => (curr === msg ? null : curr)), 4000);
  }, []);

  const ensureTaskSnapshot = useCallback(async (taskId: string) => {
    try {
      const snap = await api.getThread(taskId);
      setTaskSnapshots((prev) => ({ ...prev, [taskId]: snap }));
    } catch {
      // Ignore if deleted
    }
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages.length]);

  useEffect(() => {
    const trimmed = input.trim();
    if (trimmed.length < 3) {
      setRoutePreview(null);
      return;
    }
    const timer = window.setTimeout(() => {
      api
        .classifySingleBox(trimmed)
        .then(setRoutePreview)
        .catch(() => setRoutePreview(null));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [input]);

  useEffect(() => {
    const handleEvent = (event: WsEvent) => {
      switch (event.type) {
        case 'snapshot': {
          const s = event.payload;
          setChatThreadId(s.chatThreadId);
          setChatMessages(s.chatMessages);
          setThreads(s.threads);
          setTaskSnapshots(s.taskSnapshots);
          setImpactAlerts(s.impactAlerts);
          setGates(s.confirmationGates);
          setRules(s.rules);
          setMcpServers(s.mcpServers ?? []);
          setAgentConnectors(s.agentConnectors ?? []);
          setSettings(s.settings);
          break;
        }
        case 'ui.maximize_task':
          setMaximizedTaskId(event.payload.taskId);
          void ensureTaskSnapshot(event.payload.taskId);
          break;
        case 'thread.updated': {
          const t = event.payload;
          if (t.kind === 'chat') break;
          setThreads((prev) => upsertById(prev, t, true));
          setTaskSnapshots((prev) => {
            const existing = prev[t.id];
            if (existing) {
              return { ...prev, [t.id]: { ...existing, thread: t } };
            }
            return {
              ...prev,
              [t.id]: {
                thread: t,
                messages: [],
                checkpoints: [],
                steeringUpdates: [],
                pendingGates: [],
              },
            };
          });
          break;
        }
        case 'thread.deleted': {
          const { threadId } = event.payload;
          setThreads((prev) => prev.filter((t) => t.id !== threadId));
          setTaskSnapshots((prev) => {
            const copy = { ...prev };
            delete copy[threadId];
            return copy;
          });
          setMaximizedTaskId((curr) => (curr === threadId ? null : curr));
          break;
        }
        case 'message.created': {
          const m = event.payload;
          if (m.threadId === chatThreadId || m.threadId === 'main_chat') {
            setChatMessages((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
          } else {
            setTaskSnapshots((prev) => {
              const snap = prev[m.threadId];
              if (!snap) return prev;
              if (snap.messages.some((x) => x.id === m.id)) return prev;
              return { ...prev, [m.threadId]: { ...snap, messages: [...snap.messages, m] } };
            });
          }
          break;
        }
        case 'checkpoint.created': {
          const c = event.payload;
          setTaskSnapshots((prev) => {
            const snap = prev[c.threadId];
            if (!snap) return prev;
            return { ...prev, [c.threadId]: { ...snap, checkpoints: [c, ...snap.checkpoints] } };
          });
          break;
        }
        case 'steering.updated': {
          const st = event.payload;
          setTaskSnapshots((prev) => {
            const snap = prev[st.threadId];
            if (!snap) return prev;
            return {
              ...prev,
              [st.threadId]: { ...snap, steeringUpdates: upsertById(snap.steeringUpdates, st) },
            };
          });
          break;
        }
        case 'impact.created':
          setImpactAlerts((prev) => upsertById(prev, event.payload, true));
          break;
        case 'impact.updated':
          setImpactAlerts((prev) => upsertById(prev, event.payload));
          break;
        case 'gate.created': {
          const g = event.payload;
          setGates((prev) => upsertById(prev, g, true));
          setTaskSnapshots((prev) => {
            const snap = prev[g.threadId];
            if (!snap) return prev;
            return { ...prev, [g.threadId]: { ...snap, pendingGates: upsertById(snap.pendingGates, g, true) } };
          });
          break;
        }
        case 'gate.updated': {
          const g = event.payload;
          setGates((prev) => upsertById(prev, g));
          setTaskSnapshots((prev) => {
            const snap = prev[g.threadId];
            if (!snap) return prev;
            return {
              ...prev,
              [g.threadId]: {
                ...snap,
                pendingGates:
                  g.status === 'pending'
                    ? upsertById(snap.pendingGates, g)
                    : snap.pendingGates.filter((x) => x.id !== g.id),
              },
            };
          });
          break;
        }
        case 'rule.updated':
          setRules(event.payload);
          break;
        case 'connectors.updated':
          setMcpServers(event.payload.mcpServers);
          setAgentConnectors(event.payload.agentConnectors);
          break;
        case 'settings.updated':
          setSettings(event.payload);
          break;
      }
    };

    return connectWs(handleEvent, setConnected);
  }, [chatThreadId]);

  const handleSend = async (customText?: string) => {
    const text = (customText ?? input).trim();
    if (!text) return;
    setSending(true);
    try {
      const res = await api.sendSingleBox(text);
      if (res.createdTask) {
        await ensureTaskSnapshot(res.createdTask.id);
      }
      if (!customText) {
        setInput('');
        setRoutePreview(null);
      }
    } catch (err) {
      notifyError(err);
    } finally {
      setSending(false);
    }
  };

  const pendingGatesCount = gates.filter((g) => g.status === 'pending').length;
  const activeTasksCount = threads.filter((t) => t.status === 'RUNNING' || t.status === 'PAUSING').length;
  const activeConnectorsCount =
    mcpServers.filter((s) => s.status === 'connected').length +
    agentConnectors.filter((c) => c.enabled).length;
  const maximizedSnapshot = maximizedTaskId ? taskSnapshots[maximizedTaskId] ?? null : null;

  return (
    <div className="flex h-screen flex-col bg-slate-950 text-slate-100">
      {/* Minimal ChatGPT-style Header */}
      <header className="flex h-13 shrink-0 items-center justify-between border-b border-slate-800/70 bg-slate-950/90 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600">
            <GitBranch className="h-3.5 w-3.5 text-white" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-slate-100">
            Orchestrator
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              connected
                ? 'bg-emerald-500/15 text-emerald-300'
                : 'bg-rose-500/15 text-rose-300'
            }`}
          >
            {connected ? <Wifi className="h-2.5 w-2.5" /> : <WifiOff className="h-2.5 w-2.5" />}
            {connected ? 'Live' : 'Offline'}
          </span>
          {activeTasksCount > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[10px] text-emerald-300">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
              {activeTasksCount} running
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {settings && (
            <button
              onClick={() => setShowSettings(true)}
              className="hidden items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 hover:text-white sm:inline-flex"
            >
              <Sparkles className="h-3 w-3 text-indigo-400" />
              <span className="font-mono uppercase">{settings.defaultProvider}</span>
            </button>
          )}
          <button
            onClick={() => setShowConnectors(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 transition hover:bg-slate-800 hover:text-white"
            title="MCP Servers, Connector Agents & CLI Hooks"
          >
            <PlugZap className="h-3.5 w-3.5 text-emerald-400" />
            Connectors
            {activeConnectorsCount > 0 && (
              <span className="rounded-full bg-emerald-500/20 px-1.5 text-[10px] font-semibold text-emerald-300">
                {activeConnectorsCount}
              </span>
            )}
          </button>
          <button
            onClick={() => setShowRules(true)}
            className={`relative inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
              pendingGatesCount > 0
                ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                : 'border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800'
            }`}
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            Rules
            {pendingGatesCount > 0 && (
              <span className="rounded-full bg-amber-500 px-1.5 text-[10px] font-bold text-slate-950">
                {pendingGatesCount}
              </span>
            )}
          </button>
          <button
            onClick={() => void api.resetChat().catch(notifyError)}
            className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            title="New chat stream"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
            title="Settings & CLI Hooks"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {errorToast && (
        <div className="shrink-0 bg-rose-900/80 px-4 py-1.5 text-center text-xs text-rose-100">
          {errorToast}
        </div>
      )}

      {/* Single Vertical ChatGPT-Style Conversation Stream */}
      <main className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto max-w-3xl space-y-4">
          {chatMessages.map((msg) => {
            const eventType = msg.metadata?.eventType as string | undefined;

            // Inline TaskFrame bounded by two horizontal lines
            if (eventType === 'task_frame') {
              const taskId = String(msg.metadata?.taskThreadId ?? '');
              const snap = taskSnapshots[taskId];
              if (!snap) return null;
              return (
                <TaskFrame
                  key={msg.id}
                  snapshot={snap}
                  onMaximize={(id) => {
                    setMaximizedTaskId(id);
                    void ensureTaskSnapshot(id);
                  }}
                  onHalt={(id) => void api.haltThread(id).catch(notifyError)}
                  onResume={(id) => void api.resumeThread(id).catch(notifyError)}
                />
              );
            }

            // Polite Check-In appended after assistant reply when a task NEEDS_INPUT
            if (eventType === 'polite_checkin') {
              const taskId = String(msg.metadata?.taskThreadId ?? '');
              const taskTitle = String(msg.metadata?.taskTitle ?? 'Task');
              return (
                <div
                  key={msg.id}
                  className="rounded-2xl border border-amber-500/35 bg-amber-950/25 px-4 py-3 text-sm text-amber-100"
                >
                  <div className="flex items-start gap-2.5">
                    <Bell className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                    <div className="flex-1">
                      <p className="text-[13px] leading-relaxed">{msg.content}</p>
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <button
                          onClick={() => {
                            setMaximizedTaskId(taskId);
                            void ensureTaskSnapshot(taskId);
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-amber-400"
                        >
                          <Maximize2 className="h-3.5 w-3.5" />
                          See "{taskTitle}" Now
                        </button>
                        <button
                          onClick={() => void api.haltThread(taskId, 'User deferred at polite check-in').catch(notifyError)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
                        >
                          <Pause className="h-3.5 w-3.5" />
                          Halt for Now
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            }

            // Brief one-line completion note appended after next reply
            if (eventType === 'completion_note') {
              const taskId = String(msg.metadata?.taskThreadId ?? '');
              return (
                <div
                  key={msg.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-indigo-500/30 bg-indigo-950/25 px-3.5 py-2 text-xs text-indigo-200"
                >
                  <span className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-indigo-400" />
                    {msg.content}
                  </span>
                  <button
                    onClick={() => {
                      setMaximizedTaskId(taskId);
                      void ensureTaskSnapshot(taskId);
                    }}
                    className="shrink-0 text-[11px] font-medium text-indigo-300 underline hover:text-indigo-200"
                  >
                    Inspect ⤢
                  </button>
                </div>
              );
            }

            // Mid-task steering confirmation card
            if (eventType === 'steering_confirm') {
              const alertId = String(msg.metadata?.impactAlertId ?? '');
              const alert = impactAlerts.find((a) => a.id === alertId);
              const resolved = alert && alert.status !== 'open';
              return (
                <div
                  key={msg.id}
                  className="rounded-2xl border border-violet-500/35 bg-violet-950/25 px-4 py-3 text-sm text-slate-100"
                >
                  <div className="flex items-start gap-2.5">
                    <Compass className="mt-0.5 h-4 w-4 shrink-0 text-violet-400" />
                    <div className="flex-1">
                      <p className="text-[13px] leading-relaxed">{msg.content}</p>
                      {!resolved ? (
                        <div className="mt-2.5 flex flex-wrap gap-2">
                          <button
                            onClick={() => void api.resolveImpact(alertId, 'pause_and_apply').catch(notifyError)}
                            className="rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-500"
                          >
                            Pause & Apply
                          </button>
                          <button
                            onClick={() => void api.resolveImpact(alertId, 'queue').catch(notifyError)}
                            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                          >
                            Queue for Safe-Point
                          </button>
                          <button
                            onClick={() => void api.resolveImpact(alertId, 'ignore').catch(notifyError)}
                            className="rounded-lg px-2.5 py-1.5 text-xs text-slate-400 hover:text-slate-200"
                          >
                            Ignore
                          </button>
                        </div>
                      ) : (
                        <div className="mt-1.5 font-mono text-[11px] uppercase text-violet-300">
                          Status: {alert.status}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            }

            // Standard ChatGPT-style user / assistant bubbles
            const isUser = msg.role === 'user';
            return (
              <div key={msg.id} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={
                    isUser
                      ? 'max-w-[82%] rounded-3xl bg-slate-800 px-4 py-2.5 text-sm leading-relaxed text-slate-100 whitespace-pre-wrap'
                      : 'w-full text-sm leading-7 text-slate-200 whitespace-pre-wrap'
                  }
                >
                  {msg.content}
                </div>
              </div>
            );
          })}

          <div ref={chatEndRef} />
        </div>
      </main>

      {/* Single Unified Input Box */}
      <footer className="shrink-0 bg-slate-950 px-4 pb-4 pt-2">
        <div className="mx-auto max-w-3xl">
          {routePreview && (
            <div className="mb-1.5 flex items-center gap-2 px-1 text-[11px]">
              <span className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${INTENT_CHIP[routePreview.intent].style}`}>
                {INTENT_CHIP[routePreview.intent].label}
              </span>
              <span className="truncate text-slate-500">{routePreview.reason}</span>
            </div>
          )}

          <div className="flex items-end gap-2 rounded-3xl border border-slate-700/80 bg-slate-900/90 px-4 py-2.5 shadow-xl focus-within:border-indigo-500/70">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              rows={1}
              placeholder="Message Orchestrator... (assign a task, ask a side question, or reply to a check-in)"
              className="max-h-36 flex-1 resize-none bg-transparent py-1 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            <button
              disabled={sending || !input.trim()}
              onClick={() => void handleSend()}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-950 transition hover:bg-white disabled:bg-slate-700 disabled:text-slate-400"
              title="Send"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-2 flex flex-wrap justify-center gap-2 text-[11px] text-slate-500">
            <button
              onClick={() => setInput('Implement user authentication middleware')}
              className="rounded-full border border-slate-800 px-2.5 py-0.5 transition hover:border-slate-600 hover:text-slate-300"
            >
              Try: Start Auth Task
            </button>
            <button
              onClick={() => setInput('What are the pros and cons of JWT vs sessions?')}
              className="rounded-full border border-slate-800 px-2.5 py-0.5 transition hover:border-slate-600 hover:text-slate-300"
            >
              Try: Side Question
            </button>
            <button
              onClick={() => setInput('Halt for now')}
              className="rounded-full border border-slate-800 px-2.5 py-0.5 transition hover:border-slate-600 hover:text-slate-300"
            >
              Try: Halt for Now
            </button>
            <button
              onClick={() => setInput('Continue the task')}
              className="rounded-full border border-slate-800 px-2.5 py-0.5 transition hover:border-slate-600 hover:text-slate-300"
            >
              Try: Continue the Task
            </button>
          </div>
        </div>
      </footer>

      {maximizedSnapshot && (
        <MaximizeModal
          snapshot={maximizedSnapshot}
          onClose={() => setMaximizedTaskId(null)}
          onHalt={async (id) => {
            await api.haltThread(id).catch(notifyError);
          }}
          onResume={async (id) => {
            await api.resumeThread(id).catch(notifyError);
          }}
          onSteer={async (id, content, mode: SteeringApplyMode) => {
            await api.steerThread(id, content, mode).catch(notifyError);
          }}
          onSendMessage={async (id, content) => {
            await api.sendMessage(id, content).catch(notifyError);
          }}
          onCancelSteering={async (sid) => {
            await api.cancelSteering(sid).catch(notifyError);
          }}
          onDelete={async (id) => {
            await api.deleteThread(id).catch(notifyError);
          }}
          onResolveGate={async (gateId, decision, tweakedArgs, note) => {
            await api.resolveGate(gateId, decision, tweakedArgs, note);
          }}
        />
      )}

      {showConnectors && (
        <ConnectorsModal
          mcpServers={mcpServers}
          agentConnectors={agentConnectors}
          threads={threads}
          onClose={() => setShowConnectors(false)}
        />
      )}

      {showRules && (
        <RulesModal
          rules={rules}
          gates={gates}
          threads={threads}
          onClose={() => setShowRules(false)}
          onResolveGate={async (gateId, decision, tweakedArgs, note) => {
            await api.resolveGate(gateId, decision, tweakedArgs, note);
          }}
        />
      )}

      {showSettings && settings && (
        <SettingsModal settings={settings} onClose={() => setShowSettings(false)} />
      )}
    </div>
  );
}
