import type { OrchestratorDB } from '../db.js';
import type { ToolDefinition, ToolExecutionResult } from '../tools/sandboxTools.js';
import type { AgentConnector } from '../types.js';

/**
 * Registry for external Connector Agents (Webhook / A2A / HTTP agent endpoints).
 * Exposes each enabled connector to the LLM loop as tool `agent__<slug>`.
 */
export class ConnectorRegistry {
  constructor(private readonly db: OrchestratorDB) {}

  listConnectors(): AgentConnector[] {
    return this.db.listAgentConnectors();
  }

  getToolDefinitions(): ToolDefinition[] {
    return this.db
      .listAgentConnectors()
      .filter((c) => c.enabled && c.endpointUrl.trim())
      .map((c) => ({
        name: `agent__${c.slug}`,
        description: `[Connector Agent: ${c.name} (${c.kind})] ${c.description || 'Delegate a subtask to this external agent.'}`.slice(0, 500),
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Task or question to delegate to the connector agent.' },
            context: { type: 'string', description: 'Optional extra context or constraints.' },
          },
          required: ['prompt'],
        },
      }));
  }

  async invoke(connectorId: string, prompt: string, context?: string): Promise<ToolExecutionResult> {
    const start = Date.now();
    const entry = this.db.getAgentConnectorInternal(connectorId);
    if (!entry) {
      return { ok: false, output: `Connector agent not found: ${connectorId}`, durationMs: Date.now() - start };
    }
    const { publicConnector, authHeader } = entry;
    if (!publicConnector.endpointUrl.trim()) {
      return { ok: false, output: `Connector "${publicConnector.name}" has no endpoint URL configured`, durationMs: Date.now() - start };
    }

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authHeader) {
        headers.Authorization = authHeader.includes(' ') ? authHeader : `Bearer ${authHeader}`;
      }

      const res = await fetch(publicConnector.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'steerable-ai-orchestrator',
          connector: publicConnector.slug,
          kind: publicConnector.kind,
          prompt,
          context: context ?? '',
        }),
      });

      const bodyText = await res.text();
      if (!res.ok) {
        const errText = `HTTP ${res.status}: ${bodyText.slice(0, 400)}`;
        this.db.updateAgentConnectorStatus(connectorId, 'error', errText);
        return { ok: false, output: `Connector "${publicConnector.name}" error: ${errText}`, durationMs: Date.now() - start };
      }

      this.db.updateAgentConnectorStatus(connectorId, 'ok', null);
      let output = bodyText;
      try {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>;
        output = String(parsed.output ?? parsed.reply ?? parsed.message ?? parsed.result ?? bodyText);
      } catch {
        // Keep raw text response
      }

      return { ok: true, output: output.slice(0, 16000), durationMs: Date.now() - start };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.updateAgentConnectorStatus(connectorId, 'error', msg);
      return { ok: false, output: `Connector "${publicConnector.name}" failed: ${msg}`, durationMs: Date.now() - start };
    }
  }

  async callPrefixedTool(prefixedName: string, args: Record<string, unknown>): Promise<ToolExecutionResult | null> {
    if (!prefixedName.startsWith('agent__')) return null;
    const slug = prefixedName.slice(7);
    const conn = this.db.listAgentConnectors().find((c) => c.slug === slug);
    if (!conn) {
      return { ok: false, output: `No connector agent found for slug "${slug}"`, durationMs: 0 };
    }
    return this.invoke(conn.id, String(args.prompt ?? ''), typeof args.context === 'string' ? args.context : undefined);
  }
}
