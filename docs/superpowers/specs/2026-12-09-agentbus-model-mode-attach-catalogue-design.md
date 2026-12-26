# AgentBus: Model/Mode Control, Attachments, Session Ops & Searchable Catalogues — Design Spec

- **Date:** 2026-12-09
- **Status:** Draft for user review (not implemented; do not sync to global plugin dir until approved)
- **Plugin:** `.opencode/plugins/agentbus/` (`index.ts`, `tool.ts`, `prompts.ts`, `lifecycle.ts`, `store.ts`, `types.ts`, `tui.tsx`)
- **Scope decision:** One spec, phased implementation plan. OpenCode harness only — the cross-harness AGY driver work in `PLAN.md` is explicitly out of scope for this round.

---

## 1. Problem

MAIN (the HEAD coordinator session) can create/send/btw/rename/delete/interrupt/list sub-agents, but cannot:

1. See or change a sub-agent's **model/provider or effort level** (create silently inherits HEAD's model, `index.ts:73-85`; no override, no variant).
2. Change a sub-agent's **agent mode** (`plan` / `build` / `general` / `explore`…).
3. **Attach files** (binary included, as the web UI allows) to a sub-agent task.
4. **Fork, export, or compact** a sub-agent session.
5. **List or send custom commands** (`/evolve`, `/eval`, plugin commands…) or **@-mention skills** to a sub-agent.
6. **Search/page** any growing list (models, commands, skills) — lists are either absent or raw dumps.

### Verified facts about the live server (OpenCode v2.4.5, probed via `/openapi.json` + `/api/*`)

| Need | Mechanism |
|---|---|
| List models/providers | `GET /api/model` (1,272 models, 15 providers live), `GET /api/provider` — `Model.Info` includes `variants[]` |
| Effort level | **`Model.Ref.variant`** — per-model variant ids (`minimal/low/medium/high/xhigh/max/none` …). There is no separate "effort" field on a session. |
| Change model | `POST /api/session/{id}/model {model:{id, providerID, variant}}` (already used as `ctx.session.switchModel`) |
| Agent mode | `POST /api/session/{id}/agent {agent}` — `plan` and `build` are both real primary agents; `general`/`explore` are subagent-mode |
| List agents/modes | `GET /api/agent` → `{id, name, description, mode}` |
| Attach files | prompt & command bodies accept `files:[{uri}]` — `file://` server path (≤20 MB), `data:` URL, or `media:` ref. This is the web-attach mechanism. |
| @-skills | prompt/command accept `skills:[{id}]` (`Prompt.AgentAttachment` similarly for `@agent`) |
| List commands/skills | `GET /api/command` → **105** entries incl. custom (`eval`, `evolve`, `learn-eval`, `agentbus-init`, plugin commands); `GET /api/skill` → **484** entries |
| Send a command | `POST /api/session/{id}/command {name, text, files?, agents?, skills?, delivery?}` |
| Fork | `POST /api/session/{id}/fork {before?}` → new `Session.Info` |
| Compact | `POST /api/session/{id}/compact` (already used in `lifecycle.ts:341`) |
| Export | experimental `GET /api/experimental/session/{id}/export` → `{info, messages}`; import endpoint also exists |
| Rename session | `PATCH /api/session/{id} {title}` (existing `rename` action does **not** yet update the session title — known gap, fixed here) |
| Cache invalidation signals | events `command.updated`, `skill.updated`, `model.updated`, `models-dev.refreshed`, `agent.updated` all exist |

### Critical trap: location scoping

`GET /api/command|skill|agent|model` are **location-scoped** (`location[directory]` deepObject query). A probe without an explicit location returned only **3 built-in commands and 2 skills** — exactly the "only the default ones" failure this feature must avoid. **Every catalogue fetch must pass the target location directory explicitly** (MAIN's/root project directory), and must merge command + skill + plugin sources, never a hard-coded list.

---

## 2. Approach (chosen)

**Option A — extend the single `agentbus` tool** with new actions and optional fields, backed by one new cached-catalogue module. Rationale: MAIN already knows one tool; the MAIN-only guard (`tool.ts:95-103`), store locks, lifecycle monitors, and the static MAIN prompt all already exist. New actions reuse them.

Rejected: (B) separate tools per domain — cleaner schemas but MAIN must learn many tools and the prompt grows; (C) shared MCP server now — that is the `PLAN.md` cross-harness refactor, too large for this round.

---

## 3. Design

### 3.1 New module: `catalog.ts` (fetch · merge · cache · search)

Single owner of all list/search behaviour, used by the new list actions and by validation/suggestions elsewhere. No other file talks to catalogue endpoints.

**Sources** (per kind: `models`, `providers`, `commands`, `skills`, `agents`):

1. `ctx.<domain>.list()` if present at runtime;
2. else `ctx.client.<domain>.list(...)` if present;
3. else HTTP `GET /api/<domain>?location[directory]=<rootDir>` against the service (base URL resolved during the Phase-0 spike).

The spike (Phase 0, §6) enumerates the actual runtime `ctx` surface and fixes this order with feature-detection — the plugin already depends on runtime `ctx.session.*` methods beyond the published typings, so runtime probing is the norm here. **Explicit location is mandatory in every variant.**

**Merging / dedupe:**

- Commands: `command.list` entries → `{kind:"command", name, description}`.
- Skills: `skill.list` entries → `{kind:"skill", id, name, description, autoinvoke}`.
- A name present in both yields **two** entries; sending prefers the command (matches typing `/name` in the TUI). No source is ever hard-coded.
- Models: keep slim projection only — `{providerID, id, name, family, variants:[variantIds], input:[capabilities.input], contextLimit}`. Drop `settings`, `headers`, `cost` bulk (context hygiene: 1,272 full records must never reach MAIN).
- Agents/modes: `{id, name, description, mode}`.

**Cache:**

- In-memory per kind; TTL **60 s**. Expired → synchronous refetch on next request (local service, cheap).
- Instant invalidation on `command.updated` / `skill.updated` / `model.updated` / `models-dev.refreshed` / `agent.updated` events (subscribed in `lifecycle.ts` alongside existing handlers).
- `refresh:true` param on any list action bypasses cache.
- Every list response includes `{total, offset, limit, nextOffset, cacheAgeMs, fetchedAt}` so MAIN can see freshness.
- Cache lives in memory only (plugin reload resets it; nothing written into `~/.agents/.agentbus/`).

**Search (keyword, "pull similar results"):**

- Normalise: lowercase; strip leading `/`/`@`; tokenise on `-`, `_`, space, `/`, `:`, `.` (version suffixes like `:free` become a token).
- Score per query token, summed: exact full-name match 100 · name prefix 80 · name substring 60 · every-token-substring 40+ · subsequence (fuzzy) match 20 · description token hits +10 each (capped). Deterministic tie-break by name.
- Filters applied before scoring: `kind` (`all|command|skill`), `providerID`, (models: `enabled` only by default).
- Paging = the "batch" mechanism: `limit` default **20**, max 100; `offset` paging with `nextOffset` in the response. No unbounded dumps, ever.

### 3.2 Tool surface changes (`tool.ts`)

All new actions inherit the existing MAIN-only guard unchanged. `additionalProperties:false` stays; every new field is optional except noted requirements.

**New actions:**

| Action | Params | Behaviour |
|---|---|---|
| `configure` | `agent`, `modelID?`, `providerID?`, `modelRef?`, `effort?`, `mode?` | Partial update of a sub-agent's model/provider/effort/mode. At least one change field required. Returns before→after JSON. |
| `models` | `query?`, `providerID?`, `limit?`, `offset?`, `refresh?` | Searchable, paged model catalogue (slim projection, includes `variants` = effort levels). |
| `modes` | `query?`, `limit?`, `offset?`, `refresh?` | Searchable, paged agent catalogue (`plan`, `build`, `general`, `explore`, custom agents…). |
| `commands` | `query?`, `kind?`, `limit?`, `offset?`, `refresh?` | Unified slash-command + skill catalogue (`kind:"all"\|"command"\|"skill"`). |
| `command` | `agent`, `name`, `text?`, `files?`, `skills?` | Send a custom command (or @skill) to a sub-agent; monitored like `send` (§3.5). |
| `fork` | `agent`, `newName?`, `before?` | Forks the session and **registers a new managed sub-agent** (default name `<agent>-fork`). |
| `export` | `agent`, `outputPath?` | Writes transcript JSON to disk; returns path + counts only (§3.6). |
| `compact` | `agent` | Queues compaction on the sub-agent; monitored like `send` with task label `compact`. |

**Extended existing actions:** `create` and `send` gain optional `modelID?`, `providerID?`, `modelRef?`, `effort?`, `mode?`, `files?` (send only), `skills?` (send only). `list` is enriched (§3.4). `rename` gains the session-title fix (§3.7). `btw` unchanged (ephemeral generate has no attachment surface).

**Model reference resolution** (shared helper in `catalog.ts`):

- Accept `providerID` + `modelID` separately, or `modelRef:"<providerID>/<modelID>"` (split on first `/`).
- If `providerID` omitted with bare `modelID`: exact-id lookup in catalogue — if exactly one provider carries it, use it; if several, prefer MAIN's current provider, else error listing the candidate providers (never guess silently).
- Validation: model must exist for that provider; `effort` must be ∈ model's `variants` (if the model has none and effort was given → error saying so); `mode` must be ∈ agent catalogue ids. Every validation error includes up to 5 fuzzy suggestions from the same search used by the list actions.
- **Apply-immediately semantics** (chosen): switches are attempted at once, including mid-task — OpenCode queues model/agent selection for the next step. If a switch API call fails, the action fails loudly and **no state is persisted and no prompt is sent** (for `send`: configuration is applied before dispatch; failure aborts the send).

**Apply order** (create): `session.create` → `session.move` (cwd) → `switchAgent(mode)` → `switchModel({providerID, id, variant: effort})` → persist snapshot. (send): resolve target → apply any requested switches → `session.prompt`. (configure): read current (`session.get` → `model`, `agent`) → compute effective target (unspecified fields keep current values; `effort` alone keeps current provider/model) → validate → switch → persist → diff.

### 3.3 Registry/store changes (`types.ts`, `store.ts`)

`AgentRegistryEntry` gains optional snapshot fields (all backward-compatible; old `agents.json` files load untouched):

```ts
modelID?: string        // e.g. "meta/muse-ember-1.1"
providerID?: string     // e.g. "kilo"
variant?: string        // effort level, e.g. "high"
agentMode?: string      // OpenCode agent id, e.g. "plan" | "build"
```

The live session remains authoritative (`session.get`); snapshots exist for `list`/TUI/offline reads and are refreshed on every `list`/`configure`/`send`-with-config. No new files, no lock changes — existing `updateHeadAgents`/`updateIndex` with atomic writes are reused. `index.ts:initSubAgentSession` signature becomes an options object so `create` can pass model/effort/mode through (also updates `ToolDeps` in `tool.ts`).

### 3.4 `list` enrichment

For each entry (already fetched in parallel): attach live `model:{providerID,id,variant}`, `agent` (mode id), and persist the snapshot when it changed (same dirty-writeback pattern as the existing cwd reconciliation). Response stays a JSON array; existing fields unchanged.

### 3.5 Attachments & command sending

- `files: string[]` (send + command): paths resolved against `rootDir` (absolute paths honoured). Each must exist, be a file, and be **≤20 MB** (server attachment limit) — violations error out listing offenders before anything is dispatched. Converted with `pathToFileURL` → `files:[{uri:"file://…"}]` on `ctx.session.prompt` / `ctx.session.command`. Binary files (images, PDFs, archives…) ride the same path the web UI uses; whether the model can *consume* binary depends on its `capabilities.input` — if the target model's known capabilities lack media input and a non-text attachment is present, error before dispatch (text files always allowed; the sub-agent can also `read` them itself). Capability enum values are confirmed in the Phase-0 spike; if unknown, warn-only.
- `skills: string[]` (send + command): `@`-skill attachments `skills:[{id}]`, validated against the skill catalogue with suggestions on miss.
- `command` action resolution: strip optional leading `/`; look up name in the unified catalogue — **command wins** → `ctx.session.command({sessionID, name, text, files, skills})`; skill-only match → normal prompt carrying `skills:[{id}]` and `text` as the topic/arguments; no match → error with up to 5 fuzzy suggestions. Dispatch is monitored exactly like `send` (`activeTasks` + `session.wait` + `handleSubAgentFinished`), task label `/<name>`, so completion/interruption notifications to MAIN work unchanged. `compact` uses the same monitor with task label `compact`.

### 3.6 Fork & export

- **Fork:** `ctx.session.fork({sessionID, before?})` → new session id. Register it as a new sub-agent under the same HEAD: copy role/cwd/writeScope/skills + model/effort/mode snapshot from the source, apply `switchModel`/`switchAgent` to match the snapshot, `move` to the source cwd, title `<newName> | <dir>`, index entry added. `newName` defaults to `<agent>-fork`; collision (case-insensitive, using existing `findAgentKey`) → error with suggestion. Returns the new entry; MAIN manages it like any sub-agent thereafter.
- **Export:** fetch experimental export (`{info, messages}`) via the runtime surface resolved in the spike, write atomically to `outputPath` (default `<rootDir>/AGENTS/EXPORTS/<agentId>.json`, overwritten on repeat) and return only `{path, sessionID, messageCount, bytes}`. Transcript content is **never** returned inline to MAIN (context protection); MAIN can `read` the file selectively if needed. (Import is out of scope unless trivially exposed by the same surface — noted as stretch.)

### 3.7 Rename fix (only change to existing rename behaviour)

After the existing store/index update, also `ctx.session.update({sessionID, title: "<newName> | <dirName>"})` so the session tab title matches the new name (currently it keeps the old title forever).

### 3.8 Prompts (`prompts.ts`)

- `STATIC_HEAD_SYSTEM_PROMPT`: extend the TOOL USAGE SCHEMA block with the new actions/fields and rules — search `models`/`commands` before guessing ids; keep `limit` small (default 20); `effort` is validated against the model's variants; attach paths ≤20 MB; export writes a file (don't read it wholesale); `configure` before `send` when changing a running agent's setup. The block stays **one static string** (one-time prefix-cache cost; no dynamic catalogue data is ever injected).
- `buildSubAgentInstructions`: append stored `Mode:` / `Model:` snapshot lines when present. Plan-mode read-only discipline is enforced by OpenCode's own `plan` agent permissions, not by AgentBus prose.

### 3.9 Lifecycle (`lifecycle.ts`)

- Subscribe catalogue-invalidation events (§3.1) in the existing event loop.
- `compact`/`command` completion reuses `handleSubAgentFinished` (task labels above) — no new notification paths.
- Forked sessions deleted later are already handled generically (`session.deleted` → registry cleanup).

### 3.10 TUI

No core changes required. Optional stretch (only if trivial during implementation): sidebar rows append `[mode·effort]` when snapshot fields exist. Explicitly droppable.

---

## 4. Error handling

- Unknown agent/model/provider/effort/mode/command/skill → plain-language error + ≤5 fuzzy suggestions (same scorer as list search). No silent fallbacks.
- Switch failures propagate as errors; registry snapshot is written **only after** the switch succeeds.
- `send` with config fields: switches happen before prompt; failure aborts the send (MAIN retries deliberately).
- Attachment violations (missing / directory / >20 MB / unsupported-media) abort before dispatch, listing all offenders.
- Compact-while-busy and fork collisions surface the server's conflict as a readable error.
- MAIN-only guard covers every new action (existing early return in `tool.ts`).

## 5. Non-goals

- AGY/cross-harness drivers (`PLAN.md`) — later round.
- Bulk-configure (`agent:"*"`), session import UI, inlining exports, base64 attachments from MAIN, line-range file syntax.
- Changing MAIN's own model/mode from inside the tool (MAIN's switches remain user/OpenCode UI territory; sub-agents only).
- Any change to `btw`, interrupt-detection heuristics, or the init/TUI file protocols.

## 6. Implementation phases (for the plan that follows approval)

- **Phase 0 — Spike (no behaviour change):** probe runtime `ctx` surface (`session.fork`, catalogue list getters, export getter, `client`), confirm `capabilities.input` enum values and the location parameter behaviour; record findings in the plan. Also confirm how to typecheck/build the plugin (`bun`/`tsc` availability in `.opencode/`).
- **Phase 1 — Catalogue + model/mode control:** `types.ts` snapshot fields; new `catalog.ts`; `models`/`modes`/`commands` actions; `configure`; `create`/`send` config fields; enriched `list`; rename title fix; prompt updates; lifecycle invalidation subscriptions. Verify: search/paging/cache hits, effort validation, mode switch `build→plan→build`, error suggestions.
- **Phase 2 — Attachments & session ops:** `files`/`skills` on `send`; `command` action (+monitor); `fork`; `export`-to-file; `compact` action. Verify each with a throwaway sub-agent (text + binary attachment, `/evolve`-style custom command, a skill-only name, fork registration, export file contents, compaction notification).
- **Phase 3 — Ship (only on explicit approval):** sync `.opencode/plugins/agentbus/` → `~/.config/opencode/plugins/agentbus/`, restart service, live smoke from a real MAIN session, then update `HANDOFF.md`/`README.md`/`CHANGELOG.md` and bump version. Per standing instruction: **no auto-sync** — Phase 3 waits for the user's go.

Throughout: respect existing gotchas — no leading-`(`/`[` lines (ASI), absolute paths in sub-agent instructions, case-insensitive agent ids, atomic writes via existing store helpers.

## 7. Testing

- No existing test suite; verification is by live smoke against the running service in a scratch MAIN session (after Phase-3 sync approval), plus a syntax/type check of the plugin sources.
- Regression checklist: all pre-existing actions behave identically (`send/btw/create/rename/delete/interrupt/list`), notifications still fire, TUI badges/sidebar unchanged, sub-agent guard (`agentbus` tool refused outside MAIN) intact for new actions.
- Catalogue checks: commands list contains custom entries (`evolve`, `eval`) and plugin commands (`agentbus-init`); skills list is the full 484-scale set — not the 3/2 defaults trap; second identical query served from cache (`cacheAgeMs` > 0, `fetchedAt` unchanged); `refresh:true` refetches.
- Failure-path checks: bad effort for a model without that variant; ambiguous bare `modelID` across providers; >20 MB attachment; unknown command name (suggestions returned).

## 8. Risks / open points (resolved in Phase 0, not blockers)

- Exact runtime catalogue/export getters on `ctx` (fallback chain in §3.1/§3.6 covers HTTP).
- `capabilities.input` vocabulary for the media check (§3.5) — warn-only if unclear.
- Whether `session.command` monitors cleanly via `session.wait` for all command kinds — verified in Phase 2 smoke; fallback is fire-and-report-`running` with the existing idle-event path in `lifecycle.ts`.
