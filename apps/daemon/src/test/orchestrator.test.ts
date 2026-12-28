import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AgentAdapter } from '../adapters/types.js';
import { loadConfig } from '../config.js';
import { OrchestratorDB } from '../db.js';
import { EventBus } from '../events.js';
import { CliHookAdapter } from '../adapters/cliHookAdapter.js';
import { MockAgentAdapter } from '../adapters/mockAdapter.js';
import { ConnectorRegistry } from '../connectors/connectorRegistry.js';
import { McpManager } from '../connectors/mcpManager.js';
import { ImpactCoordinator } from '../orchestrator/coordinator.js';
import { OrchestratorEngine } from '../orchestrator/engine.js';
import { MAIN_CHAT_ID, PoliteOrchestrator } from '../orchestrator/politeEngine.js';
import { IntentRouter } from '../orchestrator/router.js';

function makeTestEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-'));
  const config = loadConfig();
  config.dataDir = tmpDir;
  config.settings.sandboxDir = tmpDir;
  config.settings.mockStepDelayMs = 0;
  config.settings.routerProvider = 'heuristic';
  const db = OrchestratorDB.inMemory();
  const bus = new EventBus();
  return { tmpDir, config, db, bus };
}

describe('Steerable Multi-Thread AI Orchestrator', () => {
  it('pauses cleanly at a tool boundary with zero mid-tool corruption and resumes from checkpoint', async () => {
    const { db, bus, config } = makeTestEnv();
    let toolCompleted = false;
    let turnCount = 0;
    const seenSteeringOnTurn2: string[] = [];

    const adapter: AgentAdapter = {
      id: 'fake',
      async runTurn({ messages }) {
        turnCount += 1;
        if (turnCount === 1) {
          return {
            done: false,
            content: 'Running first tool.',
            toolCalls: [{ id: 'tc1', name: 'write_file', args: { path: 'a.txt', content: 'hello' } }],
          };
        }
        seenSteeringOnTurn2.push(...messages.filter((m) => m.role === 'steering').map((m) => m.content));
        return {
          done: true,
          content: 'Finished after resume.',
          toolCalls: [],
        };
      },
    };

    const slowTool = async () => {
      await new Promise((r) => setTimeout(r, 80));
      toolCompleted = true;
      return { ok: true, output: 'atomic write ok', durationMs: 80 };
    };

    const engine = new OrchestratorEngine(db, bus, config, () => adapter, slowTool);
    const thread = engine.createThread({ title: 'Safe-Point Test', kind: 'main' });

    await engine.sendUserMessage(thread.id, 'Do step 1');
    // Wait until the tool is actually executing
    await new Promise((r) => setTimeout(r, 25));
    engine.requestPause(thread.id, 'mid-tool pause');

    const paused = await engine.waitForIdle(thread.id);
    assert.equal(toolCompleted, true, 'Active tool must finish before pausing');
    assert.equal(paused.status, 'PAUSED');
    assert.equal(turnCount, 1, 'Must stop before calling turn 2');

    const msgs = db.listMessages(thread.id);
    assert.ok(msgs.some((m) => m.role === 'tool' && m.content === 'atomic write ok'));
    const ckpts = db.listCheckpoints(thread.id);
    assert.ok(ckpts.length >= 1, 'Checkpoint must be persisted at safe-point');

    // Inject steering while paused, then resume
    engine.enqueueSteering({ threadId: thread.id, content: 'Switch from sessions to JWT', mode: 'queue' });
    await engine.resumeThread(thread.id);
    const done = await engine.waitForIdle(thread.id);

    assert.equal(done.status, 'COMPLETED');
    assert.equal(turnCount, 2);
    assert.deepEqual(seenSteeringOnTurn2, ['Switch from sessions to JWT']);
    db.close();
  });

  it('supports pause_and_apply mid-flight steering without dropping the active tool', async () => {
    const { db, bus, config } = makeTestEnv();
    let turnCount = 0;
    let sawJwt = false;

    const adapter: AgentAdapter = {
      id: 'fake',
      async runTurn({ messages }) {
        turnCount += 1;
        if (turnCount === 1) {
          return {
            done: false,
            content: 'Inspecting files.',
            toolCalls: [{ id: 'tc1', name: 'list_files', args: { dir: '.' } }],
          };
        }
        sawJwt = messages.some((m) => m.role === 'steering' && m.content.includes('JWT'));
        return { done: true, content: sawJwt ? 'Switched to JWT' : 'Kept sessions', toolCalls: [] };
      },
    };

    const slowTool = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { ok: true, output: 'dir listing', durationMs: 60 };
    };

    const engine = new OrchestratorEngine(db, bus, config, () => adapter, slowTool);
    const thread = engine.createThread({ title: 'Pause & Apply', kind: 'main' });

    await engine.sendUserMessage(thread.id, 'Build auth');
    await new Promise((r) => setTimeout(r, 20));
    engine.enqueueSteering({
      threadId: thread.id,
      content: 'Switch to JWT tokens immediately',
      mode: 'pause_and_apply',
    });

    const finished = await engine.waitForIdle(thread.id);
    assert.equal(finished.status, 'COMPLETED');
    assert.equal(sawJwt, true);
    assert.ok(db.listCheckpoints(thread.id).length >= 1);
    db.close();
  });

  it('forks context cleanly without polluting the parent thread', async () => {
    const { db, bus, config } = makeTestEnv();
    const adapter: AgentAdapter = {
      id: 'echo',
      async runTurn() {
        return { done: true, content: 'ok', toolCalls: [] };
      },
    };
    const engine = new OrchestratorEngine(db, bus, config, () => adapter);
    const main = engine.createThread({ title: 'Main Task', kind: 'main' });
    const m1 = db.addMessage({ threadId: main.id, role: 'user', content: 'First prompt' });
    db.addMessage({ threadId: main.id, role: 'assistant', content: 'First reply' });
    db.addMessage({ threadId: main.id, role: 'user', content: 'Second prompt' });

    const { thread: fork, copiedCount } = engine.forkThread({
      sourceThreadId: main.id,
      upToMessageId: m1.id,
      title: 'Side Fork',
    });
    assert.equal(copiedCount, 1);
    assert.equal(fork.parentThreadId, main.id);
    assert.equal(db.listMessages(main.id).length, 3, 'Parent thread messages must remain unchanged');
    db.close();
  });

  it('triggers WAITING_CONFIRMATION gate on protected auth files and supports tweak/approve', async () => {
    const { db, bus, config, tmpDir } = makeTestEnv();
    let step = 0;
    const adapter: AgentAdapter = {
      id: 'fake',
      async runTurn() {
        step += 1;
        if (step === 1) {
          return {
            done: false,
            content: 'Writing auth middleware',
            toolCalls: [{ id: 'tc_auth', name: 'write_file', args: { path: 'src/authMiddleware.ts', content: 'export const v = 1;' } }],
          };
        }
        return { done: true, content: 'Done!', toolCalls: [] };
      },
    };

    const engine = new OrchestratorEngine(db, bus, config, () => adapter);
    const thread = engine.createThread({ title: 'Auth Gate Test', kind: 'main' });
    await engine.sendUserMessage(thread.id, 'Update auth');

    const waiting = await engine.waitForIdle(thread.id);
    assert.equal(waiting.status, 'WAITING_CONFIRMATION');

    const gates = db.listGates(thread.id, true);
    assert.equal(gates.length, 1);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'src/authMiddleware.ts')), 'Protected file must not be written before approval');

    await engine.resolveConfirmationGate({
      gateId: gates[0].id,
      decision: 'tweak',
      tweakedArgs: { path: 'src/authMiddleware.ts', content: 'export const v = "tweaked";' },
      note: 'Use tweaked content',
    });

    const finished = await engine.waitForIdle(thread.id);
    assert.equal(finished.status, 'COMPLETED');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'src/authMiddleware.ts'), 'utf8'), 'export const v = "tweaked";');
    db.close();
  });

  it('routes prompts accurately and detects cross-thread impact alerts', async () => {
    const { db, bus, config } = makeTestEnv();
    const router = new IntentRouter(config);
    const coordinator = new ImpactCoordinator(db, bus);

    const main = db.createThread({
      title: 'Auth Service Refactor',
      goal: 'Implement user authentication middleware using sessions',
      kind: 'main',
      provider: 'mock',
      model: 'demo',
      status: 'RUNNING',
    });

    const forkRoute = await router.route({
      prompt: 'Should we switch from sessions to JWT?',
      activeThread: main,
      threads: [main],
    });
    assert.equal(forkRoute.decision, 'FORK');

    const freshRoute = await router.route({
      prompt: 'Unrelated quick question for a colleague about SQL joins',
      activeThread: main,
      threads: [main],
    });
    assert.equal(freshRoute.decision, 'NEW');

    const fork = db.createThread({
      title: 'Fork: Auth options',
      goal: 'Compare sessions vs JWT',
      kind: 'fork',
      parentThreadId: main.id,
      provider: 'mock',
      model: 'demo',
      status: 'COMPLETED',
    });
    db.addMessage({ threadId: fork.id, role: 'user', content: 'Let us switch from sessions to JWT' });
    const reply = db.addMessage({
      threadId: fork.id,
      role: 'assistant',
      content: 'Agreed — switch from sessions to JWT with short-lived access tokens.',
    });

    const alerts = await coordinator.inspectTurn(fork, reply);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].targetThreadId, main.id);
    assert.match(alerts[0].directive, /sessions to JWT/i);
    db.close();
  });

  it('handles Phase 3 CLI PreToolUse and PostToolUse hooks with steering and gates', () => {
    const { db, bus } = makeTestEnv();
    const cli = new CliHookAdapter(db, bus);

    const first = cli.preToolUse({
      threadId: 'cli_test_1',
      agentLabel: 'Claude Code',
      toolName: 'run_command',
      args: { command: 'npm test' },
    });
    assert.equal(first.allow, true);

    db.enqueueSteering({ threadId: 'cli_test_1', content: 'Use JWT instead', mode: 'queue' });
    const held = cli.preToolUse({
      threadId: 'cli_test_1',
      toolName: 'write_file',
      args: { path: 'notes.md' },
    });
    assert.equal(held.action, 'hold_for_steering');
    assert.deepEqual(held.steeringDirectives, ['Use JWT instead']);

    const gated = cli.preToolUse({
      threadId: 'cli_test_1',
      toolName: 'run_command',
      args: { command: 'git push --force origin main' },
    });
    assert.equal(gated.allow, false);
    assert.equal(gated.action, 'wait_confirmation');
    assert.ok(gated.gateId);

    const post = cli.postToolUse({
      threadId: 'cli_test_1',
      toolName: 'read_file',
      output: 'ok',
    });
    assert.ok(post.checkpointId);
    db.close();
  });

  it('implements single-box intent routing and the polite interruption state machine', async () => {
    const { db, bus, config } = makeTestEnv();
    const mockAdapter = new MockAgentAdapter(() => 0);
    const engine = new OrchestratorEngine(db, bus, config, () => mockAdapter);
    const polite = new PoliteOrchestrator(db, bus, engine, () => mockAdapter, () => config.settings);
    polite.ensureMainChat();

    // 1. Start a background task from the single input box -> inserts inline task_frame anchor
    const startRes = await polite.sendFromSingleBox('Implement user authentication middleware');
    assert.equal(startRes.route.intent, 'START_TASK');
    assert.ok(startRes.createdTask);
    const taskId = startRes.createdTask!.id;
    const chatAfterStart = db.listMessages(MAIN_CHAT_ID);
    assert.ok(chatAfterStart.some((m) => m.metadata?.eventType === 'task_frame' && m.metadata?.taskThreadId === taskId));

    // Wait for mock task to hit protected authMiddleware confirmation gate
    const waiting = await engine.waitForIdle(taskId);
    assert.equal(waiting.status, 'WAITING_CONFIRMATION');

    // 2. Side chat question while task NEEDS_INPUT -> replies first, then appends polite check-in ONCE
    const side1 = await polite.sendFromSingleBox('What are the pros and cons of JWT vs sessions?');
    assert.equal(side1.route.intent, 'SIDE_CHAT');
    assert.ok(side1.replyMessage?.content.includes('JWT'));
    assert.equal(side1.politeMessages.length, 1);
    assert.equal(side1.politeMessages[0].metadata?.eventType, 'polite_checkin');

    // 3. Another side chat should NOT nag repeatedly
    const side2 = await polite.sendFromSingleBox('Tell me a quick fact about SQLite.');
    assert.equal(side2.route.intent, 'SIDE_CHAT');
    assert.equal(side2.politeMessages.filter((m) => m.metadata?.eventType === 'polite_checkin').length, 0);

    // 4. Deferral flips task to HALTED_BY_USER and stays silent
    const defer = await polite.sendFromSingleBox('Halt for now');
    assert.equal(defer.route.intent, 'DEFERRAL');
    assert.equal(db.getThread(taskId)?.status, 'HALTED_BY_USER');

    const side3 = await polite.sendFromSingleBox('Okay thanks, back to my other question.');
    assert.equal(side3.politeMessages.length, 0, 'HALTED_BY_USER must stay silent');

    // 5. Explicit resume picks back up from checkpoint and completes
    const res = await polite.sendFromSingleBox('Continue the task');
    assert.equal(res.route.intent, 'RESUME_TASK');
    const finalTask = await engine.waitForIdle(taskId);
    // Still waiting on confirmation gate; answer directly via single box
    if (finalTask.status === 'WAITING_CONFIRMATION') {
      const answer = await polite.sendFromSingleBox('Use JWT');
      assert.equal(answer.route.intent, 'ANSWER_CHECKIN');
    }
    const completed = await engine.waitForIdle(taskId);
    assert.equal(completed.status, 'COMPLETED');

    // 6. Next side chat emits brief one-line completion note ONCE
    const side4 = await polite.sendFromSingleBox('One more quick question?');
    assert.ok(side4.politeMessages.some((m) => m.metadata?.eventType === 'completion_note'));
    const side5 = await polite.sendFromSingleBox('And another question?');
    assert.equal(side5.politeMessages.length, 0, 'Completion note must only fire once');

    db.close();
  });

  it('uses active provider real model (never orchestrator-chat) and supports stdio MCP + connector agents', async () => {
    const { db, bus, config } = makeTestEnv();
    config.settings.defaultProvider = 'gemini';
    config.settings.geminiModel = 'gemini-2.0-flash';

    let capturedModel = '';
    const spyAdapter: AgentAdapter = {
      id: 'gemini',
      async runTurn({ thread }) {
        capturedModel = thread.model;
        return { done: true, content: 'Hello from Gemini!', toolCalls: [] };
      },
    };
    const engine = new OrchestratorEngine(db, bus, config, () => spyAdapter);
    const polite = new PoliteOrchestrator(db, bus, engine, () => spyAdapter, () => config.settings);
    const chat = polite.ensureMainChat();
    assert.equal(chat.model, 'gemini-2.0-flash');

    await polite.sendFromSingleBox('What is TypeScript?');
    assert.equal(capturedModel, 'gemini-2.0-flash');

    // Real stdio MCP JSON-RPC 2.0 server test
    const fakeMcpScript = `
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'Return pong', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } }) + '\\n');
        } else if (msg.method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong:' + (msg.params.arguments?.text ?? '') }] } }) + '\\n');
        }
      });
    `;

    const mcp = new McpManager(db);
    const server = db.createMcpServer({
      name: 'Demo MCP',
      slug: 'demo_mcp',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', fakeMcpScript],
    });
    const connected = await mcp.connect(server.id);
    assert.equal(connected.status, 'connected');
    assert.equal(connected.tools.length, 1);

    const defs = mcp.getToolDefinitions();
    assert.equal(defs[0].name, 'mcp__demo_mcp__ping');

    const callRes = await mcp.callPrefixedTool('mcp__demo_mcp__ping', { text: 'hello' });
    assert.ok(callRes?.ok);
    assert.equal(callRes?.output, 'pong:hello');
    mcp.closeAll();

    // Connector agent registry exposes enabled agents as agent__<slug>
    const registry = new ConnectorRegistry(db);
    db.createAgentConnector({
      name: 'Research Bot',
      slug: 'research_bot',
      kind: 'a2a',
      description: 'Deep web research agent',
      endpointUrl: 'http://127.0.0.1:9999/a2a',
    });
    const agentDefs = registry.getToolDefinitions();
    assert.equal(agentDefs.length, 1);
    assert.equal(agentDefs[0].name, 'agent__research_bot');

    db.close();
  });
});
