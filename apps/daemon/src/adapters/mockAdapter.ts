import crypto from 'node:crypto';
import type { Message, Thread, ToolCallSpec } from '../types.js';
import type { AgentAdapter, AgentTurnResult } from './types.js';

function callId(): string {
  return `call_${crypto.randomBytes(4).toString('hex')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectMode(messages: Message[]): { useJwt: boolean; requireAuthConfirm: boolean; customDirectives: string[] } {
  const steeringMsgs = messages.filter((m) => m.role === 'steering').map((m) => m.content);
  const allRelevant = [...steeringMsgs, ...messages.filter((m) => m.role === 'user').slice(-1).map((m) => m.content)].join('\n');
  return {
    useJwt: /\bjwt\b|json web token|stateless token/i.test(allRelevant),
    requireAuthConfirm: /ask me before editing|confirm before.*auth|check with me/i.test(allRelevant),
    customDirectives: steeringMsgs,
  };
}

function isSideQuestion(thread: Thread, messages: Message[]): boolean {
  if (thread.kind === 'chat') return true;
  const userMsgs = messages.filter((m) => m.role === 'user');
  const lastUser = userMsgs[userMsgs.length - 1]?.content ?? '';
  if (thread.kind === 'fresh') {
    const looksLikeBuild = /\b(build|implement|refactor|scaffold|create|migrate|fix|deploy)\b/i.test(lastUser);
    return !looksLikeBuild;
  }
  if (thread.kind === 'fork') {
    const looksLikeBuild = /\b(run|execute|implement|build|refactor|edit|write)\b/i.test(lastUser);
    return !looksLikeBuild;
  }
  return false;
}

export class MockAgentAdapter implements AgentAdapter {
  readonly id = 'mock';
  private readonly getStepDelayMs: () => number;

  constructor(getStepDelayMs: () => number) {
    this.getStepDelayMs = getStepDelayMs;
  }

  async runTurn(input: { thread: Thread; messages: Message[]; stepIndex: number }): Promise<AgentTurnResult> {
    const { thread, messages, stepIndex } = input;
    const delay = Math.max(0, Math.min(this.getStepDelayMs(), 5000));
    if (delay > 0 && thread.kind === 'main') {
      await sleep(Math.min(delay, 1600));
    } else if (delay > 0 && thread.kind !== 'chat') {
      await sleep(Math.min(delay, 300));
    }

    const userMsgs = messages.filter((m) => m.role === 'user');
    const latestUser = userMsgs[userMsgs.length - 1]?.content ?? thread.goal;
    const directives = detectMode(messages);

    // Side Q&A / fork discussion turns answer cleanly without triggering heavy tool loops
    if (isSideQuestion(thread, messages)) {
      if (thread.kind === 'chat') {
        if (/\bjwt\b/i.test(latestUser) && /\bsession/i.test(latestUser)) {
          return {
            done: true,
            toolCalls: [],
            content:
              'Good question! Here is the quick tradeoff:\n\n' +
              '- **JWT (Stateless):** Scales horizontally with no shared session store and works smoothly for SPAs/mobile clients. Use short-lived access tokens (15m) + refresh-token rotation.\n' +
              '- **Sessions (Stateful):** Simpler immediate server-side revocation and compact cookie storage.\n\n' +
              'If your API will scale across instances or serve non-browser clients, **JWT** is usually the better choice.',
          };
        }
        return {
          done: true,
          toolCalls: [],
          content:
            `Here is a quick answer to "${latestUser.slice(0, 120)}":\n\n` +
            `This reply stayed strictly in the main chat so none of your background tasks had their context window polluted. ` +
            `(Switch to OpenAI, Anthropic, Gemini, or Ollama in **Settings** for live LLM answers.)`,
        };
      }
      if (/\bjwt\b/i.test(latestUser) && /\bsession/i.test(latestUser)) {
        return {
          done: true,
          toolCalls: [],
          content:
            'Comparing sessions vs JWT:\n\n' +
            '- **JWT (Stateless):** Better for horizontally scaled APIs and mobile/SPA clients; no server-side session store needed. Use short-lived access tokens (15m) + rotated refresh tokens.\n' +
            '- **Sessions (Stateful):** Simpler immediate revocation, smaller cookie overhead.\n\n' +
            'Decision recommendation: **Switch from sessions to JWT** with refresh-token rotation and an `HS256`/`RS256` signing secret from env.',
        };
      }
      if (/ask me before|confirm before|wait before/i.test(latestUser)) {
        return {
          done: true,
          toolCalls: [],
          content:
            'Noted. For safety, auth middleware and protected config changes should require explicit human approval (`WAITING_CONFIRMATION`) before edits are written. You can also enforce this automatically via the **Rules** button.',
        };
      }
      return {
        done: true,
        toolCalls: [],
        content:
          `[Demo ${thread.kind === 'fork' ? 'Fork' : 'Fresh Thread'}] Responded to: "${latestUser.slice(0, 140)}"\n\n` +
          (thread.kind === 'fork'
            ? `This branch cloned ${messages.filter((m) => m.metadata?.forkedFromThreadId).length} prior message(s) so the parent task's context stays clean. If you decide on a change here, the Coordinator can surface an impact banner or you can **Merge Back**.`
            : 'This isolated thread has zero context from your running tasks. Ask anything freely—any decision that impacts a running task will be flagged by the Coordinator.'),
      };
    }

    // Count how many tool results have happened since the last user prompt
    const lastUserIdx = (() => {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === 'user') return i;
      }
      return -1;
    })();
    const recentTools = messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool');
    const executedStep = recentTools.length;
    const latestToolResult = recentTools[recentTools.length - 1];

    const steeringBanner =
      directives.customDirectives.length > 0
        ? ` (incorporating steering update: "${directives.customDirectives[directives.customDirectives.length - 1].slice(0, 90)}")`
        : '';

    const strategyLabel = directives.useJwt ? 'JWT (stateless access + refresh tokens)' : 'server-side sessions';
    const fileSlug = thread.id.replace(/[^a-z0-9_]/gi, '').slice(-6);

    if (executedStep === 0) {
      const toolCalls: ToolCallSpec[] = [
        { id: callId(), name: 'list_files', args: { dir: '.' } },
      ];
      return {
        done: false,
        toolCalls,
        content: `Starting step 1/${4}${steeringBanner}. Inspecting the sandbox workspace before implementing **${strategyLabel}**.`,
      };
    }

    if (executedStep === 1) {
      const toolCalls: ToolCallSpec[] = [
        {
          id: callId(),
          name: 'write_file',
          args: {
            path: `plans/plan_${fileSlug}.md`,
            content:
              `# Implementation Plan (${thread.title})\n\n` +
              `- Goal: ${thread.goal || latestUser}\n` +
              `- Auth Strategy: ${strategyLabel}\n` +
              `- Step Index: ${stepIndex}\n` +
              (directives.customDirectives.length
                ? `\n## Applied Steering Updates\n${directives.customDirectives.map((d) => `- ${d}`).join('\n')}\n`
                : ''),
          },
        },
      ];
      return {
        done: false,
        toolCalls,
        content: `Workspace checked. Writing execution plan using **${strategyLabel}**${steeringBanner}.`,
      };
    }

    if (executedStep === 2) {
      const code = directives.useJwt
        ? `// Generated by Steerable Orchestrator (JWT mode)\nexport function verifyAuth(authHeader: string | undefined) {\n  if (!authHeader?.startsWith('Bearer ')) {\n    return { ok: false, reason: 'Missing Bearer JWT token' };\n  }\n  const token = authHeader.slice(7);\n  return { ok: token.length > 10, strategy: 'jwt', tokenPreview: token.slice(0, 8) };\n}\n`
        : `// Generated by Steerable Orchestrator (Session mode)\nexport function verifyAuth(cookieHeader: string | undefined) {\n  if (!cookieHeader?.includes('sid=')) {\n    return { ok: false, reason: 'Missing session cookie' };\n  }\n  return { ok: true, strategy: 'session' };\n}\n`;

      const toolCalls: ToolCallSpec[] = [
        {
          id: callId(),
          name: 'write_file',
          args: {
            path: `src/authMiddleware_${fileSlug}.ts`,
            content: code,
          },
        },
      ];
      return {
        done: false,
        toolCalls,
        content: `Plan saved. Now writing \`src/authMiddleware_${fileSlug}.ts\` with **${strategyLabel}**${steeringBanner}. (Protected-file confirmation rule will pause here if enabled!)`,
      };
    }

    if (executedStep === 3) {
      const wasRejected = latestToolResult?.content.toLowerCase().includes('rejected by user');
      if (wasRejected) {
        return {
          done: true,
          toolCalls: [],
          content:
            `Understood — the protected file write was rejected at the confirmation gate. ` +
            `I left \`src/authMiddleware_${fileSlug}.ts\` untouched and kept the checkpoint intact. ` +
            `Send a steering note or follow-up instruction to proceed with a different approach.`,
        };
      }
      const toolCalls: ToolCallSpec[] = [
        {
          id: callId(),
          name: 'run_command',
          args: {
            command: `ls -la src plans 2>/dev/null || ls -la`,
          },
        },
      ];
      return {
        done: false,
        toolCalls,
        content: `Auth module updated for **${strategyLabel}**. Running verification command in the sandbox workspace.`,
      };
    }

    return {
      done: true,
      toolCalls: [],
      content:
        `Completed task **${thread.title}** using **${strategyLabel}**.\n\n` +
        `- Plan: \`plans/plan_${fileSlug}.md\`\n` +
        `- Module: \`src/authMiddleware_${fileSlug}.ts\`\n` +
        (directives.customDirectives.length > 0
          ? `- Steering updates applied cleanly at tool boundaries: ${directives.customDirectives.length}\n`
          : '') +
        `- Checkpoints persisted in SQLite at every safe-point boundary.`,
    };
  }

  async summarizeThread(messages: Message[], targetGoal?: string): Promise<string> {
    const steering = messages.filter((m) => m.role === 'steering').map((m) => m.content);
    const assistant = messages.filter((m) => m.role === 'assistant');
    const lastAssistant = assistant[assistant.length - 1]?.content ?? '';
    const lastUser = messages.filter((m) => m.role === 'user').slice(-1)[0]?.content ?? '';

    const lines = [
      `Merged conclusion from side discussion${targetGoal ? ` (for "${targetGoal}")` : ''}:`,
      lastUser ? `- Question/Decision: ${lastUser.slice(0, 220)}` : '',
      lastAssistant ? `- Summary: ${lastAssistant.replace(/\s+/g, ' ').slice(0, 360)}` : '',
      steering.length > 0 ? `- Notes: ${steering.join('; ').slice(0, 200)}` : '',
    ].filter(Boolean);
    return lines.join('\n');
  }
}
