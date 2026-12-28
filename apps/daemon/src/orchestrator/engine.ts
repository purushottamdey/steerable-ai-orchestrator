import type { AgentAdapter } from '../adapters/types.js';
import type { DaemonConfig } from '../config.js';
import { defaultModelForProvider } from '../config.js';
import type { OrchestratorDB } from '../db.js';
import type { EventBus } from '../events.js';
import { executeWorkspaceTool, matchConfirmationRule, WORKSPACE_TOOLS, type ToolDefinition, type ToolExecutionResult } from '../tools/sandboxTools.js';
import type {
  ConfirmationGate,
  Message,
  ProviderType,
  SteeringApplyMode,
  Thread,
  ThreadKind,
  ToolCallSpec,
} from '../types.js';

export type OnAssistantCompleted = (thread: Thread, message: Message) => Promise<void> | void;

interface ActiveRun {
  pauseRequested: boolean;
  resumeAfterPauseApply: boolean;
  running: boolean;
  deferredResumeCalls: ToolCallSpec[] | null;
}

const MAX_STEPS_PER_RUN = 12;

const SYSTEM_PROMPT = `You are an autonomous software engineering agent running inside a Steerable Multi-Thread AI Orchestrator.
Execute tasks step-by-step using the provided workspace tools.
IMPORTANT: You may receive [MID-FLIGHT STEERING DIRECTIVE] messages injected at safe-point tool boundaries. Always respect and adapt to those steering directives immediately, while preserving completed work that remains valid.`;

export class OrchestratorEngine {
  private readonly runs = new Map<string, ActiveRun>();
  private onAssistantCompleted: OnAssistantCompleted | null = null;
  private extraToolsProvider: (() => ToolDefinition[]) | null = null;
  private externalToolExecutor: ((name: string, args: Record<string, unknown>) => Promise<ToolExecutionResult | null>) | null = null;

  constructor(
    private readonly db: OrchestratorDB,
    private readonly bus: EventBus,
    private readonly config: DaemonConfig,
    private readonly getAdapter: (provider: ProviderType) => AgentAdapter,
    private readonly toolExecutor: typeof executeWorkspaceTool = executeWorkspaceTool
  ) {}

  setExternalTools(
    toolsProvider: () => ToolDefinition[],
    executor: (name: string, args: Record<string, unknown>) => Promise<ToolExecutionResult | null>
  ): void {
    this.extraToolsProvider = toolsProvider;
    this.externalToolExecutor = executor;
  }

  setOnAssistantCompleted(cb: OnAssistantCompleted): void {
    this.onAssistantCompleted = cb;
  }

  private getOrCreateRun(threadId: string): ActiveRun {
    let run = this.runs.get(threadId);
    if (!run) {
      run = {
        pauseRequested: false,
        resumeAfterPauseApply: false,
        running: false,
        deferredResumeCalls: null,
      };
      this.runs.set(threadId, run);
    }
    return run;
  }

  private emitThread(thread: Thread | null): Thread | null {
    if (thread) this.bus.publish({ type: 'thread.updated', payload: thread });
    return thread;
  }

  private addEventMessage(threadId: string, content: string, metadata?: Record<string, unknown>): Message {
    const msg = this.db.addMessage({
      threadId,
      role: 'event',
      content,
      metadata: metadata ?? null,
    });
    this.bus.publish({ type: 'message.created', payload: msg });
    return msg;
  }

  private createAndEmitCheckpoint(threadId: string, stepIndex: number, reason: string, extra?: Record<string, unknown>) {
    const messages = this.db.listMessages(threadId);
    const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;
    const ckpt = this.db.createCheckpoint({
      threadId,
      stepIndex,
      messageCount: messages.length,
      lastMessageId,
      reason,
      stateJson: extra ?? {},
    });
    this.bus.publish({ type: 'checkpoint.created', payload: ckpt });
    return ckpt;
  }

  // ---- Thread Lifecycle ----

  createThread(input: {
    title: string;
    goal?: string;
    kind?: ThreadKind;
    provider?: ProviderType;
    model?: string;
    parentThreadId?: string | null;
    forkedFromMessageId?: string | null;
  }): Thread {
    const provider = input.provider ?? this.config.settings.defaultProvider;
    const model = input.model ?? defaultModelForProvider(provider, this.config.settings);
    const thread = this.db.createThread({
      title: input.title.trim() || 'Untitled Thread',
      goal: input.goal ?? '',
      kind: input.kind ?? 'main',
      provider,
      model,
      parentThreadId: input.parentThreadId ?? null,
      forkedFromMessageId: input.forkedFromMessageId ?? null,
      status: 'IDLE',
    });
    this.emitThread(thread);
    return thread;
  }

  forkThread(input: {
    sourceThreadId: string;
    upToMessageId?: string | null;
    title?: string;
    initialPrompt?: string;
  }): { thread: Thread; copiedCount: number } {
    const source = this.db.getThread(input.sourceThreadId);
    if (!source) throw new Error(`Source thread not found: ${input.sourceThreadId}`);

    const thread = this.createThread({
      title: input.title?.trim() || `Fork: ${source.title}`.slice(0, 60),
      goal: `Side exploration forked from "${source.title}"`,
      kind: 'fork',
      provider: source.provider,
      model: source.model,
      parentThreadId: source.id,
      forkedFromMessageId: input.upToMessageId ?? null,
    });

    const copiedCount = this.db.copyMessagesForFork(source.id, thread.id, input.upToMessageId);
    this.addEventMessage(
      thread.id,
      `Context forked from "${source.title}" (${copiedCount} message${copiedCount === 1 ? '' : 's'} cloned). Parent context window remains clean.`,
      { eventType: 'fork_created', parentThreadId: source.id, copiedCount }
    );

    if (input.initialPrompt?.trim()) {
      void this.sendUserMessage(thread.id, input.initialPrompt.trim());
    }

    return { thread, copiedCount };
  }

  deleteThread(threadId: string): boolean {
    const run = this.runs.get(threadId);
    if (run) run.pauseRequested = true;
    this.runs.delete(threadId);
    const deleted = this.db.deleteThread(threadId);
    if (deleted) {
      this.bus.publish({ type: 'thread.deleted', payload: { threadId } });
    }
    return deleted;
  }

  // ---- Safe-Point Interrupt & Steering ----

  haltTask(threadId: string, reason = 'Halted by user'): Thread {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    const run = this.getOrCreateRun(threadId);
    if (thread.status === 'RUNNING' || thread.status === 'PAUSING') {
      run.pauseRequested = true;
      run.resumeAfterPauseApply = false;
      const updated = this.emitThread(
        this.db.updateThread(threadId, {
          pauseRequested: true,
          status: 'PAUSING',
          checkinNotified: true,
        })
      )!;
      // Store intent so safe-point lands in HALTED_BY_USER
      this.db.setSetting(`halt_intent_${threadId}`, true);
      this.addEventMessage(
        threadId,
        `Halt requested (${reason}). Finishing active tool cleanly before transitioning to HALTED_BY_USER.`,
        { eventType: 'halt_requested' }
      );
      return updated;
    }

    run.pauseRequested = false;
    run.resumeAfterPauseApply = false;
    const updated = this.emitThread(
      this.db.updateThread(threadId, {
        status: 'HALTED_BY_USER',
        pauseRequested: false,
        checkinNotified: true,
      })
    )!;
    this.addEventMessage(threadId, `Task halted by user (${reason}). Main chat will stay silent until you resume.`, {
      eventType: 'halted_by_user',
    });
    return updated;
  }

  requestPause(threadId: string, reason = 'User requested safe-point pause'): Thread {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    const run = this.getOrCreateRun(threadId);
    run.pauseRequested = true;

    if (thread.status === 'RUNNING') {
      const updated = this.emitThread(
        this.db.updateThread(threadId, {
          pauseRequested: true,
          status: thread.activeToolName ? 'PAUSING' : 'PAUSING',
        })
      )!;
      this.addEventMessage(
        threadId,
        thread.activeToolName
          ? `Safe-point pause requested while \`${thread.activeToolName}\` is executing. Waiting for tool boundary...`
          : `Safe-point pause requested. Will checkpoint before next LLM turn. (${reason})`,
        { eventType: 'pause_requested', activeToolName: thread.activeToolName }
      );
      return updated;
    }

    const updated = this.emitThread(this.db.updateThread(threadId, { pauseRequested: true }))!;
    return updated;
  }

  enqueueSteering(input: {
    threadId: string;
    content: string;
    mode: SteeringApplyMode;
    sourceThreadId?: string | null;
    autoCreateRule?: boolean;
  }) {
    const thread = this.db.getThread(input.threadId);
    if (!thread) throw new Error(`Thread not found: ${input.threadId}`);

    const steering = this.db.enqueueSteering({
      threadId: input.threadId,
      sourceThreadId: input.sourceThreadId ?? null,
      content: input.content.trim(),
      mode: input.mode,
    });
    this.bus.publish({ type: 'steering.updated', payload: steering });

    // Optional smart extraction: if directive asks to pause/confirm before editing a named file/area, add a dynamic rule
    const confirmMatch = input.content.match(/ask me before (?:editing|modifying|touching)\s+([a-zA-Z0-9_./-]+)/i);
    if ((input.autoCreateRule ?? true) && confirmMatch) {
      const target = confirmMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      this.db.createRule({
        name: `Ask before editing ${confirmMatch[1]}`,
        toolPattern: '^(write_file|edit_file)$',
        argPattern: target,
        threadId: input.threadId,
        enabled: true,
      });
      this.bus.publish({ type: 'rule.updated', payload: this.db.listRules() });
      this.addEventMessage(
        input.threadId,
        `Added dynamic confirmation gate rule for edits touching \`${confirmMatch[1]}\`.`,
        { eventType: 'rule_created' }
      );
    }

    const run = this.getOrCreateRun(input.threadId);
    const isBusy = run.running || thread.status === 'RUNNING' || thread.status === 'PAUSING';

    if (input.mode === 'pause_and_apply' && isBusy) {
      run.pauseRequested = true;
      run.resumeAfterPauseApply = true;
      const updated = this.emitThread(
        this.db.updateThread(input.threadId, {
          pauseRequested: true,
          status: 'PAUSING',
        })
      )!;
      this.addEventMessage(
        input.threadId,
        `Pause & Apply queued: "${steering.content.slice(0, 120)}". Holding until current tool boundary completes.`,
        { eventType: 'pause_and_apply_requested', steeringId: steering.id }
      );
      return { steering, thread: updated };
    }

    if (input.mode === 'pause_and_apply' && !isBusy) {
      this.flushPendingSteering(input.threadId);
      const updated = this.db.getThread(input.threadId)!;
      if (updated.status === 'PAUSED' || updated.status === 'IDLE' || updated.status === 'COMPLETED') {
        void this.startLoop(input.threadId);
      }
      return { steering: this.db.listSteering(input.threadId).find((s) => s.id === steering.id) ?? steering, thread: updated };
    }

    this.addEventMessage(
      input.threadId,
      `Steering update queued for next safe-point: "${steering.content.slice(0, 120)}"`,
      { eventType: 'steering_queued', steeringId: steering.id }
    );
    return { steering, thread };
  }

  private flushPendingSteering(threadId: string): number {
    const pending = this.db.listSteering(threadId, true);
    if (pending.length === 0) return 0;

    for (const s of pending) {
      const msg = this.db.addMessage({
        threadId,
        role: 'steering',
        content: s.content,
        metadata: {
          steeringId: s.id,
          sourceThreadId: s.sourceThreadId,
          mode: s.mode,
        },
      });
      this.bus.publish({ type: 'message.created', payload: msg });

      const applied = this.db.markSteeringApplied(s.id);
      if (applied) this.bus.publish({ type: 'steering.updated', payload: applied });
    }
    return pending.length;
  }

  // ---- Messaging & Execution ----

  async sendUserMessage(threadId: string, content: string): Promise<Message> {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    if (!thread.goal && thread.kind === 'main') {
      this.emitThread(this.db.updateThread(threadId, { goal: content.slice(0, 240) }));
    }

    const msg = this.db.addMessage({
      threadId,
      role: 'user',
      content,
    });
    this.bus.publish({ type: 'message.created', payload: msg });

    const run = this.getOrCreateRun(threadId);
    if (run.running) {
      // Never corrupt an active loop; treat mid-flight message as a queued steering update
      this.enqueueSteering({
        threadId,
        content,
        mode: 'queue',
      });
      return msg;
    }

    // If waiting on a confirmation gate, keep waiting and queue the instruction
    if (thread.status === 'WAITING_CONFIRMATION') {
      this.enqueueSteering({
        threadId,
        content,
        mode: 'queue',
      });
      return msg;
    }

    void this.startLoop(threadId);
    return msg;
  }

  async resumeThread(threadId: string): Promise<Thread> {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    if (thread.status === 'WAITING_CONFIRMATION') {
      throw new Error('Thread is waiting on a confirmation gate. Approve, reject, or tweak the pending action first.');
    }

    // If a task was halted while a confirmation gate was pending, restore WAITING_CONFIRMATION without duplicating the turn/gate
    const pendingGates = this.db.listGates(threadId, true);
    if (pendingGates.length > 0) {
      const restored = this.emitThread(
        this.db.updateThread(threadId, {
          status: 'WAITING_CONFIRMATION',
          pauseRequested: false,
          checkinNotified: false,
          activeToolName: pendingGates[0].toolName,
          activeToolCallId: pendingGates[0].toolCallId,
        })
      )!;
      this.db.setSetting(`halt_intent_${threadId}`, false);
      this.addEventMessage(
        threadId,
        `Resumed to pending Confirmation Gate (**${pendingGates[0].ruleName}**). Approve, Reject, or Tweak to continue.`,
        { eventType: 'waiting_confirmation', gateId: pendingGates[0].id }
      );
      return restored;
    }

    const run = this.getOrCreateRun(threadId);
    run.pauseRequested = false;
    run.resumeAfterPauseApply = false;
    const updated = this.emitThread(
      this.db.updateThread(threadId, {
        pauseRequested: false,
        errorMessage: null,
        checkinNotified: false,
        completionNotified: false,
      })
    )!;
    this.db.setSetting(`halt_intent_${threadId}`, false);
    this.addEventMessage(threadId, `Resuming from checkpoint (step ${updated.stepIndex}).`, { eventType: 'resumed' });
    void this.startLoop(threadId);
    return updated;
  }

  async waitForIdle(threadId: string, timeoutMs = 15000): Promise<Thread> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const run = this.runs.get(threadId);
      const thread = this.db.getThread(threadId);
      if (!thread) throw new Error(`Thread disappeared: ${threadId}`);
      if (!run?.running && thread.status !== 'RUNNING' && thread.status !== 'PAUSING') {
        return thread;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for thread ${threadId} to reach safe state`);
  }

  async resolveConfirmationGate(input: {
    gateId: string;
    decision: 'approve' | 'reject' | 'tweak';
    tweakedArgs?: Record<string, unknown>;
    note?: string;
  }): Promise<{ gate: ConfirmationGate; thread: Thread }> {
    const gate = this.db.getGate(input.gateId);
    if (!gate) throw new Error(`Confirmation gate not found: ${input.gateId}`);
    if (gate.status !== 'pending') throw new Error(`Gate already resolved: ${gate.status}`);

    const status = input.decision === 'approve' ? 'approved' : input.decision === 'reject' ? 'rejected' : 'tweaked';
    const resolved = this.db.resolveGate(
      gate.id,
      status,
      input.decision === 'tweak' ? input.tweakedArgs ?? gate.args : null,
      input.note ?? null
    )!;
    this.bus.publish({ type: 'gate.updated', payload: resolved });

    const thread = this.db.getThread(gate.threadId);
    if (!thread) throw new Error(`Thread not found: ${gate.threadId}`);

    if (thread.kind === 'cli') {
      const nextThread = this.emitThread(
        this.db.updateThread(thread.id, { status: 'RUNNING', activeToolName: null })
      )!;
      this.addEventMessage(
        thread.id,
        `CLI confirmation gate "${gate.ruleName}" ${status}${input.note ? `: ${input.note}` : ''}.`,
        { eventType: 'gate_resolved', gateId: gate.id, decision: input.decision }
      );
      return { gate: resolved, thread: nextThread };
    }

    const run = this.getOrCreateRun(thread.id);

    if (input.decision === 'reject') {
      const toolMsg = this.db.addMessage({
        threadId: thread.id,
        role: 'tool',
        toolCallId: gate.toolCallId,
        toolName: gate.toolName,
        content: `Action rejected by user at confirmation gate (${gate.ruleName}).${input.note ? ` Note: ${input.note}` : ''}`,
        metadata: { ok: false, rejected: true, gateId: gate.id },
      });
      this.bus.publish({ type: 'message.created', payload: toolMsg });
    } else {
      const argsToRun = input.decision === 'tweak' ? input.tweakedArgs ?? gate.args : gate.args;
      this.addEventMessage(
        thread.id,
        `Confirmation gate "${gate.ruleName}" ${status === 'tweaked' ? 'tweaked & approved' : 'approved'}. Executing \`${gate.toolName}\`...`,
        { eventType: 'gate_resolved', gateId: gate.id, decision: input.decision }
      );
      await this.executeAndPersistTool(thread.id, {
        id: gate.toolCallId,
        name: gate.toolName,
        args: argsToRun,
      });
    }

    const nextThread = this.emitThread(
      this.db.updateThread(thread.id, {
        status: run.pauseRequested ? 'PAUSED' : 'IDLE',
        activeToolName: null,
        activeToolCallId: null,
      })
    )!;

    // Drain any deferred sibling tool calls before resuming the LLM loop
    if (!run.pauseRequested) {
      const deferred = run.deferredResumeCalls ?? [];
      run.deferredResumeCalls = null;
      void this.startLoop(thread.id, deferred);
    }

    return { gate: resolved, thread: nextThread };
  }

  private async executeAndPersistTool(threadId: string, tc: ToolCallSpec): Promise<boolean> {
    this.emitThread(
      this.db.updateThread(threadId, {
        activeToolName: tc.name,
        activeToolCallId: tc.id,
      })
    );
    this.bus.publish({
      type: 'tool.started',
      payload: { threadId, toolCallId: tc.id, toolName: tc.name, args: tc.args },
    });

    const extResult = this.externalToolExecutor ? await this.externalToolExecutor(tc.name, tc.args) : null;
    const result = extResult ?? (await this.toolExecutor(this.config.settings.sandboxDir, tc.name, tc.args));

    const toolMsg = this.db.addMessage({
      threadId,
      role: 'tool',
      toolCallId: tc.id,
      toolName: tc.name,
      content: result.output,
      metadata: { ok: result.ok, durationMs: result.durationMs, args: tc.args },
    });
    this.bus.publish({ type: 'message.created', payload: toolMsg });
    this.bus.publish({
      type: 'tool.finished',
      payload: { threadId, toolCallId: tc.id, toolName: tc.name, ok: result.ok, durationMs: result.durationMs },
    });

    this.emitThread(
      this.db.updateThread(threadId, {
        activeToolName: null,
        activeToolCallId: null,
      })
    );

    return result.ok;
  }

  private async startLoop(threadId: string, pendingToolCalls: ToolCallSpec[] = []): Promise<void> {
    const run = this.getOrCreateRun(threadId);
    if (run.running) return;
    run.running = true;

    try {
      let thread = this.db.getThread(threadId);
      if (!thread) return;

      thread = this.emitThread(
        this.db.updateThread(threadId, {
          status: run.pauseRequested ? 'PAUSING' : 'RUNNING',
          errorMessage: null,
        })
      )!;

      // 1. Finish any deferred tool calls queued behind a confirmation gate
      let deferredIdx = 0;
      while (deferredIdx < pendingToolCalls.length) {
        const tc = pendingToolCalls[deferredIdx++];
        const rules = this.db.listRules();
        const rule = matchConfirmationRule(tc.name, tc.args, rules, threadId);
        if (rule) {
          run.deferredResumeCalls = pendingToolCalls.slice(deferredIdx);
          await this.tripConfirmationGate(threadId, tc, rule.id, rule.name);
          return;
        }
        await this.executeAndPersistTool(threadId, tc);
        if (await this.checkSafePointBoundary(threadId, run, 'post_deferred_tool')) {
          return;
        }
      }

      const adapter = this.getAdapter(thread.provider);

      // 2. Stateful interruptible agent loop
      for (let iter = 0; iter < MAX_STEPS_PER_RUN; iter += 1) {
        if (await this.checkSafePointBoundary(threadId, run, 'pre_llm_turn')) {
          return;
        }

        // Flush any queued (non-pause) steering updates cleanly before the next LLM call
        const appliedCount = this.flushPendingSteering(threadId);
        if (appliedCount > 0) {
          this.createAndEmitCheckpoint(threadId, thread.stepIndex, 'steering_injected', { appliedCount });
        }

        const currentThread = this.db.getThread(threadId);
        if (!currentThread) return;
        const messages = this.db.listMessages(threadId);

        const allTools = this.extraToolsProvider ? [...WORKSPACE_TOOLS, ...this.extraToolsProvider()] : WORKSPACE_TOOLS;
        const turn = await adapter.runTurn({
          thread: currentThread,
          messages,
          stepIndex: currentThread.stepIndex,
          systemPrompt: SYSTEM_PROMPT,
          tools: allTools,
        });

        const assistantMsg = this.db.addMessage({
          threadId,
          role: 'assistant',
          content: turn.content,
          toolCalls: turn.toolCalls.length > 0 ? turn.toolCalls : null,
          metadata: { stepIndex: currentThread.stepIndex, provider: currentThread.provider },
        });
        this.bus.publish({ type: 'message.created', payload: assistantMsg });

        if (this.onAssistantCompleted) {
          try {
            await this.onAssistantCompleted(currentThread, assistantMsg);
          } catch {
            // Impact detection errors must never break the main execution loop
          }
        }

        const nextStep = currentThread.stepIndex + 1;
        this.emitThread(this.db.updateThread(threadId, { stepIndex: nextStep }));

        if (turn.toolCalls.length === 0 || turn.done) {
          // If steering arrived during the LLM turn itself, loop once more so it is never dropped!
          const lateSteering = this.db.listSteering(threadId, true);
          if (lateSteering.length > 0) {
            continue;
          }
          this.createAndEmitCheckpoint(threadId, nextStep, 'task_completed');
          this.emitThread(
            this.db.updateThread(threadId, {
              status: 'COMPLETED',
              pauseRequested: false,
              activeToolName: null,
              activeToolCallId: null,
              completionNotified: false,
            })
          );
          return;
        }

        // Execute each tool call atomically; never kill mid-tool!
        for (let i = 0; i < turn.toolCalls.length; i += 1) {
          const tc = turn.toolCalls[i];

          // Confirmation Gate check BEFORE executing tool
          const rules = this.db.listRules();
          const matchedRule = matchConfirmationRule(tc.name, tc.args, rules, threadId);
          if (matchedRule) {
            run.deferredResumeCalls = turn.toolCalls.slice(i + 1);
            await this.tripConfirmationGate(threadId, tc, matchedRule.id, matchedRule.name);
            return;
          }

          await this.executeAndPersistTool(threadId, tc);

          // Exact safe-point boundary immediately AFTER tool_result is persisted and BEFORE next tool / LLM turn
          const hasMoreTools = i + 1 < turn.toolCalls.length;
          if (await this.checkSafePointBoundary(threadId, run, 'post_tool_boundary')) {
            if (hasMoreTools) {
              run.deferredResumeCalls = turn.toolCalls.slice(i + 1);
            }
            return;
          }
        }
      }

      this.createAndEmitCheckpoint(threadId, this.db.getThread(threadId)?.stepIndex ?? 0, 'max_steps_reached');
      this.emitThread(this.db.updateThread(threadId, { status: 'PAUSED', pauseRequested: false }));
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.addEventMessage(threadId, `Execution error: ${errorMessage}`, { eventType: 'error' });
      this.emitThread(
        this.db.updateThread(threadId, {
          status: 'FAILED',
          pauseRequested: false,
          activeToolName: null,
          activeToolCallId: null,
          errorMessage,
        })
      );
    } finally {
      run.running = false;
    }
  }

  private async checkSafePointBoundary(threadId: string, run: ActiveRun, reason: string): Promise<boolean> {
    const thread = this.db.getThread(threadId);
    if (!thread) return true;

    const pauseRequested = run.pauseRequested || thread.pauseRequested;
    if (!pauseRequested) return false;

    const stepIndex = thread.stepIndex;
    const ckpt = this.createAndEmitCheckpoint(threadId, stepIndex, `safe_point_${reason}`, {
      resumeAfterPauseApply: run.resumeAfterPauseApply,
    });

    const appliedCount = this.flushPendingSteering(threadId);

    if (run.resumeAfterPauseApply && appliedCount > 0) {
      run.pauseRequested = false;
      run.resumeAfterPauseApply = false;
      this.emitThread(
        this.db.updateThread(threadId, {
          pauseRequested: false,
          status: 'RUNNING',
        })
      );
      this.addEventMessage(
        threadId,
        `Safe-point boundary reached (checkpoint \`${ckpt.id}\`). Injected ${appliedCount} steering update(s) and resumed with full completed-work memory.`,
        { eventType: 'steering_applied_resumed', checkpointId: ckpt.id, appliedCount }
      );
      return false;
    }

    run.pauseRequested = false;
    run.resumeAfterPauseApply = false;
    const wasHalt = Boolean(this.db.getSetting<boolean>(`halt_intent_${threadId}`));
    this.db.setSetting(`halt_intent_${threadId}`, false);
    this.emitThread(
      this.db.updateThread(threadId, {
        pauseRequested: false,
        status: wasHalt ? 'HALTED_BY_USER' : 'PAUSED',
        activeToolName: null,
        activeToolCallId: null,
        checkinNotified: wasHalt ? true : false,
      })
    );
    this.addEventMessage(
      threadId,
      wasHalt
        ? `Halted cleanly at safe-point boundary (checkpoint \`${ckpt.id}\`). Say "continue the task" or click Resume anytime.`
        : `Paused cleanly at safe-point boundary (checkpoint \`${ckpt.id}\`)${appliedCount > 0 ? ` with ${appliedCount} steering update(s) injected` : ''}. Click Resume to continue from this exact state.`,
      { eventType: wasHalt ? 'halted_by_user' : 'safe_point_paused', checkpointId: ckpt.id, appliedCount }
    );
    return true;
  }

  private async tripConfirmationGate(threadId: string, tc: ToolCallSpec, ruleId: string, ruleName: string): Promise<void> {
    const thread = this.db.getThread(threadId);
    const ckpt = this.createAndEmitCheckpoint(threadId, thread?.stepIndex ?? 0, 'waiting_confirmation', {
      toolName: tc.name,
      ruleName,
    });

    const gate = this.db.createGate({
      threadId,
      ruleId,
      ruleName,
      toolCallId: tc.id,
      toolName: tc.name,
      args: tc.args,
      reason: `Tool \`${tc.name}\` matched confirmation rule "${ruleName}".`,
    });

    this.emitThread(
      this.db.updateThread(threadId, {
        status: 'WAITING_CONFIRMATION',
        activeToolName: tc.name,
        activeToolCallId: tc.id,
        checkinNotified: false,
      })
    );
    this.bus.publish({ type: 'gate.created', payload: gate });
    this.addEventMessage(
      threadId,
      `Paused at Confirmation Gate (**${ruleName}**) before calling \`${tc.name}\` (checkpoint \`${ckpt.id}\`). Approve, Reject, or Tweak from any thread.`,
      { eventType: 'waiting_confirmation', gateId: gate.id, checkpointId: ckpt.id }
    );
  }
}
