import type { DaemonConfig } from '../config.js';
import type { RouteResult, Thread } from '../types.js';

const FRESH_PATTERNS = [
  /\bunrelated\b/i,
  /\bquick question\b/i,
  /\bcolleague\b|\bteammate\b|\bfriend\b/i,
  /\bpersonal\b|\brecipe\b|\bweather\b|\bemail\b|\bbirthday\b/i,
  /\bseparate topic\b|\bnew thread\b|\bdifferent topic\b/i,
  /\bby the way\b.*\bhow do i\b/i,
];

const FORK_PATTERNS = [
  /\bshould we\b|\bshould i\b|\bwhat if\b|\bpros and cons\b|\bcompare\b|\bvs\b|\bversus\b/i,
  /\bside question\b|\bquick check\b|\bwithout changing\b|\bjust wondering\b|\bexplain why\b/i,
  /\bbetter option\b|\btrade-?offs?\b|\balternative\b/i,
];

const CONTINUE_PATTERNS = [
  /^(yes|yep|ok|okay|sure|go ahead|continue|proceed|resume|looks good|do it|apply)/i,
  /\bnow (also|fix|add|update|run|test|write)\b/i,
  /\binstead\b|\bactually\b|\bswitch\b|\buse jwt\b|\buse sessions\b|\bkeep going\b/i,
];

function summarizeTitle(prompt: string, prefix = ''): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  const base = clean.length > 42 ? `${clean.slice(0, 39)}...` : clean;
  return prefix ? `${prefix}: ${base}`.slice(0, 56) : base || 'New Thread';
}

export class IntentRouter {
  constructor(private readonly config: DaemonConfig) {}

  async route(input: {
    prompt: string;
    activeThread: Thread | null;
    threads: Thread[];
  }): Promise<RouteResult> {
    const prompt = input.prompt.trim();
    const { activeThread, threads } = input;

    // Optional fast-LLM routing when configured and explicitly enabled or keys present
    if (this.config.settings.routerProvider !== 'heuristic') {
      const llmResult = await this.tryFastLlmRoute(prompt, activeThread, threads);
      if (llmResult) return llmResult;
    }

    return this.heuristicRoute(prompt, activeThread, threads);
  }

  private heuristicRoute(prompt: string, activeThread: Thread | null, threads: Thread[]): RouteResult {
    const primaryThread =
      activeThread ??
      threads.find((t) => t.kind === 'main' && (t.status === 'RUNNING' || t.status === 'PAUSED' || t.status === 'WAITING_CONFIRMATION')) ??
      threads.find((t) => t.kind === 'main') ??
      null;

    if (!primaryThread) {
      return {
        decision: 'NEW',
        targetThreadId: null,
        confidence: 0.95,
        reason: 'No active task exists yet; starting a new main thread.',
        suggestedTitle: summarizeTitle(prompt),
      };
    }

    if (FRESH_PATTERNS.some((re) => re.test(prompt))) {
      return {
        decision: 'NEW',
        targetThreadId: null,
        confidence: 0.86,
        reason: 'Detected an unrelated or standalone question; isolating in a fresh thread with zero task context.',
        suggestedTitle: summarizeTitle(prompt, 'Fresh'),
      };
    }

    const isTaskBusy =
      primaryThread.status === 'RUNNING' ||
      primaryThread.status === 'PAUSING' ||
      primaryThread.status === 'WAITING_CONFIRMATION';

    if (FORK_PATTERNS.some((re) => re.test(prompt)) || (isTaskBusy && prompt.endsWith('?'))) {
      return {
        decision: 'FORK',
        targetThreadId: primaryThread.id,
        confidence: 0.82,
        reason: isTaskBusy
          ? `"${primaryThread.title}" is active; forking context keeps its window clean while answering your side question.`
          : 'Looks like an exploratory comparison/side question; forking preserves the main thread focus.',
        suggestedTitle: summarizeTitle(prompt, 'Fork'),
      };
    }

    if (CONTINUE_PATTERNS.some((re) => re.test(prompt))) {
      return {
        decision: 'CONTINUE',
        targetThreadId: primaryThread.id,
        confidence: 0.84,
        reason: `Reads as a direct follow-up or steering instruction for "${primaryThread.title}".`,
        suggestedTitle: primaryThread.title,
      };
    }

    return {
      decision: isTaskBusy ? 'FORK' : 'CONTINUE',
      targetThreadId: primaryThread.id,
      confidence: 0.62,
      reason: isTaskBusy
        ? `Main task "${primaryThread.title}" is currently ${primaryThread.status}; defaulting to Fork so it is not disrupted.`
        : `Continuing active thread "${primaryThread.title}".`,
      suggestedTitle: isTaskBusy ? summarizeTitle(prompt, 'Fork') : primaryThread.title,
    };
  }

  private async tryFastLlmRoute(
    prompt: string,
    activeThread: Thread | null,
    threads: Thread[]
  ): Promise<RouteResult | null> {
    const mode = this.config.settings.routerProvider;
    const useGemini = (mode === 'gemini' || mode === 'auto') && Boolean(this.config.secrets.geminiApiKey);
    const useOpenAI = !useGemini && (mode === 'openai' || mode === 'auto') && Boolean(this.config.secrets.openaiApiKey);

    if (!useGemini && !useOpenAI) return null;

    const contextSummary = threads
      .slice(0, 6)
      .map((t) => `- [${t.id}] (${t.kind}/${t.status}) ${t.title}: ${t.goal}`)
      .join('\n');

    const instruction =
      `You route user prompts for a multi-thread AI orchestrator. Respond ONLY with strict JSON:\n` +
      `{"decision":"CONTINUE"|"FORK"|"NEW","targetThreadId":string|null,"confidence":number,"reason":string,"suggestedTitle":string}\n` +
      `Rules:\n` +
      `- CONTINUE: direct instruction/follow-up for active task.\n` +
      `- FORK: side question/comparison related to active task (keep main context clean).\n` +
      `- NEW: unrelated topic or no active task.\n\n` +
      `Active thread: ${activeThread ? `${activeThread.id} (${activeThread.title})` : 'none'}\n` +
      `Threads:\n${contextSummary}\n\n` +
      `User prompt: ${JSON.stringify(prompt)}`;

    try {
      let text = '';
      if (useGemini) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.config.settings.geminiModel)}:generateContent?key=${encodeURIComponent(this.config.secrets.geminiApiKey)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: instruction }] }],
            generationConfig: { responseMimeType: 'application/json' },
          }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
      } else if (useOpenAI) {
        const res = await fetch(`${this.config.settings.openaiBaseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.secrets.openaiApiKey}`,
          },
          body: JSON.stringify({
            model: this.config.settings.openaiModel,
            messages: [{ role: 'user', content: instruction }],
            response_format: { type: 'json_object' },
          }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        text = data.choices?.[0]?.message?.content ?? '';
      }

      const parsed = JSON.parse(text) as Partial<RouteResult>;
      if (parsed.decision === 'CONTINUE' || parsed.decision === 'FORK' || parsed.decision === 'NEW') {
        return {
          decision: parsed.decision,
          targetThreadId: parsed.targetThreadId ?? activeThread?.id ?? null,
          confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.75,
          reason: parsed.reason || 'Routed by fast LLM.',
          suggestedTitle: parsed.suggestedTitle || summarizeTitle(prompt),
        };
      }
    } catch {
      return null;
    }
    return null;
  }
}
