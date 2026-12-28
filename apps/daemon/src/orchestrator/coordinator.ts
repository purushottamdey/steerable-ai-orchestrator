import type { OrchestratorDB } from '../db.js';
import type { EventBus } from '../events.js';
import type { ImpactAlert, Message, Thread } from '../types.js';

const DECISION_SIGNALS: Array<{
  pattern: RegExp;
  label: string;
  extractDirective: (text: string) => string;
}> = [
  {
    pattern: /switch(?:ing)?\s+from\s+([^\n.,;]+?)\s+to\s+([^\n.,;]+)/i,
    label: 'Architecture switch detected',
    extractDirective: (text) => {
      const m = text.match(/switch(?:ing)?\s+from\s+([^\n.,;]+?)\s+to\s+([^\n.,;]+)/i);
      return m ? `Switch from ${m[1].trim()} to ${m[2].trim()}.` : text.slice(0, 180);
    },
  },
  {
    pattern: /ask me before\s+(editing|modifying|touching|running|pushing)\s+([^\n.,;]+)/i,
    label: 'Human confirmation rule requested',
    extractDirective: (text) => {
      const m = text.match(/ask me before\s+(editing|modifying|touching|running|pushing)\s+([^\n.,;]+)/i);
      return m ? `Ask me before ${m[1].trim()} ${m[2].trim()}.` : text.slice(0, 180);
    },
  },
  {
    pattern: /\b(use\s+jwt|use\s+redis|use\s+postgres|use\s+sqlite|use\s+oauth|don'?t\s+modify|do\s+not\s+modify|must\s+use|instead\s+use)\b/i,
    label: 'Implementation directive detected',
    extractDirective: (text) => {
      const sentence = text.split(/(?<=[.!?])\s+/).find((s) =>
        /\b(use\s+jwt|use\s+redis|use\s+postgres|use\s+sqlite|use\s+oauth|don'?t\s+modify|do\s+not\s+modify|must\s+use|instead\s+use)\b/i.test(s)
      );
      return (sentence ?? text).replace(/\*\*/g, '').trim().slice(0, 200);
    },
  },
];

function extractKeywords(text: string): Set<string> {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'about', 'task', 'main', 'fork', 'thread',
    'will', 'should', 'would', 'could', 'have', 'been', 'they', 'them', 'then', 'when', 'what', 'which', 'build',
  ]);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .split(' ')
    .filter((w) => w.length >= 3 && !stop.has(w));
  return new Set(tokens);
}

/**
 * Background Cross-Thread Impact Coordinator.
 * Monitors side/forked/fresh threads for conclusions that affect active tasks.
 */
export class ImpactCoordinator {
  constructor(
    private readonly db: OrchestratorDB,
    private readonly bus: EventBus
  ) {}

  async inspectTurn(sourceThread: Thread, assistantMessage: Message): Promise<ImpactAlert[]> {
    // Only inspect non-main side discussions / forks for impact against other threads
    if (sourceThread.kind === 'main') return [];

    const messages = this.db.listMessages(sourceThread.id);
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const combinedText = `${lastUserMsg}\n${assistantMessage.content}`;

    const matchedSignal = DECISION_SIGNALS.find((sig) => sig.pattern.test(combinedText));
    if (!matchedSignal) return [];

    const directive = matchedSignal.extractDirective(combinedText);
    const candidateTargets = this.db.listThreads().filter(
      (t) =>
        t.id !== sourceThread.id &&
        t.kind !== 'fresh' &&
        (t.status === 'RUNNING' ||
          t.status === 'PAUSING' ||
          t.status === 'PAUSED' ||
          t.status === 'WAITING_CONFIRMATION' ||
          t.kind === 'main')
    );

    const existingOpen = this.db.listImpactAlerts().filter((a) => a.status === 'open');
    const sourceKeywords = extractKeywords(combinedText);
    const created: ImpactAlert[] = [];

    for (const target of candidateTargets) {
      // Avoid spamming duplicate open alerts with the same directive
      const duplicate = existingOpen.some(
        (a) =>
          a.targetThreadId === target.id &&
          a.sourceThreadId === sourceThread.id &&
          a.directive.toLowerCase() === directive.toLowerCase()
      );
      if (duplicate) continue;

      const isLineageParent = sourceThread.parentThreadId === target.id;
      const targetKeywords = extractKeywords(`${target.title} ${target.goal}`);
      const overlap = [...sourceKeywords].filter((kw) => targetKeywords.has(kw));
      const strongRule = /ask me before|switch(?:ing)?\s+from|use\s+jwt|don'?t\s+modify|do\s+not\s+modify/i.test(directive);

      if (!isLineageParent && overlap.length === 0 && !strongRule) continue;

      const confidence = isLineageParent ? 0.92 : overlap.length > 0 ? 0.84 : 0.72;
      const alert = this.db.createImpactAlert({
        sourceThreadId: sourceThread.id,
        targetThreadId: target.id,
        summary: `${matchedSignal.label} in "${sourceThread.title}"`,
        directive,
        reason: isLineageParent
          ? `Forked thread reached a decision relevant to parent task "${target.title}".`
          : overlap.length > 0
            ? `Shared context (${overlap.slice(0, 4).join(', ')}) with "${target.title}".`
            : `Cross-thread rule/directive may affect active task "${target.title}".`,
        confidence,
      });
      this.bus.publish({ type: 'impact.created', payload: alert });
      created.push(alert);
    }

    return created;
  }
}
