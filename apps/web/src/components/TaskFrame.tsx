import { Maximize2, Pause, Play, Wrench } from 'lucide-react';
import type { ThreadSnapshot, ThreadStatus } from '../types';

interface TaskFrameProps {
  snapshot: ThreadSnapshot;
  onMaximize: (taskId: string) => void;
  onHalt: (taskId: string) => void;
  onResume: (taskId: string) => void;
}

export function displayStatusLabel(status: ThreadStatus): { label: string; style: string; dot: string } {
  switch (status) {
    case 'RUNNING':
    case 'PAUSING':
      return {
        label: status === 'PAUSING' ? 'PAUSING…' : 'RUNNING',
        style: 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30',
        dot: 'bg-emerald-400 animate-pulse',
      };
    case 'WAITING_CONFIRMATION':
    case 'NEEDS_INPUT':
      return {
        label: 'NEEDS_INPUT',
        style: 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/40',
        dot: 'bg-amber-400 animate-pulse',
      };
    case 'HALTED_BY_USER':
    case 'PAUSED':
      return {
        label: status === 'HALTED_BY_USER' ? 'HALTED_BY_USER' : 'PAUSED',
        style: 'bg-slate-500/20 text-slate-300 ring-1 ring-slate-500/30',
        dot: 'bg-slate-400',
      };
    case 'COMPLETED':
      return {
        label: 'COMPLETED',
        style: 'bg-indigo-500/15 text-indigo-300 ring-1 ring-indigo-500/30',
        dot: 'bg-indigo-400',
      };
    case 'FAILED':
      return {
        label: 'FAILED',
        style: 'bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30',
        dot: 'bg-rose-400',
      };
    default:
      return {
        label: 'IDLE',
        style: 'bg-slate-500/15 text-slate-400',
        dot: 'bg-slate-500',
      };
  }
}

/**
 * Inline Task Frame bounded by two horizontal divider lines inside the single chat stream.
 */
export function TaskFrame({ snapshot, onMaximize, onHalt, onResume }: TaskFrameProps) {
  const { thread, messages, pendingGates, steeringUpdates } = snapshot;
  const badge = displayStatusLabel(thread.status);
  const recentLines = messages
    .filter((m) => m.role === 'assistant' || m.role === 'tool' || m.role === 'steering' || m.role === 'event')
    .slice(-3);

  const isRunning = thread.status === 'RUNNING' || thread.status === 'PAUSING';
  const isPaused = thread.status === 'HALTED_BY_USER' || thread.status === 'PAUSED' || thread.status === 'FAILED';
  const pendingSteeringCount = steeringUpdates.filter((s) => s.status === 'pending').length;

  return (
    <div className="my-5">
      {/* Top Horizontal Divider Line */}
      <div className="h-px w-full bg-gradient-to-r from-transparent via-slate-600/80 to-transparent" />

      <div className="bg-slate-900/55 px-4 py-3 backdrop-blur-sm">
        {/* Compact Frame Header */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className={`h-2 w-2 shrink-0 rounded-full ${badge.dot}`} />
            <span className="truncate text-xs font-semibold text-slate-100">{thread.title}</span>
            <span className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${badge.style}`}>
              {badge.label}
            </span>
            {pendingSteeringCount > 0 && (
              <span className="rounded-full bg-violet-500/20 px-2 py-0.5 font-mono text-[10px] text-violet-300">
                {pendingSteeringCount} queued
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isRunning && (
              <button
                onClick={() => onHalt(thread.id)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/80 px-2 py-1 text-[11px] text-slate-200 transition hover:bg-slate-700"
                title="Halt safely at next tool boundary"
              >
                <Pause className="h-3 w-3" />
                Halt
              </button>
            )}
            {isPaused && (
              <button
                onClick={() => onResume(thread.id)}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white transition hover:bg-emerald-500"
              >
                <Play className="h-3 w-3" />
                Resume
              </button>
            )}
            <button
              onClick={() => onMaximize(thread.id)}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-indigo-500/60 hover:bg-indigo-500/15 hover:text-indigo-200"
              title="Maximize task frame"
            >
              <Maximize2 className="h-3 w-3" />
              Maximize
            </button>
          </div>
        </div>

        {/* Live Progress Viewport */}
        <div className="mt-2.5 space-y-1.5 rounded-lg border border-slate-800/90 bg-slate-950/75 px-3 py-2 font-mono text-[11px]">
          <div className="flex items-center justify-between text-[10px] text-slate-400">
            <span>Step {thread.stepIndex} · {thread.provider}/{thread.model}</span>
            {thread.activeToolName && (
              <span className="flex items-center gap-1 text-emerald-300">
                <Wrench className="h-2.5 w-2.5" />
                executing {thread.activeToolName}...
              </span>
            )}
          </div>

          {recentLines.length === 0 ? (
            <div className="text-slate-500">Initializing background worker...</div>
          ) : (
            <div className="space-y-1">
              {recentLines.map((m) => (
                <div key={m.id} className="flex items-start gap-2 text-slate-300">
                  <span
                    className={`mt-0.5 shrink-0 text-[9px] uppercase ${
                      m.role === 'tool'
                        ? 'text-emerald-400'
                        : m.role === 'steering'
                          ? 'text-violet-400'
                          : m.role === 'event'
                            ? 'text-amber-400'
                            : 'text-indigo-400'
                    }`}
                  >
                    {m.role === 'tool' ? m.toolName ?? 'tool' : m.role}
                  </span>
                  <span className="line-clamp-1 flex-1 text-slate-300/95">
                    {m.content.replace(/\s+/g, ' ')}
                  </span>
                </div>
              ))}
            </div>
          )}

          {pendingGates.length > 0 && (
            <button
              onClick={() => onMaximize(thread.id)}
              className="mt-1 flex w-full items-center justify-between rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-left text-[11px] font-sans text-amber-200 transition hover:bg-amber-500/20"
            >
              <span>Waiting for input: <strong>{pendingGates[0].ruleName}</strong></span>
              <span className="text-[10px] underline">Open & Review ⤢</span>
            </button>
          )}
        </div>
      </div>

      {/* Bottom Horizontal Divider Line */}
      <div className="h-px w-full bg-gradient-to-r from-transparent via-slate-600/80 to-transparent" />
    </div>
  );
}
