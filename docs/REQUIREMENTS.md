# Steerable Multi-Thread AI Orchestrator — Requirements & Architecture

## 1. Vision & Problem Statement

Current AI interfaces (ChatGPT, Claude, OpenCode, Antigravity, etc.) force a linear, single-threaded workflow. In real-world work, humans multitask: while working on a primary project, they answer quick questions, brainstorm side topics, mentor teammates, and adjust plans mid-flight based on new decisions.

**Goal:** Build a universal, cross-AI Concurrent Orchestrator with a clean, single-chat ChatGPT-style interface. Background tasks run inside an expandable inline frame bounded by two horizontal lines, while a single input box handles all user messages and coordinates polite, safe-point interruptions.

---

## 2. Core UI & Interaction Design

### 2.1. Single Chat + Inline Task Frame
- **Single Conversation Stream:** All primary chat interactions happen in one familiar vertical ChatGPT-style stream with a single text input box at the bottom.
- **Inline Task Frame:** When a multi-step task starts, two horizontal divider lines appear in the chat stream containing a compact, live-streaming frame showing the task's progress, tool calls, and status badge (`RUNNING`, `NEEDS_INPUT`, `HALTED_BY_USER`, `COMPLETED`, `FAILED`).
- **Maximize View (`⤢`):** Clicking **Maximize** expands that task's frame into a full-screen modal overlay so the user can inspect full logs, view tool results and checkpoints, resolve confirmation gates, or interact directly with the task, then minimize back to the main chat.

### 2.2. Safe-Point Interrupt (Tool-Boundary Pause)
- **No Mid-Tool Corruption:** Running tasks are never killed mid-file-write or mid-tool-execution.
- **Control Flag & Steering Queue:** When a side discussion triggers a change, the daemon sets `pauseRequested = true` and pushes the directive into the task's `pendingUpdates[]` queue.
- **Boundary Interception:** The moment the active tool completes and returns its `tool_result`—and before the LLM selects its next tool—the orchestrator intercepts the loop, saves a SQLite checkpoint, injects the steering update, and either pauses cleanly or resumes from that exact state with full memory of completed work.

### 2.3. The "Polite Interruption" State Machine
Instead of interrupting the user mid-sentence or nagging repeatedly, the orchestrator checks pending task states immediately **after** the main chat finishes answering the user's current message:

| Task State | Background Behavior | Main Chat Post-Reply Behavior |
|---|---|---|
| `RUNNING` | Executes tools and streams logs inside the inline frame. | **Silent.** Does not interrupt. |
| `NEEDS_INPUT` / `WAITING_CONFIRMATION` | Paused at a Safe-Point waiting for user input or confirmation. | Appends a polite check-in once per waiting state: *"Sorry for interrupting, but the task you assigned previously needs your input. Would you like to see that now, or should I halt it for now and continue after our discussion?"* |
| `HALTED_BY_USER` | Paused silently at the user's request. | **Silent** until the user explicitly says `"continue the task"` or clicks **Resume**. |
| `COMPLETED` | All steps finished. | Appends a brief one-line completion note once after the next reply. |

### 2.4. Single Text Box Intent Routing
A lightweight router inspects each message from the single input box along with active task states:
1. **Start Task (`START_TASK`):** Multi-step build/refactor/implement request launches a background task inside an inline frame.
2. **Direct Answer to Check-In (`ANSWER_CHECKIN`):** e.g., `"Use JWT"`, `"Approve"`, `"Reject"` routes the decision directly into the waiting task and resumes it.
3. **Show Task (`SHOW_TASK`):** e.g., `"Show me"`, `"See that now"` opens the Maximize modal for the waiting task.
4. **Deferral (`DEFERRAL`):** e.g., `"Halt for now"` flips the task to `HALTED_BY_USER` and keeps the main chat focused on the current topic.
5. **Resume (`RESUME_TASK`):** e.g., `"Continue the task"` resumes a halted task cleanly from its last checkpoint without duplicating pending confirmation gates.
6. **Mid-Task Steering (`STEER_TASK`):** Detects when a side discussion affects a running task, queues a Safe-Point update, and asks for confirmation (`Pause & Apply`, `Queue for Safe-Point`, `Ignore`) before applying.
7. **Side Question / Unrelated Topic (`SIDE_CHAT`):** Answers immediately in the main chat without polluting any background task's context window.

---

## 3. System Architecture & Extensibility

### 3.1. Cross-AI Provider Adapters
- **API-Based Models:** OpenAI (and compatible endpoints), Anthropic Claude, Google Gemini, and local Ollama — all managed through a stateful tool-calling loop with step-level SQLite checkpointing.
- **Demo Mode (`mock`):** Built-in simulated agent so all flows (inline streaming, Safe-Point Interrupts, Polite Check-Ins, Confirmation Gates) work out of the box with no API key.

### 3.2. MCP Servers, Connector Agents & CLI Hooks
- **MCP Servers (`stdio` & `http`):**
  - Supports local stdio subprocess JSON-RPC 2.0 MCP servers and remote HTTP / Streamable HTTP / SSE MCP servers.
  - Discovers tools automatically (`initialize`, `tools/list`, `tools/call`) and exposes them to all LLM providers as `mcp__<serverSlug>__<toolName>`.
  - Every MCP tool call obeys Safe-Point Interrupts and Confirmation Gates.
- **External Connector Agents (`A2A` / `Webhook`):**
  - Registers external HTTP/JSON agent endpoints as callable tools (`agent__<slug>`) with enable/disable toggles and live test pings.
- **External CLI Agents (Claude Code, OpenCode, Antigravity):**
  - `POST /api/hooks/pre-tool-use` — Holds tool calls for confirmation gates or injects queued steering directives cleanly.
  - `POST /api/hooks/post-tool-use` — Records tool results and saves Safe-Point checkpoints.
  - `GET /api/mcp/steering/:threadId` — Polls pending steering directives and pause flags.

### 3.3. Human-in-the-Loop Confirmation Gates
- Built-in rules protect against destructive shell commands, `git push`, and edits to protected file paths (`.env`, `auth*`, `middleware*`, `secrets*`, `credentials*`, `package.json`).
- Protected-file rules match against the **file path** (not file body text) to prevent false positives on plans or documentation.
- Users can **Approve**, **Tweak Args**, or **Reject** any pending gate, and add custom global or thread-scoped regex rules.

---

## 4. Tech Stack

- **Orchestrator Daemon:** Node.js + TypeScript + `ws` (WebSockets)
- **State & Checkpoints:** SQLite via built-in `node:sqlite` (WAL mode, zero native compilation)
- **Frontend UI:** React 18 + Vite + Tailwind CSS (single-chat stream with `<TaskFrame />`, `<MaximizeModal />`, `<ConnectorsModal />`, `<RulesModal />`, `<SettingsModal />`)
- **Intent & Impact Router:** Fast low-latency heuristic router + optional fast LLM classification

---

## 5. Phased Implementation Roadmap

- [x] **Phase 1 — Interactive Prototype & Interruptible Core:** Single-chat UI with inline `<TaskFrame />`, `<MaximizeModal />`, SQLite checkpointer, and `apiAdapter` with Safe-Point Interrupts.
- [x] **Phase 2 — Single-Box Router & Polite Interruption Engine:** Single-box intent router and post-reply check-in state machine (`RUNNING` / `NEEDS_INPUT` / `HALTED_BY_USER` / `COMPLETED`).
- [x] **Phase 3 — Universal CLI & MCP / Connector Agent Support:** `PreToolUse`/`PostToolUse` CLI hook endpoints, stdio & HTTP JSON-RPC 2.0 MCP client manager, and A2A/Webhook connector agent registry with UI modal.
- [x] **Phase 4 — Cross-Thread Impact Detection & Confirmation Gates:** Automatic impact detection with confirmation banners and rule-based `WAITING_CONFIRMATION` gates (Approve / Tweak / Reject).
- [ ] **Future — PTY Fallback & Browser Bridge:** Optional `node-pty`/`tmux` wrapper fallback for non-hook CLI sessions and a WebSocket browser extension bridge for web-only AI chats (ChatGPT Web / Claude Web).
