# AgentBus: Cross-Harness Plan (OpenCode ↔ AGY)

## Goal
Make AgentBus harness-agnostic so an **OpenCode** MAIN agent can launch/orchestrate **AGY** sub-agents and vice versa, with identical `agentbus` tool contracts, `~/.agents/.agentbus/` state (`map.json` + `<mainId>/flare.json`), and real-time status updates.

---

## Architecture: Shared `agentbus` MCP Server + Runtime Drivers

```text
  OpenCode (MAIN) ──┐                               ┌──► OpenCode Driver (OpenCode HTTP/SDK API)
                    ├──► Shared agentbus MCP ───────┤
  AGY (MAIN) ───────┘    (map.json + flare.json)    └──► AGY Driver (google-antigravity SDK / agy)
```

### 1. Shared State (`~/.agents/.agentbus/`)
- `map.json`:
  ```json
  [
    {
      "workingDirectory": "/path/to/project",
      "sessionId": "<mainSessionId>",
      "harness": "opencode"
    }
  ]
  ```
- `<mainSessionId>/flare.json`:
  ```json
  [
    {
      "session": "<subSessionId>",
      "name": "frontend",
      "cwd": "/path/to/project/frontend",
      "status": "running",
      "task": "build-login",
      "harness": "agy"
    }
  ]
  ```
- All writes remain serialized (`withFlareLock` / `withMapLock`) and atomic (`atomicWriteJson` with `renameWithRetry` + `os.homedir()` + `normalizeDirPath` for Windows/macOS/Linux compatibility).

### 2. Unified `agentbus` Tool Contract (MCP Server)
Expose `agentbus` via a standalone MCP server usable by both OpenCode and AGY:
- Actions: `send`, `btw`, `create`, `rename`, `delete`, `list` (plus `wait` / `poll` fallback for harnesses that cannot receive pushed turns).
- Optional `harness?: "opencode" | "agy"` parameter on `create` and `send` (defaults to the active MAIN harness).
- Identical `<agent id="main" task="...">...</agent>` input envelope and `<agent id="<name>" task="...">...</agent>` completion/interruption output envelope.

### 3. Pluggable Session Drivers
- **OpenCode Driver**:
  - Connects to the local OpenCode service (`opencode service` HTTP/SDK API).
  - Implements `createSession`, `moveDirectory`, `promptAsync`, `wait`, `generate` (`btw`), `compact`, `remove`, and `getSession`.
- **AGY Driver**:
  - Uses the `google-antigravity` Python SDK (persistent `Conversation` / `LocalAgentConfig`) or headless `agy` CLI.
  - Implements the same driver interface (`createSession`, `prompt`, `wait`, `btw`, `remove`, interruption detection).
- Both drivers update `<mainId>/flare.json` immediately on `create`, `send` (`running`), `completed`, `interrupted`, `rename`, `delete`, and directory changes.

### 4. Thin Harness Adapters

#### OpenCode Adapter (`.opencode/plugins/agentbus/`)
- `tui.tsx` stays unchanged — it already watches `~/.agents/.agentbus/<id>/flare.json` and renders blinking yellow `●` / solid green `●` `AGENTNAME - taskName` in the right sidebar regardless of which harness runs the sub-agent.
- `/agentbus-init` & `context`/`compaction` hooks remain in the OpenCode plugin; tool execution delegates to the shared core/MCP logic.

#### AGY Adapter (`~/.gemini/config/plugins/agentbus/`)
- `plugin.json`: Plugin manifest.
- `rules/AGENTS.md`: Static coordinator instructions (`STATIC_HEAD_SYSTEM_PROMPT` equivalent).
- `mcp_config.json`: Registers the shared `agentbus` MCP server.
- `skills/agentbus-init/SKILL.md`: Checks `map.json` and uses `ask_question` for `Compact` / `New` (`Remove` / `Keep`) / `Cancel` when a MAIN session already exists.
- `hooks.json`: `SessionStart`, `PostToolUse`, and `Stop` hooks to keep `flare.json` statuses synced.
- **AGY Sidecar**: Lightweight HTML/JS panel watching `~/.agents/.agentbus/<id>/flare.json` to display the live status board (opened via `sidecar://` link).

### 5. Completion Notification Across Harnesses
- **When MAIN is OpenCode**: Driver/MCP pushes the `<agent>` completion block into MAIN via OpenCode's `session.prompt` API.
- **When MAIN is AGY**: Since external processes cannot inject a turn into an interactive `agy` CLI session directly, support `agentbus(action="wait")` (blocking wait for next completed sub-agent) or SDK-level callback when running MAIN via the AGY SDK.
