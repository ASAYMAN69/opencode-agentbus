# AgentBus

OpenCode v2 plugin for persistent multi-agent workforce orchestration.

## What it does
- Designates a HEAD coordinator session via `/agentbus-init`.
- Lets the coordinator create, delegate to, and monitor persistent sub-agent sessions using the single `agentbus` tool.
- Shoot-and-forget dispatch with autonomous completion/interruption notifications.
- Per-agent working directories, write scopes, and TUI status indicators.
- Model/provider/effort/agent-mode control per sub-agent (`configure`, plus create/send-time cfg), backed by searchable cached catalogues of models, modes, slash commands, and @-skills (`models`/`modes`/`commands`).
- File attachments (paths, binary included), custom command/skill sending, fork, export-to-file, and compaction for sub-agent sessions.
- Question relay: sub-agent questions raised via the question tool go to MAIN as `status="question"` notifications, answered via `action='answer'`; the sub-agent unblocks and continues the same task.

## Install
1. Copy `.opencode/plugins/agentbus/` to `~/.config/opencode/plugins/agentbus/`.
2. Register in `~/.config/opencode/opencode.json`.
3. Restart OpenCode.

See `HANDOFF.md` for architecture details.