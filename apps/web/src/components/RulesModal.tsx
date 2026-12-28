import { useState } from 'react';
import { Plus, ShieldAlert, Trash2, X } from 'lucide-react';
import { api } from '../api';
import type { ConfirmationGate, ConfirmationRule, Thread } from '../types';
import { GateCard } from './GateCard';

interface RulesModalProps {
  rules: ConfirmationRule[];
  gates: ConfirmationGate[];
  threads: Thread[];
  onClose: () => void;
  onResolveGate: (gateId: string, decision: 'approve' | 'reject' | 'tweak', tweakedArgs?: Record<string, unknown>, note?: string) => Promise<void>;
}

export function RulesModal({ rules, gates, threads, onClose, onResolveGate }: RulesModalProps) {
  const [name, setName] = useState('');
  const [toolPattern, setToolPattern] = useState('^(write_file|edit_file|run_command)$');
  const [argPattern, setArgPattern] = useState('');
  const [threadId, setThreadId] = useState('');

  const pendingGates = gates.filter((g) => g.status === 'pending');
  const byId = new Map(threads.map((t) => [t.id, t]));

  const addRule = async () => {
    if (!name.trim() || !toolPattern.trim() || !argPattern.trim()) return;
    await api.createRule({
      name: name.trim(),
      toolPattern: toolPattern.trim(),
      argPattern: argPattern.trim(),
      threadId: threadId || null,
    });
    setName('');
    setArgPattern('');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-white">Confirmation Gates & Rules</h3>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {pendingGates.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-rose-300">
                Pending Human Approvals ({pendingGates.length})
              </h4>
              {pendingGates.map((g) => (
                <GateCard
                  key={g.id}
                  gate={g}
                  threadTitle={byId.get(g.threadId)?.title}
                  onResolve={onResolveGate}
                />
              ))}
            </div>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              Active Rules
            </h4>
            {rules.map((r) => (
              <div
                key={r.id}
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-slate-100">{r.name}</span>
                    {r.isBuiltin && (
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] text-slate-400">
                        built-in
                      </span>
                    )}
                    {r.threadId && (
                      <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[9px] text-indigo-300">
                        {byId.get(r.threadId)?.title ?? 'scoped'}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                    tool:/{r.toolPattern}/ · args:/{r.argPattern}/
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={r.enabled}
                    onChange={(e) => void api.toggleRule(r.id, e.target.checked)}
                    className="h-4 w-4 accent-indigo-500"
                  />
                  {!r.isBuiltin && (
                    <button
                      onClick={() => void api.deleteRule(r.id)}
                      className="text-slate-500 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
            <h4 className="mb-2 text-xs font-semibold text-slate-200">Add Custom Rule</h4>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Rule name (e.g. Confirm DB migrations)"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
              />
              <input
                value={argPattern}
                onChange={(e) => setArgPattern(e.target.value)}
                placeholder="Arg regex (e.g. migration|schema\.sql)"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-100"
              />
              <input
                value={toolPattern}
                onChange={(e) => setToolPattern(e.target.value)}
                placeholder="Tool regex"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-100"
              />
              <select
                value={threadId}
                onChange={(e) => setThreadId(e.target.value)}
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
              >
                <option value="">All threads (global)</option>
                {threads.map((t) => (
                  <option key={t.id} value={t.id}>
                    Only: {t.title}
                  </option>
                ))}
              </select>
            </div>
            <button
              onClick={() => void addRule()}
              className="mt-2.5 inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Rule
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
