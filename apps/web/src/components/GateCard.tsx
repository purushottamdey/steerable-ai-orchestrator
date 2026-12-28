import { useState } from 'react';
import { Check, Edit3, ShieldAlert, X } from 'lucide-react';
import type { ConfirmationGate } from '../types';

interface GateCardProps {
  gate: ConfirmationGate;
  threadTitle?: string;
  onResolve: (gateId: string, decision: 'approve' | 'reject' | 'tweak', tweakedArgs?: Record<string, unknown>, note?: string) => Promise<void>;
}

export function GateCard({ gate, threadTitle, onResolve }: GateCardProps) {
  const [tweaking, setTweaking] = useState(false);
  const [argsText, setArgsText] = useState(() => JSON.stringify(gate.args, null, 2));
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handle = async (decision: 'approve' | 'reject' | 'tweak') => {
    setError('');
    let parsed: Record<string, unknown> | undefined;
    if (decision === 'tweak') {
      try {
        parsed = JSON.parse(argsText) as Record<string, unknown>;
      } catch {
        setError('Tweaked arguments must be valid JSON.');
        return;
      }
    }
    setBusy(true);
    try {
      await onResolve(gate.id, decision, parsed, note.trim() || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-rose-500/50 bg-rose-950/30 p-3 shadow-lg shadow-rose-950/30">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-rose-400" />
          <div>
            <div className="text-xs font-semibold text-rose-200">
              WAITING_CONFIRMATION — {gate.ruleName}
            </div>
            <div className="text-[11px] text-rose-300/80">
              {threadTitle ? `${threadTitle} · ` : ''}Tool: <code className="font-mono text-rose-100">{gate.toolName}</code>
            </div>
          </div>
        </div>
      </div>

      {!tweaking ? (
        <pre className="mt-2 max-h-40 overflow-auto rounded-lg border border-slate-800 bg-slate-950/80 p-2 font-mono text-[11px] text-slate-200">
          {JSON.stringify(gate.args, null, 2)}
        </pre>
      ) : (
        <textarea
          value={argsText}
          onChange={(e) => setArgsText(e.target.value)}
          rows={5}
          className="mt-2 w-full rounded-lg border border-amber-500/50 bg-slate-950 p-2 font-mono text-[11px] text-amber-100 focus:outline-none"
        />
      )}

      <input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Optional note for audit log or rejection guidance..."
        className="mt-2 w-full rounded-md border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:border-slate-600 focus:outline-none"
      />

      {error && <p className="mt-1.5 text-[11px] text-rose-300">{error}</p>}

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button
          disabled={busy}
          onClick={() => handle(tweaking ? 'tweak' : 'approve')}
          className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
        >
          <Check className="h-3.5 w-3.5" />
          {tweaking ? 'Save Tweak & Run' : 'Approve'}
        </button>
        <button
          disabled={busy}
          onClick={() => setTweaking((v) => !v)}
          className="inline-flex items-center gap-1 rounded-md border border-amber-500/50 bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-200 transition hover:bg-amber-500/25"
        >
          <Edit3 className="h-3.5 w-3.5" />
          {tweaking ? 'Cancel Tweak' : 'Tweak Args'}
        </button>
        <button
          disabled={busy}
          onClick={() => handle('reject')}
          className="inline-flex items-center gap-1 rounded-md bg-rose-600/80 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-rose-500 disabled:opacity-50"
        >
          <X className="h-3.5 w-3.5" />
          Reject
        </button>
      </div>
    </div>
  );
}
