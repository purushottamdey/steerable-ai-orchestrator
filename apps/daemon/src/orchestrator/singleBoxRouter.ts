import type { SingleBoxRouteResult, Thread } from '../types.js';

const TASK_START_RE =
  /\b(build|implement|refactor|scaffold|create|migrate|rewrite|set up|setup|write tests|fix the|add auth|create an api|deploy|generate a)\b/i;

const DEFERRAL_RE =
  /\b(halt for now|pause it|pause the task|hold on|not now|later|after our discussion|skip for now|defer|stop it for now|halt it)\b/i;

const SHOW_TASK_RE =
  /\b(show me|see that now|open (the )?task|let me see|maximize|view (the )?task|inspect (the )?task|yes show)\b/i;

const RESUME_RE =
  /\b(continue (the )?task|resume( the task)?|pick back up|unpause|go back to the task|carry on)\b/i;

const STEER_RE =
  /\b(switch(?:ing)?\s+from\s+.+\s+to\s+|instead\s+use|ask me before|don'?t\s+modify|do\s+not\s+modify|use\s+jwt\s+instead|change the task to|update the task to|tell the task to)\b/i;

const DIRECT_CHECKIN_ANSWER_RE =
  /^(approve|approved|yes|yep|yeah|ok|okay|go ahead|reject|rejected|deny|no|use jwt|use sessions|jwt|sessions|proceed|allow|skip that)\b/i;

function makeTitle(prompt: string): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  const base = clean.length > 44 ? `${clean.slice(0, 41)}...` : clean;
  return base || 'Background Task';
}

function isNeedsInput(t: Thread): boolean {
  return t.status === 'NEEDS_INPUT' || t.status === 'WAITING_CONFIRMATION';
}

function isHalted(t: Thread): boolean {
  return t.status === 'HALTED_BY_USER' || t.status === 'PAUSED';
}

function isRunning(t: Thread): boolean {
  return t.status === 'RUNNING' || t.status === 'PAUSING';
}

export class SingleBoxRouter {
  classify(prompt: string, tasks: Thread[]): SingleBoxRouteResult {
    const text = prompt.trim();
    const bgTasks = tasks.filter((t) => t.kind !== 'chat');
    const waitingTask = bgTasks.find(isNeedsInput) ?? null;
    const runningTask = bgTasks.find(isRunning) ?? null;
    const haltedTask = bgTasks.find(isHalted) ?? null;

    // 1. Explicit deferral ("Halt for now", "Pause it", "Later")
    if ((waitingTask || runningTask) && DEFERRAL_RE.test(text)) {
      const target = waitingTask ?? runningTask!;
      return {
        intent: 'DEFERRAL',
        targetTaskId: target.id,
        confidence: 0.94,
        reason: `Deferring "${target.title}" to HALTED_BY_USER.`,
        suggestedTitle: target.title,
      };
    }

    // 2. Explicit request to inspect/open waiting or running task
    if ((waitingTask || runningTask || haltedTask) && SHOW_TASK_RE.test(text)) {
      const target = waitingTask ?? runningTask ?? haltedTask!;
      return {
        intent: 'SHOW_TASK',
        targetTaskId: target.id,
        confidence: 0.92,
        reason: `Expanding "${target.title}" in the Maximize overlay.`,
        suggestedTitle: target.title,
      };
    }

    // 3. Explicit resume of halted task
    if (haltedTask && RESUME_RE.test(text)) {
      return {
        intent: 'RESUME_TASK',
        targetTaskId: haltedTask.id,
        confidence: 0.93,
        reason: `Resuming "${haltedTask.title}" from its last checkpoint.`,
        suggestedTitle: haltedTask.title,
      };
    }

    // 4. Direct answer to a NEEDS_INPUT check-in
    if (waitingTask && (DIRECT_CHECKIN_ANSWER_RE.test(text) || /\b(jwt|sessions|approve|reject|tweak)\b/i.test(text))) {
      const looksLikeSideQuestion = text.endsWith('?') && /\b(what|why|how|should|compare|vs|versus)\b/i.test(text);
      if (!looksLikeSideQuestion) {
        return {
          intent: 'ANSWER_CHECKIN',
          targetTaskId: waitingTask.id,
          confidence: 0.89,
          reason: `Routing your decision directly to waiting task "${waitingTask.title}".`,
          suggestedTitle: waitingTask.title,
          directive: text,
        };
      }
    }

    // 5. Mid-task steering affecting a running/halted task
    if (runningTask && STEER_RE.test(text)) {
      return {
        intent: 'STEER_TASK',
        targetTaskId: runningTask.id,
        confidence: 0.86,
        reason: `Detected a directive that affects running task "${runningTask.title}". Will ask before applying at Safe-Point.`,
        suggestedTitle: runningTask.title,
        directive: text,
      };
    }

    // 6. Start a brand-new background multi-step task inside an inline TaskFrame
    const looksLikeQuestion = text.endsWith('?') && !/^can you (build|implement|refactor|create)/i.test(text);
    if (!looksLikeQuestion && TASK_START_RE.test(text)) {
      return {
        intent: 'START_TASK',
        targetTaskId: null,
        confidence: 0.88,
        reason: 'Launching multi-step task in an inline background frame.',
        suggestedTitle: makeTitle(text),
      };
    }

    // 7. Default: answer immediately in the single main chat without polluting any task context
    return {
      intent: 'SIDE_CHAT',
      targetTaskId: null,
      confidence: 0.82,
      reason: runningTask
        ? `Answering in main chat while "${runningTask.title}" keeps running silently.`
        : 'Answering in main chat.',
      suggestedTitle: '',
    };
  }
}
