import { defaultModelForProvider } from '../config.js';
import type { AgentAdapter } from '../adapters/types.js';
import type { OrchestratorDB } from '../db.js';
import type { EventBus } from '../events.js';
import type { Message, ProviderSettings, ProviderType, SingleBoxRouteResult, Thread } from '../types.js';
import type { OrchestratorEngine } from './engine.js';
import { SingleBoxRouter } from './singleBoxRouter.js';

export const MAIN_CHAT_ID = 'main_chat';

const POLITE_CHECKIN_TEXT =
  'Sorry for interrupting, but the task you assigned previously needs your input. Would you like to see that now, or should I halt it for now and continue after our discussion?';

const CHAT_SYSTEM_PROMPT = `You are a calm, concise assistant inside a single-chat multi-thread AI orchestrator.
Answer the user's side questions directly and clearly. Background tasks execute independently inside inline frames — do not pretend to edit files here.`;

export class PoliteOrchestrator {
  private readonly router = new SingleBoxRouter();

  constructor(
    private readonly db: OrchestratorDB,
    private readonly bus: EventBus,
    private readonly engine: OrchestratorEngine,
    private readonly getAdapter: (provider: ProviderType) => AgentAdapter,
    private readonly getSettings: () => ProviderSettings
  ) {}

  ensureMainChat(): Thread {
    let chat = this.db.getThread(MAIN_CHAT_ID);
    const provider = this.getSettings().defaultProvider;
    const model = defaultModelForProvider(provider, this.getSettings());
    if (!chat) {
      chat = this.db.createThread({
        id: MAIN_CHAT_ID,
        title: 'Main Chat',
        goal: 'Single ChatGPT-style conversation stream with inline background task frames.',
        kind: 'chat',
        provider,
        model,
        status: 'IDLE',
      });
      this.db.addMessage({
        threadId: chat.id,
        role: 'assistant',
        content:
          'Welcome! Ask anything here like a normal chat, or assign a multi-step task (e.g. **"Implement user authentication middleware"**).\n\n' +
          'Tasks run silently inside an inline expandable frame bounded by two horizontal lines, while this chat stays completely unblocked — and only checks in politely **after** replying if a task needs your input or completes.',
      });
    } else if (chat.model === 'orchestrator-chat' || chat.provider !== provider || chat.model !== model) {
      chat = this.db.updateThread(chat.id, { provider, model }) ?? chat;
    }
    return chat;
  }

  classify(prompt: string): SingleBoxRouteResult {
    return this.router.classify(prompt, this.db.listThreads());
  }

  private emitMsg(threadId: string, role: Message['role'], content: string, metadata?: Record<string, unknown>): Message {
    const msg = this.db.addMessage({
      threadId,
      role,
      content,
      metadata: metadata ?? null,
    });
    this.bus.publish({ type: 'message.created', payload: msg });
    return msg;
  }

  /**
   * Polite Interruption State Machine — runs immediately AFTER main chat finishes replying.
   * - RUNNING: Silent.
   * - HALTED_BY_USER: Silent until explicitly resumed.
   * - NEEDS_INPUT / WAITING_CONFIRMATION: Polite check-in once per waiting state.
   * - COMPLETED: Brief one-line completion note once.
   */
  runPostReplyPoliteChecks(skipTaskIds: string[] = []): Message[] {
    const chat = this.ensureMainChat();
    const skip = new Set(skipTaskIds);
    const bgTasks = this.db.listThreads().filter((t) => t.kind !== 'chat' && !skip.has(t.id));
    const appended: Message[] = [];

    // Check NEEDS_INPUT / WAITING_CONFIRMATION first (max 1 polite check-in per turn so we never spam)
    const needsInput = bgTasks.find(
      (t) =>
        (t.status === 'NEEDS_INPUT' || t.status === 'WAITING_CONFIRMATION') &&
        !t.checkinNotified
    );
    if (needsInput) {
      const updated = this.db.updateThread(needsInput.id, { checkinNotified: true });
      if (updated) this.bus.publish({ type: 'thread.updated', payload: updated });

      const pendingGate = this.db.listGates(needsInput.id, true)[0];
      appended.push(
        this.emitMsg(chat.id, 'event', POLITE_CHECKIN_TEXT, {
          eventType: 'polite_checkin',
          taskThreadId: needsInput.id,
          taskTitle: needsInput.title,
          gateId: pendingGate?.id ?? null,
          ruleName: pendingGate?.ruleName ?? null,
        })
      );
    }

    // Brief one-line completion note for newly completed tasks
    for (const t of bgTasks) {
      if (t.status === 'COMPLETED' && !t.completionNotified) {
        const updated = this.db.updateThread(t.id, { completionNotified: true });
        if (updated) this.bus.publish({ type: 'thread.updated', payload: updated });
        appended.push(
          this.emitMsg(
            chat.id,
            'event',
            `Task completed: "${t.title}" finished all steps cleanly.`,
            {
              eventType: 'completion_note',
              taskThreadId: t.id,
              taskTitle: t.title,
            }
          )
        );
      }
    }

    return appended;
  }

  async sendFromSingleBox(prompt: string): Promise<{
    route: SingleBoxRouteResult;
    userMessage: Message;
    replyMessage: Message | null;
    createdTask?: Thread;
    politeMessages: Message[];
  }> {
    const chat = this.ensureMainChat();
    const route = this.classify(prompt);
    const userMessage = this.emitMsg(chat.id, 'user', prompt, { intent: route.intent });

    let replyMessage: Message | null = null;
    let createdTask: Thread | undefined;
    const skipPoliteFor: string[] = [];

    switch (route.intent) {
      case 'START_TASK': {
        createdTask = this.engine.createThread({
          title: route.suggestedTitle,
          goal: prompt,
          kind: 'main',
          provider: this.getSettings().defaultProvider,
          model: defaultModelForProvider(this.getSettings().defaultProvider, this.getSettings()),
        });
        skipPoliteFor.push(createdTask.id);
        this.emitMsg(chat.id, 'event', `Started task: ${createdTask.title}`, {
          eventType: 'task_frame',
          taskThreadId: createdTask.id,
        });
        replyMessage = this.emitMsg(
          chat.id,
          'assistant',
          `Got it — I've started **${createdTask.title}** in the background above. Feel free to keep chatting here while it runs; I won't interrupt unless it needs your input.`
        );
        void this.engine.sendUserMessage(createdTask.id, prompt);
        break;
      }

      case 'SHOW_TASK': {
        if (route.targetTaskId) {
          skipPoliteFor.push(route.targetTaskId);
          this.bus.publish({ type: 'ui.maximize_task', payload: { taskId: route.targetTaskId } });
          const target = this.db.getThread(route.targetTaskId);
          replyMessage = this.emitMsg(
            chat.id,
            'assistant',
            `Opening **${target?.title ?? 'the task'}** so you can inspect its progress and pending input.`
          );
        }
        break;
      }

      case 'DEFERRAL': {
        if (route.targetTaskId) {
          skipPoliteFor.push(route.targetTaskId);
          const target = this.engine.haltTask(route.targetTaskId, 'Deferred from main chat');
          replyMessage = this.emitMsg(
            chat.id,
            'assistant',
            `No problem — I've halted **${target.title}** silently (\`HALTED_BY_USER\`). I won't bring it up again until you say **"continue the task"** or click Resume.`
          );
        }
        break;
      }

      case 'RESUME_TASK': {
        if (route.targetTaskId) {
          skipPoliteFor.push(route.targetTaskId);
          const target = await this.engine.resumeThread(route.targetTaskId);
          const pendingGate = this.db.listGates(target.id, true)[0];
          replyMessage = this.emitMsg(
            chat.id,
            'assistant',
            pendingGate
              ? `Resumed **${target.title}** — it's waiting on your confirmation for **${pendingGate.ruleName}** (\`${pendingGate.toolName}\`). Reply **"Use JWT"**, **"Approve"**, **"Reject"**, or click **Maximize** to review.`
              : `Resuming **${target.title}** cleanly from checkpoint (step ${target.stepIndex}).`
          );
        }
        break;
      }

      case 'ANSWER_CHECKIN': {
        if (route.targetTaskId) {
          skipPoliteFor.push(route.targetTaskId);
          const target = this.db.getThread(route.targetTaskId);
          const pendingGate = this.db.listGates(route.targetTaskId, true)[0];
          const isReject = /\b(reject|deny|no|don't|skip that)\b/i.test(prompt);
          const isJwtAnswer = /\bjwt\b/i.test(prompt);

          if (pendingGate && isReject) {
            await this.engine.resolveConfirmationGate({
              gateId: pendingGate.id,
              decision: 'reject',
              note: prompt,
            });
            replyMessage = this.emitMsg(
              chat.id,
              'assistant',
              `Rejected the pending action for **${target?.title ?? 'the task'}** and passed your note along.`
            );
          } else if (pendingGate && isJwtAnswer) {
            this.engine.enqueueSteering({
              threadId: route.targetTaskId,
              content: prompt,
              mode: 'queue',
            });
            await this.engine.resolveConfirmationGate({
              gateId: pendingGate.id,
              decision: 'approve',
              note: `Approved with directive: ${prompt}`,
            });
            replyMessage = this.emitMsg(
              chat.id,
              'assistant',
              `Routed **"${prompt}"** to **${target?.title ?? 'the task'}**, approved the waiting step, and resumed execution.`
            );
          } else if (pendingGate) {
            await this.engine.resolveConfirmationGate({
              gateId: pendingGate.id,
              decision: 'approve',
              note: prompt,
            });
            replyMessage = this.emitMsg(
              chat.id,
              'assistant',
              `Approved the pending step for **${target?.title ?? 'the task'}** and resumed execution.`
            );
          } else {
            this.engine.enqueueSteering({
              threadId: route.targetTaskId,
              content: prompt,
              mode: 'pause_and_apply',
            });
            replyMessage = this.emitMsg(
              chat.id,
              'assistant',
              `Sent your decision to **${target?.title ?? 'the task'}** and resumed it from the last checkpoint.`
            );
          }
        }
        break;
      }

      case 'STEER_TASK': {
        if (route.targetTaskId) {
          skipPoliteFor.push(route.targetTaskId);
          const target = this.db.getThread(route.targetTaskId);
          const alert = this.db.createImpactAlert({
            sourceThreadId: chat.id,
            targetThreadId: route.targetTaskId,
            summary: `Mid-task steering detected for "${target?.title ?? 'Task'}"`,
            directive: route.directive ?? prompt,
            reason: route.reason,
            confidence: route.confidence,
          });
          this.bus.publish({ type: 'impact.created', payload: alert });

          replyMessage = this.emitMsg(
            chat.id,
            'assistant',
            `I noticed that affects your running task **${target?.title ?? 'task'}**. Should I apply **"${route.directive ?? prompt}"** at the next safe-point tool boundary?`,
            {
              eventType: 'steering_confirm',
              impactAlertId: alert.id,
              taskThreadId: route.targetTaskId,
              directive: route.directive ?? prompt,
            }
          );
        }
        break;
      }

      case 'SIDE_CHAT':
      default: {
        const settings = this.getSettings();
        const provider = settings.defaultProvider;
        const model = defaultModelForProvider(provider, settings);
        const adapter = this.getAdapter(provider);
        const chatHistory = this.db
          .listMessages(chat.id)
          .filter((m) => m.role === 'user' || m.role === 'assistant');

        const turn = await adapter.runTurn({
          thread: { ...chat, provider, model },
          messages: chatHistory,
          stepIndex: 0,
          systemPrompt: CHAT_SYSTEM_PROMPT,
        });

        replyMessage = this.emitMsg(chat.id, 'assistant', turn.content);
        break;
      }
    }

    // Polite Interruption check happens IMMEDIATELY AFTER the main chat reply finishes!
    const politeMessages = this.runPostReplyPoliteChecks(skipPoliteFor);

    return { route, userMessage, replyMessage, createdTask, politeMessages };
  }
}
