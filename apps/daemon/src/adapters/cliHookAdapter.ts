import crypto from 'node:crypto';
import type { OrchestratorDB } from '../db.js';
import type { EventBus } from '../events.js';
import { matchConfirmationRule } from '../tools/sandboxTools.js';

export interface HookDecision {
  allow: boolean;
  action: 'allow' | 'hold_for_steering' | 'wait_confirmation';
  steeringDirectives: string[];
  reason: string;
  gateId?: string;
}

/**
 * Phase 3 foundation: Universal CLI Agent hook & MCP proxy adapter.
 * External agents (Claude Code, OpenCode, Antigravity) call:
 *   POST /api/hooks/pre-tool-use
 *   POST /api/hooks/post-tool-use
 *   GET  /api/mcp/steering/:threadId
 */
export class CliHookAdapter {
  constructor(
    private readonly db: OrchestratorDB,
    private readonly bus: EventBus
  ) {}

  private ensureCliThread(threadId: string, toolLabel?: string) {
    let thread = this.db.getThread(threadId);
    if (!thread) {
      thread = this.db.createThread({
        id: threadId,
        title: toolLabel ? `CLI: ${toolLabel}` : `CLI Session (${threadId.slice(-6)})`,
        goal: 'External CLI agent session connected via PreToolUse/PostToolUse hooks',
        kind: 'cli',
        provider: 'mock',
        model: 'external-cli',
        status: 'RUNNING',
      });
      this.bus.publish({ type: 'thread.updated', payload: thread });
    }
    return thread;
  }

  preToolUse(input: {
    threadId: string;
    toolName: string;
    args: Record<string, unknown>;
    agentLabel?: string;
  }): HookDecision {
    const thread = this.ensureCliThread(input.threadId, input.agentLabel);
    const rules = this.db.listRules();
    const matched = matchConfirmationRule(input.toolName, input.args, rules, thread.id);

    if (matched) {
      const gate = this.db.createGate({
        threadId: thread.id,
        ruleId: matched.id,
        ruleName: matched.name,
        toolCallId: `cli_${crypto.randomBytes(4).toString('hex')}`,
        toolName: input.toolName,
        args: input.args,
        reason: `External CLI tool call matched confirmation rule: ${matched.name}`,
      });
      const updated = this.db.updateThread(thread.id, {
        status: 'WAITING_CONFIRMATION',
        activeToolName: input.toolName,
      });
      if (updated) this.bus.publish({ type: 'thread.updated', payload: updated });
      this.bus.publish({ type: 'gate.created', payload: gate });
      return {
        allow: false,
        action: 'wait_confirmation',
        steeringDirectives: [],
        reason: `Held for human confirmation: ${matched.name}`,
        gateId: gate.id,
      };
    }

    const pending = this.db.listSteering(thread.id, true);
    if (thread.pauseRequested || pending.length > 0) {
      const directives: string[] = [];
      for (const s of pending) {
        directives.push(s.content);
        const applied = this.db.markSteeringApplied(s.id);
        if (applied) this.bus.publish({ type: 'steering.updated', payload: applied });
        const msg = this.db.addMessage({
          threadId: thread.id,
          role: 'steering',
          content: s.content,
          metadata: { deliveredVia: 'cli_pre_tool_use_hook', steeringId: s.id },
        });
        this.bus.publish({ type: 'message.created', payload: msg });
      }
      const nextThread = this.db.updateThread(thread.id, {
        status: thread.pauseRequested ? 'PAUSED' : 'RUNNING',
        pauseRequested: false,
        stepIndex: thread.stepIndex + 1,
      });
      if (nextThread) this.bus.publish({ type: 'thread.updated', payload: nextThread });

      return {
        allow: !thread.pauseRequested,
        action: 'hold_for_steering',
        steeringDirectives: directives,
        reason: thread.pauseRequested
          ? 'Safe-point pause requested by orchestrator.'
          : 'Injecting queued steering directives before next CLI tool execution.',
      };
    }

    const running = this.db.updateThread(thread.id, {
      status: 'RUNNING',
      activeToolName: input.toolName,
    });
    if (running) this.bus.publish({ type: 'thread.updated', payload: running });

    return {
      allow: true,
      action: 'allow',
      steeringDirectives: [],
      reason: 'No pause or steering update pending.',
    };
  }

  postToolUse(input: {
    threadId: string;
    toolName: string;
    output: string;
    ok?: boolean;
    agentLabel?: string;
  }) {
    const thread = this.ensureCliThread(input.threadId, input.agentLabel);
    const msg = this.db.addMessage({
      threadId: thread.id,
      role: 'tool',
      toolName: input.toolName,
      toolCallId: `cli_${crypto.randomBytes(4).toString('hex')}`,
      content: input.output.slice(0, 8000),
      metadata: { ok: input.ok !== false, via: 'cli_post_tool_use_hook' },
    });
    this.bus.publish({ type: 'message.created', payload: msg });

    const pending = this.db.listSteering(thread.id, true);
    const ckpt = this.db.createCheckpoint({
      threadId: thread.id,
      stepIndex: thread.stepIndex + 1,
      messageCount: this.db.listMessages(thread.id).length,
      lastMessageId: msg.id,
      reason: 'cli_post_tool_boundary',
      stateJson: { toolName: input.toolName, pendingSteeringCount: pending.length },
    });
    this.bus.publish({ type: 'checkpoint.created', payload: ckpt });

    const updated = this.db.updateThread(thread.id, {
      stepIndex: thread.stepIndex + 1,
      activeToolName: null,
      status: thread.pauseRequested ? 'PAUSED' : 'RUNNING',
    });
    if (updated) this.bus.publish({ type: 'thread.updated', payload: updated });

    return {
      checkpointId: ckpt.id,
      pauseRequested: thread.pauseRequested,
      pendingSteering: pending.map((s) => s.content),
    };
  }

  buildHookSnippets(baseUrl: string): Record<string, string> {
    return {
      claudeCodeHooksJson: JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: `curl -sS -X POST ${baseUrl}/api/hooks/pre-tool-use -H 'Content-Type: application/json' -d '{"threadId":"cli_claude_1","agentLabel":"Claude Code","toolName":"'$TOOL_NAME'","args":{}}'`,
                  },
                ],
              },
            ],
            PostToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: `curl -sS -X POST ${baseUrl}/api/hooks/post-tool-use -H 'Content-Type: application/json' -d '{"threadId":"cli_claude_1","agentLabel":"Claude Code","toolName":"'$TOOL_NAME'","output":"done"}'`,
                  },
                ],
              },
            ],
          },
        },
        null,
        2
      ),
      mcpSteeringPoll: `curl -sS ${baseUrl}/api/mcp/steering/cli_claude_1`,
    };
  }
}
