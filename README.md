# Steerable Multi-Thread AI Orchestrator

A universal, cross-AI concurrent orchestrator with a clean, **single-chat ChatGPT-style interface** where multi-step background tasks run inside expandable inline frames—and can be safely paused, steered, or approved at exact tool boundaries without interrupting your flow.

> Full specification & roadmap: **[`docs/REQUIREMENTS.md`](./docs/REQUIREMENTS.md)**

---

## What Is This?

**Steerable Multi-Thread AI Orchestrator** is a local-first full-stack workbench (Node.js + TypeScript + SQLite + React) that lets you:

- Keep **one normal vertical conversation stream** with a **single input box**.
- Run **long-running, multi-step AI tasks in the background** inside a compact, live-streaming **inline task frame** bounded by two horizontal divider lines.
- **Maximize (`⤢`)** any task into a full-screen overlay to inspect tool outputs, SQLite checkpoints, confirmation gates, or steer it directly—then minimize right back to your chat.
- Connect **any LLM provider** (**Gemini, OpenAI / compatible, Anthropic, Ollama**, or the built-in **Demo agent**), **MCP servers** (stdio & HTTP), **external A2A / Webhook connector agents**, and **CLI coding agents** (Claude Code, OpenCode, Antigravity hooks).

---

## Why We Made It

Modern AI interfaces (ChatGPT, Claude, OpenCode, Antigravity, etc.) force a **linear, single-threaded workflow**:

- While an AI agent is busy refactoring code or running multi-step tools, your chat is effectively blocked.
- Asking a quick side question (or helping a teammate) either pollutes the main task's context window or forces you to juggle disconnected browser tabs.
- When you *do* reach a new decision mid-flight (e.g., *"Switch from sessions to JWT"* or *"Ask me before editing auth middleware"*), killing an agent mid-execution risks partial file writes and broken state.

**This project solves that** by matching how humans actually work: multitask freely in one calm chat while background tasks run safely, pause **only** at tool boundaries, persist checkpoints in SQLite, and check in **politely** only after your current reply finishes.

---

## How It Works & Real-World Uses

### 1. Single Chat + Inline Task Frame
- Assign a multi-step task in the single input box (e.g., *"Implement user authentication middleware"*).
- Two horizontal divider lines appear in the stream containing a live **TaskFrame** showing step progress, active tool calls, and status (`RUNNING`, `NEEDS_INPUT`, `HALTED_BY_USER`, `COMPLETED`, `FAILED`).
- Keep asking unrelated or exploratory questions in the main chat—your side discussion never pollutes the background task's context window.

### 2. The "Polite Interruption" State Machine
Instead of interrupting you mid-sentence or nagging repeatedly:

| Task State | Background Behavior | Main Chat Post-Reply Behavior |
|---|---|---|
| `RUNNING` | Executes tools and streams inside the inline frame | **Silent.** Does not interrupt. |
| `NEEDS_INPUT` / `WAITING_CONFIRMATION` | Paused safely at a tool boundary waiting for approval or input | Appends a polite check-in *once* after replying: *"Sorry for interrupting, but the task you assigned previously needs your input. Would you like to see that now, or should I halt it for now and continue after our discussion?"* |
| `HALTED_BY_USER` | Paused silently at your request | **Silent** until you say `"continue the task"` or click **Resume**. |
| `COMPLETED` | All steps finished | Appends a brief one-line completion note once after your next reply. |

### 3. Single-Box Intent Routing
Every message from the single text box is classified against active task states:
- **Start Task** — Launches a new background task inside an inline frame.
- **Direct Answer to Check-In** (e.g., `"Use JWT"`, `"Approve"`, `"Reject"`) — Routes your decision straight into the waiting task and resumes it.
- **Deferral** (e.g., `"Halt for now"`, `"Pause it"`) — Flips the task to `HALTED_BY_USER` silently.
- **Resume** (e.g., `"Continue the task"`) — Restores from the last SQLite checkpoint (never duplicates pending gates).
- **Mid-Task Steering** — Detects directives affecting a running task and asks for confirmation (`Pause & Apply`, `Queue for Safe-Point`, `Ignore`) before injecting at the next tool boundary.
- **Side Chat** — Answers immediately in the main chat with isolated context.

### 4. Safe-Point Interrupts & Human Confirmation Gates
- Running tools are **never killed mid-file-write**.
- Pausing or steering sets `pauseRequested = true`, waits for the active tool to finish and persist its `tool_result`, saves a SQLite checkpoint, injects queued `pendingUpdates[]`, and pauses or resumes cleanly.
- Built-in **Confirmation Rules** pause before destructive shell commands, `git push`, or edits to protected files (`.env`, `auth*`, `middleware*`, `secrets*`, `credentials*`, `package.json`). Rules match protected file paths (not prose content) to avoid false positives, and you can **Approve**, **Tweak Args**, or **Reject** from any view.

### 5. MCP Servers, Connector Agents & CLI Hooks
- **MCP Servers (`stdio` & `http`):** Spawn local MCP subprocesses over JSON-RPC 2.0 or connect to remote Streamable HTTP / SSE MCP servers. Discovered tools are exposed automatically to every LLM provider as `mcp__<server>__<tool>` and obey Safe-Point Interrupts and Confirmation Gates.
- **Connector Agents (`A2A` / `Webhook`):** Register external HTTP/JSON agent endpoints as callable tools (`agent__<slug>`) with enable/disable toggles and a live test ping button.
- **CLI Agent Hooks:** Ready-to-copy `PreToolUse` / `PostToolUse` hooks and steering poll endpoints for Claude Code, OpenCode, and Antigravity:
  - `POST /api/hooks/pre-tool-use`
  - `POST /api/hooks/post-tool-use`
  - `GET  /api/mcp/steering/:threadId`

### Common Use Cases
- **Refactoring while mentoring/answering questions:** Let an agent scaffold/refactor auth in the background while you compare JWT vs sessions or help a colleague in the same chat.
- **Safe autonomous execution:** Keep destructive commands and sensitive file edits gated behind `WAITING_CONFIRMATION` so nothing critical runs without your review.
- **Mid-flight requirement changes:** Change your mind partway through a task and safely steer the agent at the next tool boundary without losing completed work.
- **Multi-tool / multi-agent workflows:** Plug in GitHub/Filesystem/Memory MCP servers, external A2A agents, and local CLI coding agents through one orchestrator daemon.

---

## Quick Start

### Prerequisites
- **Node.js >= 22.13** (uses built-in `node:sqlite` — zero native C++ compilation required)
- **npm**

### Install & Run

```bash
git clone https://github.com/purushottamdey/steerable-ai-orchestrator.git
cd steerable-ai-orchestrator
npm install

# Optional: configure environment variables (or enter API keys in the UI Settings panel)
cp .env.example .env

# Development mode (daemon on :4317 + Vite UI on :5173)
npm run dev

# Production build & start (serves UI + API + WebSocket together at http://127.0.0.1:4317)
npm run build
npm start
```

### Run Tests & Typecheck

```bash
npm run typecheck
npm test
```

> **Works out of the box with no API key:** The default provider is `mock` (Demo Agent), so you can immediately try inline `<TaskFrame />` streaming, Polite Check-Ins, `"Halt for now"` / `"Continue the task"`, Safe-Point steering, and Confirmation Gates before configuring OpenAI, Anthropic, Gemini, or Ollama in **Settings**.

---

## Configuration

API keys can be placed in `.env` (never committed) or entered in **Settings** (held in daemon runtime memory only—never written to SQLite):

| Variable | Purpose | Default |
|---|---|---|
| `HOST` / `PORT` | Daemon bind address & port | `127.0.0.1` / `4317` |
| `DEFAULT_PROVIDER` | `mock` \| `openai` \| `anthropic` \| `gemini` \| `ollama` | `mock` |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | OpenAI or compatible APIs | `gpt-4o-mini` |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | Anthropic Claude API | `claude-3-5-haiku-latest` |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Google Gemini API (e.g. `gemini-2.0-flash` / `gemini-2.5-flash`) | `gemini-2.0-flash` |
| `OLLAMA_BASE_URL` / `OLLAMA_MODEL` | Local Ollama server | `http://127.0.0.1:11434` / `qwen2.5:3b` |
| `SANDBOX_DIR` | Directory where built-in workspace tools operate safely | `./.orchestrator-sandbox` |

---

## Project Structure

```text
apps/
  daemon/
    src/
      index.ts                   # HTTP REST + WebSocket server (+ static UI serving)
      db.ts                      # SQLite schema & CRUD (node:sqlite, WAL mode)
      config.ts                  # Env & runtime provider configuration
      adapters/
        apiAdapter.ts            # OpenAI, Anthropic, Gemini & Ollama HTTP adapters
        mockAdapter.ts           # Built-in Demo Agent for zero-key testing
        cliHookAdapter.ts        # PreToolUse / PostToolUse hook & MCP steering adapter
      connectors/
        mcpManager.ts            # Real stdio & HTTP JSON-RPC 2.0 MCP client manager
        connectorRegistry.ts     # External A2A / Webhook connector agent registry
      orchestrator/
        engine.ts                # Safe-Point Interruptible loop, checkpoints & gates
        politeEngine.ts          # Single-box handler & Polite Interruption state machine
        singleBoxRouter.ts       # Single input box intent router
        router.ts                # Multi-thread intent router
        coordinator.ts           # Cross-thread impact detector
      tools/
        sandboxTools.ts          # Path-jailed workspace tools & confirmation matcher
      test/
        orchestrator.test.ts     # Automated unit & integration tests (8/8 passing)
  web/
    src/
      App.tsx                    # Single ChatGPT-style conversation stream + header
      components/
        TaskFrame.tsx            # Inline divider-bounded live task viewport
        MaximizeModal.tsx        # Full-screen overlay for logs, checkpoints & steering
        ConnectorsModal.tsx      # MCP Servers, Connector Agents & CLI Hooks modal
        GateCard.tsx             # Human-in-the-loop Approve / Tweak / Reject card
        RulesModal.tsx           # Manage confirmation rules & pending approvals
        SettingsModal.tsx        # Provider selection, models & API key configuration
```

---

## Security Notes

- The daemon binds to `127.0.0.1` by default.
- Built-in file tools are path-jailed inside `SANDBOX_DIR` (`.orchestrator-sandbox/`).
- Provider API keys entered via the UI stay in runtime memory only and are never persisted to SQLite.
- MCP auth headers and connector tokens are masked (`envKeys`, `headerKeys`, `hasAuthHeader`) in API and WebSocket responses.
