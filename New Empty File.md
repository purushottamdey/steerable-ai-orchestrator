Steerable Multi-Thread AI Orchestrator — Requirements & Architecture
1. Vision & Problem Statement
Current AI interfaces (ChatGPT, Claude, OpenCode, Antigravity, etc.) force a linear, single-threaded workflow. In real-world work, humans multitask: while working on a primary project, they answer quick questions, brainstorm side topics, mentor teammates, and adjust plans mid-flight based on new decisions.
Goal: Build a universal, cross-AI Concurrent Orchestrator that lets users run primary tasks in the background, spin up parallel threads (with or without shared context), and safely steer, pause, or update running tasks mid-execution based on conclusions reached in parallel discussions.
2. Core User Workflows
2.1. Non-Blocking Multitasking & Auto-Forking
￼ Main Thread: Executes long-running or multi-step tasks (e.g., coding, refactoring, research).
￼ Context Fork: Asking a follow-up or side question related to the active task clones the conversation state up to that point into a parallel thread, keeping the main task's context window clean.
￼ Fresh Thread: Unrelated questions (e.g., helping a colleague, personal questions) spawn an isolated thread with zero project context.
￼ Optional Merge-Back: Users can summarize and merge conclusions from a forked thread back into the main thread.
2.2. Cross-Thread Impact Detection
￼ A lightweight background Coordinator monitors parallel discussions against the active goals of running tasks.
￼ When a side discussion concludes something that impacts a running task (e.g., "Switch from sessions to JWT" or "Ask me before editing auth middleware"), the UI surfaces a non-intrusive confirmation banner:
￼ ⁠[ Pause & Apply to Task 1 ]⁠
￼ ⁠[ Queue for Next Safe-Point ]⁠
￼ ⁠[ Ignore ]⁠
2.3. Safe-Point Interrupt (Tool-Boundary Pause)
￼ No Mid-Tool Corruption: Running tasks are never killed mid-file-write or mid-tool-execution.
￼ Control Flag & Steering Queue: When an update is triggered, the daemon sets ⁠pauseRequested = true⁠ and pushes the new directive into the task's ⁠pendingUpdates[]⁠ queue.
￼ Boundary Interception: The moment the active tool completes and returns its ⁠tool_result⁠—and before the LLM selects its next tool—the orchestrator intercepts the loop, saves a checkpoint, injects the steering update, and resumes from that exact state with full memory of completed work.
2.4. Human-in-the-Loop Confirmation Gates
￼ Tasks can be dynamically instructed (or configured via rules) to flip to ⁠WAITING_CONFIRMATION⁠ before executing destructive commands, git pushes, or modifying protected files.
￼ Users can approve, reject, or tweak pending actions from any active thread.
3. System Architecture
Adapter Strategy for Cross-AI Support
1. API-Based Models (OpenAI, Anthropic, Gemini, Ollama): Managed directly via a stateful agent loop with step-level checkpointing and a ⁠steeringQueue⁠ checked at every tool boundary.
2. External CLI Agents (OpenCode, Claude Code, Antigravity):
￼ Primary: Local MCP Proxy or ⁠PreToolUse⁠ / ⁠PostToolUse⁠ hooks that hold the next tool call and inject steering directives cleanly.
￼ Fallback: ⁠node-pty⁠ / ⁠tmux⁠ wrapper that sends a soft abort (⁠ESC⁠) and injects the delta prompt.
3. Web Interfaces (ChatGPT Web / Claude Web — Optional Phase 4): Local WebSocket bridge via a lightweight browser extension.
4. Recommended Tech Stack & Repository Structure
￼ Orchestrator Daemon: Node.js + TypeScript (for ⁠node-pty⁠, MCP proxying, and WebSockets)
￼ State & Checkpoints: SQLite (via Drizzle ORM or Prisma)
￼ Intent & Impact Router: Fast, low-latency model (local Ollama 1.5B–3B, Gemini Flash, or Claude Haiku)
￼ Frontend UI: React / Next.js + Tailwind CSS (wrappable in Tauri or Electron)
5. Phased Implementation Roadmap
￼ [ ] Phase 1 — The Interruptible Core: Build the local daemon, SQLite checkpointer, ⁠apiAdapter⁠ with Safe-Point Interrupts, and a split-screen UI where users can manually pause Task 1 and inject updates from Thread 2.
￼ [ ] Phase 2 — Auto-Router & Coordinator: Add the background LLM router (Continue/Fork/New) and cross-thread impact detector with one-click steering banners.
￼ [ ] Phase 3 — Universal CLI Support: Implement ⁠mcpProxyAdapter⁠ and ⁠ptyAdapter⁠ to control OpenCode, Claude Code, and Antigravity sessions.
￼ [ ] Phase 4 — Confirmation Gates & Web Bridge: Add rule-based ⁠WAITING_CONFIRMATION⁠ gates for sensitive actions and an optional browser extension bridge for web-only AI chats.
