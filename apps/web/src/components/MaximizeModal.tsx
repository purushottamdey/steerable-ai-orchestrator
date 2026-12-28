import { useState } from 'react';
import { Bookmark, Compass, Minimize2, Pause, Play, Send, Trash2, Wrench, X } from 'lucide-react';
import type { SteeringApplyMode, ThreadSnapshot } from '../types';
import { GateCard } from './GateCard';
import { displayStatusLabel } from './TaskFrame';

interface MaximizeModalProps {
  snapshot: ThreadSnapshot;
  onClose: () => void;
  onHalt: (taskId: string) => Promise<void>;
  onResume: (taskId: string) => Promise<void>;
  onSteer: (taskId: string, content: string, mode: SteeringApplyMode) => Promise<void>;
  onSendMessage: (taskId: string, content: string) => Promise<void>;
  onCancelSteering: (steeringId: string) => Promise<void>;
  onDelete: (taskId: string) => Promise<void>;
  onResolveGate: (gateId: string, decision: 'approve' | 'reject' | 'tweak', tweakedArgs?: Record<string, unknown>, note?: string) => Promise<void>;
}

export function MaximizeModal({
  snapshot,
  onClose,
  onHalt,
  onResume,
  onSteer,
  onSendMessage,
  onCancelSteering,
  onDelete,
  onResolveGate,
}: MaximizeModalProps) {
  const { thread, messages, checkpoints, steeringUpdates, pendingGates } = snapshot;
  const [input, setInput] = useState('');
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  const [busy, setBusy] = useState(false);

  const badge = displayStatusLabel(thread.status);
  const isRunning = thread.status === 'RUNNING' || thread.status === 'PAUSING';
  const isPaused = thread.status === 'HALTED_BY_USER' || thread.status === 'PAUSED' || thread.status === 'FAILED';
  const pendingSteering = steeringUpdates.filter((s) => s.status === 'pending');

  const submit = async (mode: 'message' | SteeringApplyMode) => {
    const text = input.trim();
    if (!text) return;
    setBusy(true);
    try {
      if (mode === 'message') await onSendMessage(thread.id, text);
      else await onSteer(thread.id, text, mode);
      setInput('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 backdrop-blur-md sm:p-6">
      <div className="flex h-full max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-950 shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/90 px-4 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className={`h-2.5 w-2.5 rounded-full ${badge.dot}`} />
              <h2 className="truncate text-sm font-semibold text-white">{thread.title}</h2>
              <span className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${badge.style}`}>
                {badge.label}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Step {thread.stepIndex} · {thread.provider}/{thread.model}
              {thread.activeToolName ? ` · executing ${thread.activeToolName}...` : ''}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isRunning && (
              <button
                onClick={() => void onHalt(thread.id)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
              >
                <Pause className="h-3.5 w-3.5" />
                Halt
              </button>
            )}
            {isPaused && (
              <button
                onClick={() => void onResume(thread.id)}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
              >
                <Play className="h-3.5 w-3.5" />
                Resume
              </button>
            )}
            <button
              onClick={() => setShowCheckpoints((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                showCheckpoints
                  ? 'border-sky-500/50 bg-sky-500/15 text-sky-200'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Bookmark className="h-3.5 w-3.5" />
              {checkpoints.length}
            </button>
            <button
              onClick={() => {
                void onDelete(thread.id);
                onClose();
              }}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
              title="Delete task"
            >
              <Trash2 className="h-4 w-4" />
            </button>
            <button
              onClick={onClose}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
              title="Minimize back to main chat"
            >
              <Minimize2 className="h-3.5 w-3.5" />
              Minimize
            </button>
          </div>
        </div>

        {/* Checkpoints drawer */}
        {showCheckpoints && (
          <div className="max-h-40 shrink-0 overflow-y-auto border-b border-slate-800 bg-slate-900/60 px-4 py-2.5">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-sky-300">
              SQLite Checkpoints
            </div>
            {checkpoints.length === 0 ? (
              <p className="text-xs text-slate-500">No checkpoints recorded yet.</p>
            ) : (
              <div className="space-y-1 font-mono text-[11px]">
                {checkpoints.map((c) => (
                  <div key={c.id} className="flex items-center justify-between rounded bg-slate-950 px-2.5 py-1">
                    <span className="text-sky-200">{c.id}</span>
                    <span className="text-slate-400">step {c.stepIndex} · {c.messageCount} msgs · {c.reason}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Pending steering queue */}
        {pendingSteering.length > 0 && (
          <div className="shrink-0 space-y-1 border-b border-violet-500/30 bg-violet-950/25 px-4 py-2">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-violet-300">
              Queued Safe-Point Directives
            </div>
            {pendingSteering.map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-2 rounded bg-slate-950/80 px-2.5 py-1 text-xs text-violet-100">
                <span className="flex items-center gap-1.5 truncate">
                  <Compass className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                  <span className="truncate">{s.content}</span>
                </span>
                <button onClick={() => void onCancelSteering(s.id)} className="text-slate-400 hover:text-rose-300">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Full log body */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {pendingGates.map((gate) => (
            <GateCard key={gate.id} gate={gate} threadTitle={thread.title} onResolve={onResolveGate} />
          ))}

          {messages.map((m) => {
            if (m.role === 'tool') {
              const ok = m.metadata?.ok !== false;
              return (
                <div key={m.id} className={`rounded-xl border p-3 font-mono text-xs ${ok ? 'border-slate-800 bg-slate-900/70' : 'border-rose-500/40 bg-rose-950/20'}`}>
                  <div className="mb-1.5 flex items-center justify-between text-[11px]">
                    <span className="flex items-center gap-1.5 font-semibold text-emerald-300">
                      <Wrench className="h-3.5 w-3.5" />
                      {m.toolName ?? 'tool'}
                    </span>
                    <span className={ok ? 'text-emerald-400' : 'text-rose-400'}>
                      {ok ? 'tool_result OK' : 'ERROR'}
                      {typeof m.metadata?.durationMs === 'number' ? ` · ${m.metadata.durationMs}ms` : ''}
                    </span>
                  </div>
                  <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-950 p-2.5 text-[11px] text-slate-300">
                    {m.content}
                  </pre>
                </div>
              );
            }

            if (m.role === 'steering') {
              return (
                <div key={m.id} className="rounded-xl border border-violet-500/40 bg-violet-500/10 p-3">
                  <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-violet-300">
                    <Compass className="h-3 w-3" />
                    Steering Directive Injected at Safe-Point
                  </div>
                  <p className="text-xs text-violet-100 whitespace-pre-wrap">{m.content}</p>
                </div>
              );
            }

            if (m.role === 'event') {
              return (
                <div key={m.id} className="text-center text-[11px] text-slate-400">
                  <span className="inline-block rounded-full border border-slate-800 bg-slate-900 px-3 py-1">
                    {m.content}
                  </span>
                </div>
              );
            }

            const isUser = m.role === 'user';
            return (
              <div key={m.id} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-xs leading-relaxed whitespace-pre-wrap ${
                    isUser
                      ? 'bg-indigo-600 text-white'
                      : 'border border-slate-800 bg-slate-900 text-slate-100'
                  }`}
                >
                  {m.content}
                </div>
              </div>
            );
          })}
        </div>

        {/* Direct Task Composer */}
        <div className="shrink-0 border-t border-slate-800 bg-slate-900/70 p-3">
          <div className="flex gap-2">
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submit(isRunning ? 'pause_and_apply' : 'message');
                }
              }}
              placeholder={
                isRunning
                  ? 'Steer this task directly (safe-point tool boundary)...'
                  : 'Send a follow-up instruction directly to this task...'
              }
              className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
            {isRunning ? (
              <>
                <button
                  disabled={busy || !input.trim()}
                  onClick={() => void submit('pause_and_apply')}
                  className="rounded-xl bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-40"
                >
                  Pause & Apply
                </button>
                <button
                  disabled={busy || !input.trim()}
                  onClick={() => void submit('queue')}
                  className="rounded-xl border border-violet-500/50 bg-violet-500/15 px-3 py-2 text-xs font-medium text-violet-200 hover:bg-violet-500/25 disabled:opacity-40"
                >
                  Queue
                </button>
              </>
            ) : (
              <button
                disabled={busy || !input.trim()}
                onClick={() => void submit('message')}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" />
                Send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
