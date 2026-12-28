import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentConnector,
  Checkpoint,
  ConfirmationGate,
  ConfirmationRule,
  ConnectorAgentKind,
  GateStatus,
  ImpactAlert,
  ImpactStatus,
  McpServer,
  McpStatus,
  McpToolInfo,
  McpTransport,
  Message,
  MessageRole,
  ProviderType,
  SteeringApplyMode,
  SteeringStatus,
  SteeringUpdate,
  Thread,
  ThreadKind,
  ThreadStatus,
  ToolCallSpec,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class OrchestratorDB {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    this.seedDefaultRules();
  }

  static inMemory(): OrchestratorDB {
    return new OrchestratorDB(':memory:');
  }

  static inDir(dataDir: string): OrchestratorDB {
    return new OrchestratorDB(path.join(dataDir, 'orchestrator.sqlite'));
  }

  close(): void {
    this.db.close();
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        parent_thread_id TEXT NULL,
        forked_from_message_id TEXT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        pause_requested INTEGER NOT NULL DEFAULT 0,
        step_index INTEGER NOT NULL DEFAULT 0,
        active_tool_name TEXT NULL,
        active_tool_call_id TEXT NULL,
        checkin_notified INTEGER NOT NULL DEFAULT 0,
        completion_notified INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls_json TEXT NULL,
        tool_call_id TEXT NULL,
        tool_name TEXT NULL,
        metadata_json TEXT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        last_message_id TEXT NULL,
        reason TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS steering_updates (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        source_thread_id TEXT NULL,
        content TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        applied_at TEXT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS impact_alerts (
        id TEXT PRIMARY KEY,
        source_thread_id TEXT NOT NULL,
        target_thread_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        directive TEXT NOT NULL,
        reason TEXT NOT NULL,
        confidence REAL NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT NULL
      );

      CREATE TABLE IF NOT EXISTS confirmation_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        tool_pattern TEXT NOT NULL,
        arg_pattern TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        thread_id TEXT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS confirmation_gates (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        rule_id TEXT NULL,
        rule_name TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        tweaked_args_json TEXT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        resolution_note TEXT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        transport TEXT NOT NULL,
        command TEXT NOT NULL DEFAULT '',
        args_json TEXT NOT NULL DEFAULT '[]',
        env_json TEXT NOT NULL DEFAULT '{}',
        url TEXT NOT NULL DEFAULT '',
        headers_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'disconnected',
        last_error TEXT NULL,
        tools_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_connectors (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        endpoint_url TEXT NOT NULL DEFAULT '',
        auth_header TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_status TEXT NULL,
        last_error TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages(thread_id, seq);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_thread ON checkpoints(thread_id, step_index);
      CREATE INDEX IF NOT EXISTS idx_steering_thread ON steering_updates(thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_gates_thread ON confirmation_gates(thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_impacts_status ON impact_alerts(status);
    `);

    // Backfill newer columns on pre-existing local SQLite databases
    this.ensureColumn('threads', 'checkin_notified', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('threads', 'completion_notified', 'INTEGER NOT NULL DEFAULT 0');

    // On daemon restart, recover any active thread cleanly to PAUSED so user can resume from checkpoint
    const ts = nowIso();
    this.db.prepare(
      `UPDATE threads SET status = 'PAUSED', pause_requested = 0, active_tool_name = NULL, active_tool_call_id = NULL, updated_at = ?
       WHERE status IN ('RUNNING', 'PAUSING')`
    ).run(ts);
  }

  private seedDefaultRules(): void {
    const existing = this.db.prepare('SELECT COUNT(*) AS cnt FROM confirmation_rules').get() as { cnt: number };
    if (existing.cnt > 0) return;

    const defaults = [
      {
        id: 'rule_destructive_shell',
        name: 'Destructive shell command',
        toolPattern: '^run_command$',
        argPattern: '(rm\\s+-rf|git\\s+reset\\s+--hard|git\\s+clean\\s+-fd|drop\\s+table|mkfs|shutdown|reboot)',
      },
      {
        id: 'rule_git_push',
        name: 'Git push / force push',
        toolPattern: '^run_command$',
        argPattern: 'git\\s+push\\b',
      },
      {
        id: 'rule_protected_files',
        name: 'Modify protected or auth/env files',
        toolPattern: '^(write_file|edit_file)$',
        argPattern: '(\\.env|auth|middleware|secrets|credentials|package\\.json)',
      },
    ];
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO confirmation_rules (id, name, tool_pattern, arg_pattern, enabled, is_builtin, thread_id, created_at)
       VALUES (?, ?, ?, ?, 1, 1, NULL, ?)`
    );
    for (const r of defaults) {
      stmt.run(r.id, r.name, r.toolPattern, r.argPattern, ts);
    }
  }

  // ---- Threads ----

  private mapThread(row: Record<string, unknown>): Thread {
    return {
      id: String(row.id),
      title: String(row.title),
      goal: String(row.goal ?? ''),
      kind: row.kind as ThreadKind,
      status: row.status as ThreadStatus,
      parentThreadId: row.parent_thread_id ? String(row.parent_thread_id) : null,
      forkedFromMessageId: row.forked_from_message_id ? String(row.forked_from_message_id) : null,
      provider: row.provider as ProviderType,
      model: String(row.model),
      pauseRequested: Boolean(row.pause_requested),
      stepIndex: Number(row.step_index ?? 0),
      activeToolName: row.active_tool_name ? String(row.active_tool_name) : null,
      activeToolCallId: row.active_tool_call_id ? String(row.active_tool_call_id) : null,
      checkinNotified: Boolean(row.checkin_notified),
      completionNotified: Boolean(row.completion_notified),
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createThread(input: {
    id?: string;
    title: string;
    goal?: string;
    kind: ThreadKind;
    provider: ProviderType;
    model: string;
    parentThreadId?: string | null;
    forkedFromMessageId?: string | null;
    status?: ThreadStatus;
  }): Thread {
    const id = input.id ?? newId('thr');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO threads (id, title, goal, kind, status, parent_thread_id, forked_from_message_id, provider, model, pause_requested, step_index, checkin_notified, completion_notified, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`
    ).run(
      id,
      input.title,
      input.goal ?? '',
      input.kind,
      input.status ?? 'IDLE',
      input.parentThreadId ?? null,
      input.forkedFromMessageId ?? null,
      input.provider,
      input.model,
      ts,
      ts
    );
    return this.getThread(id)!;
  }

  getThread(id: string): Thread | null {
    const row = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapThread(row) : null;
  }

  listThreads(): Thread[] {
    const rows = this.db.prepare('SELECT * FROM threads ORDER BY updated_at DESC, created_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapThread(r));
  }

  updateThread(
    id: string,
    patch: Partial<{
      title: string;
      goal: string;
      status: ThreadStatus;
      provider: ProviderType;
      model: string;
      pauseRequested: boolean;
      stepIndex: number;
      activeToolName: string | null;
      activeToolCallId: string | null;
      checkinNotified: boolean;
      completionNotified: boolean;
      errorMessage: string | null;
    }>
  ): Thread | null {
    const current = this.getThread(id);
    if (!current) return null;
    const next = {
      title: patch.title ?? current.title,
      goal: patch.goal ?? current.goal,
      status: patch.status ?? current.status,
      provider: patch.provider ?? current.provider,
      model: patch.model ?? current.model,
      pauseRequested: patch.pauseRequested ?? current.pauseRequested,
      stepIndex: patch.stepIndex ?? current.stepIndex,
      activeToolName: patch.activeToolName === undefined ? current.activeToolName : patch.activeToolName,
      activeToolCallId: patch.activeToolCallId === undefined ? current.activeToolCallId : patch.activeToolCallId,
      checkinNotified: patch.checkinNotified ?? current.checkinNotified,
      completionNotified: patch.completionNotified ?? current.completionNotified,
      errorMessage: patch.errorMessage === undefined ? current.errorMessage : patch.errorMessage,
    };
    const ts = nowIso();
    this.db.prepare(
      `UPDATE threads SET title = ?, goal = ?, status = ?, provider = ?, model = ?, pause_requested = ?, step_index = ?, active_tool_name = ?, active_tool_call_id = ?, checkin_notified = ?, completion_notified = ?, error_message = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      next.title,
      next.goal,
      next.status,
      next.provider,
      next.model,
      next.pauseRequested ? 1 : 0,
      next.stepIndex,
      next.activeToolName,
      next.activeToolCallId,
      next.checkinNotified ? 1 : 0,
      next.completionNotified ? 1 : 0,
      next.errorMessage,
      ts,
      id
    );
    return this.getThread(id);
  }

  deleteThread(id: string): boolean {
    const res = this.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Messages ----

  private mapMessage(row: Record<string, unknown>): Message {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      role: row.role as MessageRole,
      content: String(row.content),
      toolCalls: parseJson<ToolCallSpec[] | null>(row.tool_calls_json as string | null, null),
      toolCallId: row.tool_call_id ? String(row.tool_call_id) : null,
      toolName: row.tool_name ? String(row.tool_name) : null,
      metadata: parseJson<Record<string, unknown> | null>(row.metadata_json as string | null, null),
      createdAt: String(row.created_at),
    };
  }

  addMessage(input: {
    id?: string;
    threadId: string;
    role: MessageRole;
    content: string;
    toolCalls?: ToolCallSpec[] | null;
    toolCallId?: string | null;
    toolName?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Message {
    const id = input.id ?? newId('msg');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO messages (id, thread_id, role, content, tool_calls_json, tool_call_id, tool_name, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.threadId,
      input.role,
      input.content,
      input.toolCalls ? JSON.stringify(input.toolCalls) : null,
      input.toolCallId ?? null,
      input.toolName ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      ts
    );
    this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(ts, input.threadId);
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapMessage(row);
  }

  listMessages(threadId: string): Message[] {
    const rows = this.db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY seq ASC').all(threadId) as Record<string, unknown>[];
    return rows.map((r) => this.mapMessage(r));
  }

  copyMessagesForFork(sourceThreadId: string, targetThreadId: string, upToMessageId?: string | null): number {
    const sourceMessages = this.listMessages(sourceThreadId);
    let slice = sourceMessages;
    if (upToMessageId) {
      const idx = sourceMessages.findIndex((m) => m.id === upToMessageId);
      if (idx !== -1) {
        slice = sourceMessages.slice(0, idx + 1);
      }
    }
    for (const msg of slice) {
      this.addMessage({
        threadId: targetThreadId,
        role: msg.role,
        content: msg.content,
        toolCalls: msg.toolCalls,
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        metadata: {
          ...(msg.metadata ?? {}),
          forkedFromThreadId: sourceThreadId,
          forkedFromMessageId: msg.id,
        },
      });
    }
    return slice.length;
  }

  // ---- Checkpoints ----

  private mapCheckpoint(row: Record<string, unknown>): Checkpoint {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      stepIndex: Number(row.step_index),
      messageCount: Number(row.message_count),
      lastMessageId: row.last_message_id ? String(row.last_message_id) : null,
      reason: String(row.reason),
      stateJson: parseJson<Record<string, unknown>>(row.state_json as string, {}),
      createdAt: String(row.created_at),
    };
  }

  createCheckpoint(input: {
    threadId: string;
    stepIndex: number;
    messageCount: number;
    lastMessageId: string | null;
    reason: string;
    stateJson?: Record<string, unknown>;
  }): Checkpoint {
    const id = newId('ckpt');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO checkpoints (id, thread_id, step_index, message_count, last_message_id, reason, state_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.threadId,
      input.stepIndex,
      input.messageCount,
      input.lastMessageId,
      input.reason,
      JSON.stringify(input.stateJson ?? {}),
      ts
    );
    const row = this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapCheckpoint(row);
  }

  listCheckpoints(threadId: string): Checkpoint[] {
    const rows = this.db.prepare(
      'SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY created_at DESC'
    ).all(threadId) as Record<string, unknown>[];
    return rows.map((r) => this.mapCheckpoint(r));
  }

  // ---- Steering Updates ----

  private mapSteering(row: Record<string, unknown>): SteeringUpdate {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      sourceThreadId: row.source_thread_id ? String(row.source_thread_id) : null,
      content: String(row.content),
      mode: row.mode as SteeringApplyMode,
      status: row.status as SteeringStatus,
      createdAt: String(row.created_at),
      appliedAt: row.applied_at ? String(row.applied_at) : null,
    };
  }

  enqueueSteering(input: {
    threadId: string;
    sourceThreadId?: string | null;
    content: string;
    mode: SteeringApplyMode;
  }): SteeringUpdate {
    const id = newId('steer');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO steering_updates (id, thread_id, source_thread_id, content, mode, status, created_at, applied_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)`
    ).run(id, input.threadId, input.sourceThreadId ?? null, input.content, input.mode, ts);
    const row = this.db.prepare('SELECT * FROM steering_updates WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapSteering(row);
  }

  listSteering(threadId: string, onlyPending = false): SteeringUpdate[] {
    const rows = (
      onlyPending
        ? this.db.prepare("SELECT * FROM steering_updates WHERE thread_id = ? AND status = 'pending' ORDER BY created_at ASC").all(threadId)
        : this.db.prepare('SELECT * FROM steering_updates WHERE thread_id = ? ORDER BY created_at ASC').all(threadId)
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapSteering(r));
  }

  markSteeringApplied(id: string): SteeringUpdate | null {
    const ts = nowIso();
    this.db.prepare("UPDATE steering_updates SET status = 'applied', applied_at = ? WHERE id = ?").run(ts, id);
    const row = this.db.prepare('SELECT * FROM steering_updates WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSteering(row) : null;
  }

  cancelSteering(id: string): SteeringUpdate | null {
    this.db.prepare("UPDATE steering_updates SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id);
    const row = this.db.prepare('SELECT * FROM steering_updates WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSteering(row) : null;
  }

  // ---- Impact Alerts ----

  private mapImpact(row: Record<string, unknown>): ImpactAlert {
    return {
      id: String(row.id),
      sourceThreadId: String(row.source_thread_id),
      targetThreadId: String(row.target_thread_id),
      summary: String(row.summary),
      directive: String(row.directive),
      reason: String(row.reason),
      confidence: Number(row.confidence),
      status: row.status as ImpactStatus,
      createdAt: String(row.created_at),
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    };
  }

  createImpactAlert(input: {
    sourceThreadId: string;
    targetThreadId: string;
    summary: string;
    directive: string;
    reason: string;
    confidence: number;
  }): ImpactAlert {
    const id = newId('imp');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO impact_alerts (id, source_thread_id, target_thread_id, summary, directive, reason, confidence, status, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL)`
    ).run(id, input.sourceThreadId, input.targetThreadId, input.summary, input.directive, input.reason, input.confidence, ts);
    const row = this.db.prepare('SELECT * FROM impact_alerts WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapImpact(row);
  }

  getImpactAlert(id: string): ImpactAlert | null {
    const row = this.db.prepare('SELECT * FROM impact_alerts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapImpact(row) : null;
  }

  listImpactAlerts(): ImpactAlert[] {
    const rows = this.db.prepare('SELECT * FROM impact_alerts ORDER BY created_at DESC LIMIT 50').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapImpact(r));
  }

  resolveImpactAlert(id: string, status: ImpactStatus): ImpactAlert | null {
    const ts = nowIso();
    this.db.prepare('UPDATE impact_alerts SET status = ?, resolved_at = ? WHERE id = ?').run(status, ts, id);
    return this.getImpactAlert(id);
  }

  // ---- Confirmation Rules ----

  private mapRule(row: Record<string, unknown>): ConfirmationRule {
    return {
      id: String(row.id),
      name: String(row.name),
      toolPattern: String(row.tool_pattern),
      argPattern: String(row.arg_pattern),
      enabled: Boolean(row.enabled),
      isBuiltin: Boolean(row.is_builtin),
      threadId: row.thread_id ? String(row.thread_id) : null,
      createdAt: String(row.created_at),
    };
  }

  listRules(): ConfirmationRule[] {
    const rows = this.db.prepare('SELECT * FROM confirmation_rules ORDER BY is_builtin DESC, created_at ASC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapRule(r));
  }

  createRule(input: { name: string; toolPattern: string; argPattern: string; threadId?: string | null; enabled?: boolean }): ConfirmationRule {
    const id = newId('rule');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO confirmation_rules (id, name, tool_pattern, arg_pattern, enabled, is_builtin, thread_id, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(id, input.name, input.toolPattern, input.argPattern, input.enabled === false ? 0 : 1, input.threadId ?? null, ts);
    const row = this.db.prepare('SELECT * FROM confirmation_rules WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapRule(row);
  }

  toggleRule(id: string, enabled: boolean): ConfirmationRule | null {
    this.db.prepare('UPDATE confirmation_rules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    const row = this.db.prepare('SELECT * FROM confirmation_rules WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRule(row) : null;
  }

  deleteRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM confirmation_rules WHERE id = ? AND is_builtin = 0').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Confirmation Gates ----

  private mapGate(row: Record<string, unknown>): ConfirmationGate {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      ruleId: row.rule_id ? String(row.rule_id) : null,
      ruleName: String(row.rule_name),
      toolCallId: String(row.tool_call_id),
      toolName: String(row.tool_name),
      args: parseJson<Record<string, unknown>>(row.args_json as string, {}),
      tweakedArgs: parseJson<Record<string, unknown> | null>(row.tweaked_args_json as string | null, null),
      reason: String(row.reason),
      status: row.status as GateStatus,
      resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
      createdAt: String(row.created_at),
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    };
  }

  createGate(input: {
    threadId: string;
    ruleId: string | null;
    ruleName: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    reason: string;
  }): ConfirmationGate {
    const id = newId('gate');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO confirmation_gates (id, thread_id, rule_id, rule_name, tool_call_id, tool_name, args_json, tweaked_args_json, reason, status, resolution_note, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'pending', NULL, ?, NULL)`
    ).run(id, input.threadId, input.ruleId, input.ruleName, input.toolCallId, input.toolName, JSON.stringify(input.args), input.reason, ts);
    const row = this.db.prepare('SELECT * FROM confirmation_gates WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapGate(row);
  }

  getGate(id: string): ConfirmationGate | null {
    const row = this.db.prepare('SELECT * FROM confirmation_gates WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapGate(row) : null;
  }

  listGates(threadId?: string, onlyPending = false): ConfirmationGate[] {
    let sql = 'SELECT * FROM confirmation_gates';
    const params: string[] = [];
    const clauses: string[] = [];
    if (threadId) {
      clauses.push('thread_id = ?');
      params.push(threadId);
    }
    if (onlyPending) {
      clauses.push("status = 'pending'");
    }
    if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC LIMIT 100';
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapGate(r));
  }

  resolveGate(id: string, status: GateStatus, tweakedArgs: Record<string, unknown> | null, note: string | null): ConfirmationGate | null {
    const ts = nowIso();
    this.db.prepare(
      'UPDATE confirmation_gates SET status = ?, tweaked_args_json = ?, resolution_note = ?, resolved_at = ? WHERE id = ?'
    ).run(status, tweakedArgs ? JSON.stringify(tweakedArgs) : null, note, ts, id);
    return this.getGate(id);
  }

  // ---- KV Settings ----

  getSetting<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value_json FROM kv_settings WHERE key = ?').get(key) as { value_json: string } | undefined;
    return row ? parseJson<T | null>(row.value_json, null) : null;
  }

  setSetting(key: string, value: unknown): void {
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO kv_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(key, JSON.stringify(value), ts);
  }

  // ---- MCP Servers ----

  private mapMcpServer(row: Record<string, unknown>): {
    publicServer: McpServer;
    env: Record<string, string>;
    headers: Record<string, string>;
  } {
    const env = parseJson<Record<string, string>>(row.env_json as string, {});
    const headers = parseJson<Record<string, string>>(row.headers_json as string, {});
    return {
      env,
      headers,
      publicServer: {
        id: String(row.id),
        name: String(row.name),
        slug: String(row.slug),
        transport: row.transport as McpTransport,
        command: String(row.command ?? ''),
        args: parseJson<string[]>(row.args_json as string, []),
        envKeys: Object.keys(env),
        url: String(row.url ?? ''),
        headerKeys: Object.keys(headers),
        enabled: Boolean(row.enabled),
        status: (row.status as McpStatus) || 'disconnected',
        lastError: row.last_error ? String(row.last_error) : null,
        tools: parseJson<McpToolInfo[]>(row.tools_json as string, []),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      },
    };
  }

  createMcpServer(input: {
    name: string;
    slug: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    enabled?: boolean;
  }): McpServer {
    const id = newId('mcp');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO mcp_servers (id, name, slug, transport, command, args_json, env_json, url, headers_json, enabled, status, last_error, tools_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'disconnected', NULL, '[]', ?, ?)`
    ).run(
      id,
      input.name,
      input.slug,
      input.transport,
      input.command ?? '',
      JSON.stringify(input.args ?? []),
      JSON.stringify(input.env ?? {}),
      input.url ?? '',
      JSON.stringify(input.headers ?? {}),
      input.enabled === false ? 0 : 1,
      ts,
      ts
    );
    return this.getMcpServerInternal(id)!.publicServer;
  }

  getMcpServerInternal(id: string) {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMcpServer(row) : null;
  }

  listMcpServers(): McpServer[] {
    const rows = this.db.prepare('SELECT * FROM mcp_servers ORDER BY created_at ASC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapMcpServer(r).publicServer);
  }

  updateMcpServerStatus(id: string, status: McpStatus, lastError: string | null, tools?: McpToolInfo[]): McpServer | null {
    const ts = nowIso();
    if (tools) {
      this.db.prepare('UPDATE mcp_servers SET status = ?, last_error = ?, tools_json = ?, updated_at = ? WHERE id = ?').run(
        status,
        lastError,
        JSON.stringify(tools),
        ts,
        id
      );
    } else {
      this.db.prepare('UPDATE mcp_servers SET status = ?, last_error = ?, updated_at = ? WHERE id = ?').run(
        status,
        lastError,
        ts,
        id
      );
    }
    return this.getMcpServerInternal(id)?.publicServer ?? null;
  }

  deleteMcpServer(id: string): boolean {
    const res = this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Agent Connectors ----

  private mapAgentConnector(row: Record<string, unknown>): { publicConnector: AgentConnector; authHeader: string } {
    const authHeader = String(row.auth_header ?? '');
    return {
      authHeader,
      publicConnector: {
        id: String(row.id),
        name: String(row.name),
        slug: String(row.slug),
        kind: row.kind as ConnectorAgentKind,
        description: String(row.description ?? ''),
        endpointUrl: String(row.endpoint_url ?? ''),
        hasAuthHeader: authHeader.length > 0,
        enabled: Boolean(row.enabled),
        lastStatus: row.last_status ? String(row.last_status) : null,
        lastError: row.last_error ? String(row.last_error) : null,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      },
    };
  }

  createAgentConnector(input: {
    name: string;
    slug: string;
    kind: ConnectorAgentKind;
    description?: string;
    endpointUrl: string;
    authHeader?: string;
    enabled?: boolean;
  }): AgentConnector {
    const id = newId('conn');
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO agent_connectors (id, name, slug, kind, description, endpoint_url, auth_header, enabled, last_status, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
    ).run(
      id,
      input.name,
      input.slug,
      input.kind,
      input.description ?? '',
      input.endpointUrl,
      input.authHeader ?? '',
      input.enabled === false ? 0 : 1,
      ts,
      ts
    );
    return this.getAgentConnectorInternal(id)!.publicConnector;
  }

  getAgentConnectorInternal(id: string) {
    const row = this.db.prepare('SELECT * FROM agent_connectors WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAgentConnector(row) : null;
  }

  listAgentConnectors(): AgentConnector[] {
    const rows = this.db.prepare('SELECT * FROM agent_connectors ORDER BY created_at ASC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapAgentConnector(r).publicConnector);
  }

  toggleAgentConnector(id: string, enabled: boolean): AgentConnector | null {
    const ts = nowIso();
    this.db.prepare('UPDATE agent_connectors SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, ts, id);
    return this.getAgentConnectorInternal(id)?.publicConnector ?? null;
  }

  updateAgentConnectorStatus(id: string, lastStatus: string | null, lastError: string | null): AgentConnector | null {
    const ts = nowIso();
    this.db.prepare('UPDATE agent_connectors SET last_status = ?, last_error = ?, updated_at = ? WHERE id = ?').run(
      lastStatus,
      lastError,
      ts,
      id
    );
    return this.getAgentConnectorInternal(id)?.publicConnector ?? null;
  }

  deleteAgentConnector(id: string): boolean {
    const res = this.db.prepare('DELETE FROM agent_connectors WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }
}
