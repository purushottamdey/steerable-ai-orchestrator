import crypto from 'node:crypto';
import type { DaemonConfig } from '../config.js';
import { WORKSPACE_TOOLS, type ToolDefinition } from '../tools/sandboxTools.js';
import type { Message, ProviderType, ToolCallSpec } from '../types.js';
import type { AgentAdapter, AgentTurnResult } from './types.js';

const PLACEHOLDER_MODELS = new Set(['orchestrator-chat', 'demo-agent-v1', 'external-cli', '']);

function resolveModel(requested: string | undefined, fallback: string): string {
  const clean = (requested ?? '').trim();
  if (!clean || PLACEHOLDER_MODELS.has(clean)) return fallback;
  return clean;
}

function newCallId(): string {
  return `call_${crypto.randomBytes(4).toString('hex')}`;
}

function toNormalizedContent(m: Message): string {
  if (m.role === 'steering') {
    return `[MID-FLIGHT STEERING DIRECTIVE]: ${m.content}`;
  }
  return m.content;
}

export class ApiAgentAdapter implements AgentAdapter {
  readonly id: string;
  private readonly provider: Exclude<ProviderType, 'mock'>;
  private readonly config: DaemonConfig;

  constructor(provider: Exclude<ProviderType, 'mock'>, config: DaemonConfig) {
    this.provider = provider;
    this.id = provider;
    this.config = config;
  }

  async runTurn(input: {
    thread: { model: string };
    messages: Message[];
    stepIndex: number;
    systemPrompt: string;
    tools?: ToolDefinition[];
  }): Promise<AgentTurnResult> {
    const tools = input.tools ?? WORKSPACE_TOOLS;
    switch (this.provider) {
      case 'openai':
        return this.runOpenAI(resolveModel(input.thread.model, this.config.settings.openaiModel), input.systemPrompt, input.messages, tools);
      case 'ollama':
        return this.runOllama(resolveModel(input.thread.model, this.config.settings.ollamaModel), input.systemPrompt, input.messages, tools);
      case 'anthropic':
        return this.runAnthropic(resolveModel(input.thread.model, this.config.settings.anthropicModel), input.systemPrompt, input.messages, tools);
      case 'gemini':
        return this.runGemini(resolveModel(input.thread.model, this.config.settings.geminiModel), input.systemPrompt, input.messages, tools);
    }
  }

  private async runOpenAI(model: string, systemPrompt: string, messages: Message[], tools: ToolDefinition[]): Promise<AgentTurnResult> {
    const apiKey = this.config.secrets.openaiApiKey;
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is not configured. Add it in Settings or .env, or switch provider to Demo (mock).');
    }

    const formatted: Record<string, unknown>[] = [{ role: 'system', content: systemPrompt }];
    for (const m of messages) {
      if (m.role === 'event') continue;
      if (m.role === 'tool' && m.toolCallId) {
        formatted.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
      } else if (m.role === 'assistant') {
        formatted.push({
          role: 'assistant',
          content: m.content || null,
          ...(m.toolCalls && m.toolCalls.length > 0
            ? {
                tool_calls: m.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                })),
              }
            : {}),
        });
      } else {
        formatted.push({ role: 'user', content: toNormalizedContent(m) });
      }
    }

    const res = await fetch(`${this.config.settings.openaiBaseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: formatted,
        tools: tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
      }),
    });

    if (!res.ok) {
      throw new Error(`OpenAI API error ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      choices: Array<{
        message: {
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    const msg = data.choices?.[0]?.message;
    const toolCalls: ToolCallSpec[] = (msg?.tool_calls ?? []).map((tc) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }
      return { id: tc.id || newCallId(), name: tc.function.name, args };
    });

    return {
      content: msg?.content ?? '',
      toolCalls,
      done: toolCalls.length === 0,
    };
  }

  private async runAnthropic(model: string, systemPrompt: string, messages: Message[], tools: ToolDefinition[]): Promise<AgentTurnResult> {
    const apiKey = this.config.secrets.anthropicApiKey;
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY is not configured. Add it in Settings or .env, or switch provider to Demo (mock).');
    }

    const formatted: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
    for (const m of messages) {
      if (m.role === 'event') continue;
      if (m.role === 'tool' && m.toolCallId) {
        formatted.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }],
        });
      } else if (m.role === 'assistant') {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls ?? []) {
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
        }
        if (blocks.length > 0) formatted.push({ role: 'assistant', content: blocks });
      } else {
        formatted.push({ role: 'user', content: toNormalizedContent(m) });
      }
    }

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        system: systemPrompt,
        messages: formatted,
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
        })),
      }),
    });

    if (!res.ok) {
      throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
    };
    const texts: string[] = [];
    const toolCalls: ToolCallSpec[] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) texts.push(block.text);
      if (block.type === 'tool_use' && block.name) {
        toolCalls.push({ id: block.id || newCallId(), name: block.name, args: block.input ?? {} });
      }
    }
    return {
      content: texts.join('\n'),
      toolCalls,
      done: toolCalls.length === 0,
    };
  }

  private async runGemini(model: string, systemPrompt: string, messages: Message[], tools: ToolDefinition[]): Promise<AgentTurnResult> {
    const apiKey = this.config.secrets.geminiApiKey;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured. Add it in Settings or .env, or switch provider to Demo (mock).');
    }

    const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
    for (const m of messages) {
      if (m.role === 'event') continue;
      if (m.role === 'tool' && m.toolName) {
        contents.push({
          role: 'user',
          parts: [{ functionResponse: { name: m.toolName, response: { output: m.content } } }],
        });
      } else if (m.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls ?? []) {
          parts.push({ functionCall: { name: tc.name, args: tc.args } });
        }
        if (parts.length > 0) contents.push({ role: 'model', parts });
      } else {
        contents.push({ role: 'user', parts: [{ text: toNormalizedContent(m) }] });
      }
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        tools: [
          {
            functionDeclarations: tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`Gemini API error ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string; functionCall?: { name: string; args?: Record<string, unknown> } }>;
        };
      }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const texts: string[] = [];
    const toolCalls: ToolCallSpec[] = [];
    for (const part of parts) {
      if (part.text) texts.push(part.text);
      if (part.functionCall?.name) {
        toolCalls.push({
          id: newCallId(),
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
        });
      }
    }
    return {
      content: texts.join('\n'),
      toolCalls,
      done: toolCalls.length === 0,
    };
  }

  private async runOllama(model: string, systemPrompt: string, messages: Message[], tools: ToolDefinition[]): Promise<AgentTurnResult> {
    const base = this.config.settings.ollamaBaseUrl.replace(/\/$/, '');
    const formatted: Record<string, unknown>[] = [{ role: 'system', content: systemPrompt }];
    for (const m of messages) {
      if (m.role === 'event') continue;
      if (m.role === 'tool') {
        formatted.push({ role: 'tool', content: m.content });
      } else if (m.role === 'assistant') {
        formatted.push({ role: 'assistant', content: m.content });
      } else {
        formatted.push({ role: 'user', content: toNormalizedContent(m) });
      }
    }

    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: formatted,
        stream: false,
        tools: tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
      }),
    });

    if (!res.ok) {
      throw new Error(`Ollama API error ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      message?: {
        content?: string;
        tool_calls?: Array<{ function?: { name?: string; arguments?: Record<string, unknown> } }>;
      };
    };
    const toolCalls: ToolCallSpec[] = (data.message?.tool_calls ?? [])
      .filter((tc) => tc.function?.name)
      .map((tc) => ({
        id: newCallId(),
        name: tc.function!.name!,
        args: tc.function!.arguments ?? {},
      }));
    return {
      content: data.message?.content ?? '',
      toolCalls,
      done: toolCalls.length === 0,
    };
  }

  async summarizeThread(messages: Message[], targetGoal?: string): Promise<string> {
    const prompt =
      `Summarize the key decisions and conclusions from the following thread in 3-5 concise bullet points` +
      (targetGoal ? ` relevant to this target task: "${targetGoal}"` : '') +
      `. Return only actionable directives and conclusions.`;
    const result = await this.runTurn({
      thread: { model: '' },
      systemPrompt: 'You are a concise technical orchestrator summarizer. Never call tools.',
      stepIndex: 0,
      messages: [
        ...messages.filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'steering'),
        {
          id: 'sum_prompt',
          threadId: 'sum',
          role: 'user',
          content: prompt,
          toolCalls: null,
          toolCallId: null,
          toolName: null,
          metadata: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    return result.content.trim();
  }
}
