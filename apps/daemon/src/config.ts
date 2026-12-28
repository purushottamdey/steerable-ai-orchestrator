import fs from 'node:fs';
import path from 'node:path';
import type { ProviderSettings, ProviderType } from './types.js';

export interface RuntimeSecrets {
  openaiApiKey: string;
  anthropicApiKey: string;
  geminiApiKey: string;
}

export interface DaemonConfig {
  host: string;
  port: number;
  dataDir: string;
  sandboxDir: string;
  secrets: RuntimeSecrets;
  settings: ProviderSettings;
}

function loadDotEnv(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function resolveRepoRoot(): string {
  // Works whether running from repo root or apps/daemon
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, 'apps', 'daemon'))) {
    return cwd;
  }
  if (fs.existsSync(path.join(cwd, '..', '..', 'apps', 'daemon'))) {
    return path.resolve(cwd, '..', '..');
  }
  return cwd;
}

function parseProvider(value: string | undefined): ProviderType {
  if (value === 'openai' || value === 'anthropic' || value === 'gemini' || value === 'ollama') {
    return value;
  }
  return 'mock';
}

export function loadConfig(): DaemonConfig {
  const repoRoot = resolveRepoRoot();
  const dotenv = loadDotEnv(path.join(repoRoot, '.env'));
  const get = (key: string, fallback = '') => process.env[key] ?? dotenv[key] ?? fallback;

  const dataDir = path.resolve(repoRoot, get('DATA_DIR', './data'));
  const sandboxDir = path.resolve(repoRoot, get('SANDBOX_DIR', './.orchestrator-sandbox'));

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sandboxDir, { recursive: true });

  const secrets: RuntimeSecrets = {
    openaiApiKey: get('OPENAI_API_KEY'),
    anthropicApiKey: get('ANTHROPIC_API_KEY'),
    geminiApiKey: get('GEMINI_API_KEY'),
  };

  const settings: ProviderSettings = {
    defaultProvider: parseProvider(get('DEFAULT_PROVIDER', 'mock')),
    mockStepDelayMs: Number(get('MOCK_STEP_DELAY_MS', '2200')) || 2200,
    sandboxDir,
    openaiBaseUrl: get('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    openaiModel: get('OPENAI_MODEL', 'gpt-4o-mini'),
    openaiApiKeySet: Boolean(secrets.openaiApiKey),
    anthropicModel: get('ANTHROPIC_MODEL', 'claude-3-5-haiku-latest'),
    anthropicApiKeySet: Boolean(secrets.anthropicApiKey),
    geminiModel: get('GEMINI_MODEL', 'gemini-2.0-flash'),
    geminiApiKeySet: Boolean(secrets.geminiApiKey),
    ollamaBaseUrl: get('OLLAMA_BASE_URL', 'http://127.0.0.1:11434'),
    ollamaModel: get('OLLAMA_MODEL', 'qwen2.5:3b'),
    routerProvider: 'auto',
  };

  return {
    host: get('HOST', '127.0.0.1'),
    port: Number(get('PORT', '4317')) || 4317,
    dataDir,
    sandboxDir,
    secrets,
    settings,
  };
}

export function defaultModelForProvider(provider: ProviderType, settings: ProviderSettings): string {
  switch (provider) {
    case 'openai':
      return settings.openaiModel;
    case 'anthropic':
      return settings.anthropicModel;
    case 'gemini':
      return settings.geminiModel;
    case 'ollama':
      return settings.ollamaModel;
    case 'mock':
    default:
      return 'demo-agent-v1';
  }
}
