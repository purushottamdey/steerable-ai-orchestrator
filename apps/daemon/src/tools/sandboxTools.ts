import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ConfirmationRule } from '../types.js';

const execAsync = promisify(exec);

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required?: string[];
  };
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  durationMs: number;
}

export const WORKSPACE_TOOLS: ToolDefinition[] = [
  {
    name: 'list_files',
    description: 'List files inside a directory relative to the sandbox workspace root.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Relative directory path (default ".")' },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file inside the sandbox workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write or overwrite a text file inside the sandbox workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' },
        content: { type: 'string', description: 'Full file content' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact string occurrence inside a file in the sandbox workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' },
        target: { type: 'string', description: 'Exact text to replace' },
        replacement: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'run_command',
    description: 'Execute a shell command inside the sandbox workspace directory.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
      },
      required: ['command'],
    },
  },
];

function safeResolve(root: string, relPath: string): string {
  const normalizedRoot = path.resolve(root);
  const resolved = path.resolve(normalizedRoot, relPath || '.');
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    throw new Error(`Path escapes sandbox workspace: ${relPath}`);
  }
  return resolved;
}

export function matchConfirmationRule(
  toolName: string,
  args: Record<string, unknown>,
  rules: ConfirmationRule[],
  threadId: string
): ConfirmationRule | null {
  const serializedArgs = JSON.stringify(args);
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.threadId && rule.threadId !== threadId) continue;
    try {
      const toolRe = new RegExp(rule.toolPattern, 'i');
      const argRe = new RegExp(rule.argPattern, 'i');
      const targetText =
        rule.id === 'rule_protected_files' && typeof args.path === 'string'
          ? args.path
          : serializedArgs;
      if (toolRe.test(toolName) && argRe.test(targetText)) {
        return rule;
      }
    } catch {
      // Ignore malformed custom regex rules without crashing execution
    }
  }
  return null;
}

export async function executeWorkspaceTool(
  sandboxRoot: string,
  name: string,
  args: Record<string, unknown>
): Promise<ToolExecutionResult> {
  const start = Date.now();
  fs.mkdirSync(sandboxRoot, { recursive: true });

  try {
    switch (name) {
      case 'list_files': {
        const dir = safeResolve(sandboxRoot, String(args.dir ?? '.'));
        if (!fs.existsSync(dir)) {
          return { ok: true, output: '(directory does not exist yet)', durationMs: Date.now() - start };
        }
        const entries = fs.readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return {
          ok: true,
          output: entries.length > 0 ? entries.sort().join('\n') : '(empty directory)',
          durationMs: Date.now() - start,
        };
      }
      case 'read_file': {
        const filePath = safeResolve(sandboxRoot, String(args.path ?? ''));
        if (!fs.existsSync(filePath)) {
          return { ok: false, output: `File not found: ${String(args.path ?? '')}`, durationMs: Date.now() - start };
        }
        const content = fs.readFileSync(filePath, 'utf8');
        return {
          ok: true,
          output: content.slice(0, 16000),
          durationMs: Date.now() - start,
        };
      }
      case 'write_file': {
        const rel = String(args.path ?? '');
        if (!rel) throw new Error('Missing required argument: path');
        const filePath = safeResolve(sandboxRoot, rel);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const content = String(args.content ?? '');
        fs.writeFileSync(filePath, content, 'utf8');
        return {
          ok: true,
          output: `Wrote ${content.length} bytes to ${rel}`,
          durationMs: Date.now() - start,
        };
      }
      case 'edit_file': {
        const rel = String(args.path ?? '');
        const target = String(args.target ?? '');
        const replacement = String(args.replacement ?? '');
        const filePath = safeResolve(sandboxRoot, rel);
        if (!fs.existsSync(filePath)) {
          return { ok: false, output: `File not found: ${rel}`, durationMs: Date.now() - start };
        }
        const current = fs.readFileSync(filePath, 'utf8');
        if (!current.includes(target)) {
          return { ok: false, output: `Target snippet not found in ${rel}`, durationMs: Date.now() - start };
        }
        fs.writeFileSync(filePath, current.replace(target, replacement), 'utf8');
        return {
          ok: true,
          output: `Edited ${rel} successfully`,
          durationMs: Date.now() - start,
        };
      }
      case 'run_command': {
        const command = String(args.command ?? '').trim();
        if (!command) throw new Error('Missing required argument: command');
        const { stdout, stderr } = await execAsync(command, {
          cwd: sandboxRoot,
          timeout: 15000,
          maxBuffer: 256 * 1024,
        });
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
        return {
          ok: true,
          output: combined || '(command exited 0 with no output)',
          durationMs: Date.now() - start,
        };
      }
      default:
        return {
          ok: false,
          output: `Unknown tool: ${name}`,
          durationMs: Date.now() - start,
        };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      output: `Tool error (${name}): ${message}`,
      durationMs: Date.now() - start,
    };
  }
}
