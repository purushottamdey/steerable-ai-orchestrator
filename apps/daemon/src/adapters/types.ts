import type { ToolDefinition } from '../tools/sandboxTools.js';
import type { Message, Thread, ToolCallSpec } from '../types.js';

export interface AgentTurnResult {
  content: string;
  toolCalls: ToolCallSpec[];
  done: boolean;
}

export interface AgentAdapter {
  readonly id: string;
  runTurn(input: {
    thread: Thread;
    messages: Message[];
    stepIndex: number;
    systemPrompt: string;
    tools?: ToolDefinition[];
  }): Promise<AgentTurnResult>;
  summarizeThread?(messages: Message[], targetGoal?: string): Promise<string>;
}
