import { useEffect, useState } from 'react';
import { Check, Copy, Settings, Terminal, X } from 'lucide-react';
import { api } from '../api';
import type { ProviderSettings, ProviderType } from '../types';

interface SettingsModalProps {
  settings: ProviderSettings;
  onClose: () => void;
}

export function SettingsModal({ settings, onClose }: SettingsModalProps) {
  const [defaultProvider, setDefaultProvider] = useState<ProviderType>(settings.defaultProvider);
  const [mockStepDelayMs, setMockStepDelayMs] = useState(settings.mockStepDelayMs);
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState(settings.openaiBaseUrl);
  const [openaiModel, setOpenaiModel] = useState(settings.openaiModel);
  const [openaiApiKey, setOpenaiApiKey] = useState('');
  const [anthropicModel, setAnthropicModel] = useState(settings.anthropicModel);
  const [anthropicApiKey, setAnthropicApiKey] = useState('');
  const [geminiModel, setGeminiModel] = useState(settings.geminiModel);
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState(settings.ollamaBaseUrl);
  const [ollamaModel, setOllamaModel] = useState(settings.ollamaModel);
  const [routerProvider, setRouterProvider] = useState(settings.routerProvider);
  const [snippets, setSnippets] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.getSettings().then((res) => setSnippets(res.cliSnippets)).catch(() => {});
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      await api.updateSettings({
        defaultProvider,
        mockStepDelayMs: Number(mockStepDelayMs),
        openaiBaseUrl,
        openaiModel,
        openaiApiKey: openaiApiKey || undefined,
        anthropicModel,
        anthropicApiKey: anthropicApiKey || undefined,
        geminiModel,
        geminiApiKey: geminiApiKey || undefined,
        ollamaBaseUrl,
        ollamaModel,
        routerProvider,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const copy = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(''), 1500);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-white">Providers, Router & CLI Hooks</h3>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] text-slate-400">Default Provider</label>
              <select
                value={defaultProvider}
                onChange={(e) => setDefaultProvider(e.target.value as ProviderType)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-slate-100"
              >
                <option value="mock">Demo (Simulated Agent)</option>
                <option value="openai">OpenAI / Compatible</option>
                <option value="anthropic">Anthropic Claude</option>
                <option value="gemini">Google Gemini</option>
                <option value="ollama">Ollama (Local)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-slate-400">Auto-Router Mode</label>
              <select
                value={routerProvider}
                onChange={(e) => setRouterProvider(e.target.value as typeof routerProvider)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-slate-100"
              >
                <option value="auto">Auto (LLM if key set, else heuristic)</option>
                <option value="heuristic">Heuristic (Instant, offline)</option>
                <option value="gemini">Gemini Flash</option>
                <option value="openai">OpenAI Mini</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-slate-400">Demo Step Delay (ms)</label>
              <input
                type="number"
                min={0}
                max={5000}
                value={mockStepDelayMs}
                onChange={(e) => setMockStepDelayMs(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-slate-100"
              />
            </div>
          </div>

          <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
            <div className="font-semibold text-slate-200">API Keys (held in daemon memory only, never persisted to SQLite)</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="password"
                value={openaiApiKey}
                onChange={(e) => setOpenaiApiKey(e.target.value)}
                placeholder={settings.openaiApiKeySet ? 'OPENAI_API_KEY (already set)' : 'OPENAI_API_KEY'}
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
              />
              <input
                value={openaiModel}
                onChange={(e) => setOpenaiModel(e.target.value)}
                placeholder="OpenAI model"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100"
              />
              <input
                value={openaiBaseUrl}
                onChange={(e) => setOpenaiBaseUrl(e.target.value)}
                placeholder="OpenAI base URL"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100 sm:col-span-2"
              />
              <input
                type="password"
                value={anthropicApiKey}
                onChange={(e) => setAnthropicApiKey(e.target.value)}
                placeholder={settings.anthropicApiKeySet ? 'ANTHROPIC_API_KEY (already set)' : 'ANTHROPIC_API_KEY'}
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
              />
              <input
                value={anthropicModel}
                onChange={(e) => setAnthropicModel(e.target.value)}
                placeholder="Anthropic model"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100"
              />
              <input
                type="password"
                value={geminiApiKey}
                onChange={(e) => setGeminiApiKey(e.target.value)}
                placeholder={settings.geminiApiKeySet ? 'GEMINI_API_KEY (already set)' : 'GEMINI_API_KEY'}
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-100"
              />
              <input
                value={geminiModel}
                onChange={(e) => setGeminiModel(e.target.value)}
                placeholder="Gemini model"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100"
              />
              <input
                value={ollamaBaseUrl}
                onChange={(e) => setOllamaBaseUrl(e.target.value)}
                placeholder="Ollama Base URL"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100"
              />
              <input
                value={ollamaModel}
                onChange={(e) => setOllamaModel(e.target.value)}
                placeholder="Ollama model"
                className="rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-slate-100"
              />
            </div>
          </div>

          <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
            <div className="flex items-center gap-2 font-semibold text-amber-300">
              <Terminal className="h-3.5 w-3.5" />
              Phase 3: External CLI Agent Hooks (Claude Code / OpenCode / Antigravity)
            </div>
            <p className="text-[11px] text-slate-400">
              Sandbox root: <code className="font-mono text-slate-200">{settings.sandboxDir}</code>
            </p>
            {snippets.claudeCodeHooksJson && (
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-slate-300">
                  <span>PreToolUse / PostToolUse Hook Config</span>
                  <button
                    onClick={() => copy('hooks', snippets.claudeCodeHooksJson)}
                    className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200"
                  >
                    {copiedKey === 'hooks' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === 'hooks' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <pre className="max-h-36 overflow-auto rounded-lg bg-slate-950 p-2 font-mono text-[10px] text-slate-300">
                  {snippets.claudeCodeHooksJson}
                </pre>
              </div>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            onClick={onClose}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            disabled={saving}
            onClick={() => void save()}
            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            Save Settings
          </button>
        </div>
      </div>
    </div>
  );
}
