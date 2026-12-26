# AgentBus Catalogue, Model/Mode Control, Attachments & Session Ops Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let MAIN list/search (cached) models, agent modes, slash commands and @-skills; change any sub-agent's model/provider/effort/agent-mode; attach files and @-skills; send custom commands; fork/export/compact sub-agent sessions — all through the single `agentbus` tool.

**Architecture:** Extend the existing single `agentbus` tool (`tool.ts`) with new actions/fields, backed by a new `catalog.ts` module (authenticated in-process HTTP fetch against the local service + in-memory TTL cache + fuzzy search + model-ref resolution). Registry entries gain model/effort/mode snapshot fields; static MAIN prompt extended once.

**Tech Stack:** TypeScript (Bun runtime in server), OpenCode v2 plugin ctx (`ctx.session.*`, `ctx.tool.transform`, `ctx.event.subscribe`), local service HTTP API with Basic auth.

**Spec:** `docs/superpowers/specs/2026-12-09-agentbus-model-mode-attach-catalogue-design.md`

## Global Constraints

- No auto-sync surprises are waived by user approval ("just do it", 2026-12-09): implementation + global sync + reload are approved; commits are **not** requested (repo already carries unrelated uncommitted user edits in `index.ts`/`lifecycle.ts`/`prompts.ts` — do not commit).
- MAIN-only guard in `tool.ts` covers every new action unchanged.
- Explicit `location[directory]=<rootDir>` on every catalogue HTTP fetch — defaults silently return only built-in commands/skills (verified: plugin `ctx.command.list()` → 5 entries vs HTTP → 105).
- Never return full model records or full export transcripts to MAIN; slim projections and paged results only (`limit` default 20, max 100).
- Effort = `Model.Ref.variant`, validated against the model's `variants[]`.
- ASI gotcha: never start a statement line with `(` or `[`.
- Attachments: paths only, resolved vs `rootDir`, ≤20 MB each (server limit), sent as `file://` URIs.

## Phase 0 findings (spike, already executed 2026-12-09)

- Runtime `ctx` keys include `session, model, provider, command, skill, agent, event, tool, storage, shell, rpc, experimental…`; **no `ctx.client`**, **no `ctx.session.fork`**, **no `ctx.session.export`**.
- `ctx.model.list()` → 1,272 ✓. `ctx.command.list()` → **5** (truncated — do not use). `capabilities.input` sample: `["text","image","pdf"]`.
- HTTP path works in-process: read `~/.local/state/opencode/service.json` → `{url, password}`; `Authorization: Basic base64("opencode:"+password)`; `GET /api/command|skill|agent|model?location[directory]=<dir>` → 105 / 484 / 7 / 1272. Fork/export: `POST /api/session/{id}/fork`, `GET /api/experimental/session/{id}/export` over the same auth.
- `ctx.session` has: `create, get, remove, switchAgent, switchModel, prompt, generate, command, compact, synthetic, interrupt, update, move, wait, context` — everything else in this plan.

## Review Focus

- Bare `modelID` carried by several providers → prefer MAIN's current provider, else error listing candidates (never silent guess).
- Effort not in a model's variants (or model has none) → error listing valid variants.
- Unknown command/skill/agent names → error + ≤5 fuzzy suggestions.
- Missing/oversized/non-file attachment paths → abort before dispatch, list all offenders.
- Switch API failure mid-`configure`/`send` → error, no registry mutation, no prompt sent.

---

### Task 1: Registry snapshot fields

**Files:**
- Modify: `.opencode/plugins/agentbus/types.ts` (`AgentRegistryEntry`)

**Interfaces:**
- Produces: optional `modelID?: string`, `providerID?: string`, `variant?: string`, `agentMode?: string` on `AgentRegistryEntry`.

- [ ] Add the four optional fields with comments (variant = effort).
- [ ] Verify: `bun build types.ts` (syntax) passes.

### Task 2: `catalog.ts` — fetch, cache, search, resolution

**Files:**
- Create: `.opencode/plugins/agentbus/catalog.ts`

**Interfaces:**
- Produces:
  - `createCatalogue(deps: { rootDir: string })` returning:
    - `listModels(q?: SearchQuery): Promise<Page<ModelSlim>>`
    - `listModes(q?: SearchQuery): Promise<Page<ModeSlim>>`
    - `listCommands(q?: SearchQuery & { kind?: "all"|"command"|"skill" }): Promise<Page<CommandSlim>>`
    - `invalidate(kind?: string): void`
    - `resolveModelRef(input: { modelID?, providerID?, modelRef?, effort? }, current?: { providerID?, id?, variant? }): Promise<{ providerID, id, variant?, model: ModelSlim }>` (throws `Error` with suggestions/ambiguity message)
    - `suggest(kind, query, n?): Promise<string[]>` (names for error messages)
    - `findCommandOrSkill(name): Promise<{ kind: "command"|"skill", entry } | null>`
    - `validateMode(mode): Promise<ModeSlim>` (throws with suggestions)
    - `validateSkills(ids: string[]): Promise<void>` (throws listing unknown ids + suggestions)
  - `SearchQuery = { query?, providerID?, limit?, offset?, refresh? }`; `Page<T> = { total, offset, limit, nextOffset, cacheAgeMs, fetchedAt, results: T[] }`
  - Types `ModelSlim { providerID, id, name, family?, variants: string[], input: string[], contextLimit? }`, `ModeSlim { id, name, description?, mode }`, `CommandSlim { kind, name, description? }` (skills also `id`, `autoinvoke?`).

- [ ] Implement service discovery: `service.json` under `$XDG_STATE_HOME/opencode/` or `~/.local/state/opencode/`; Basic auth header; `fetch` with `location[directory]` deepObject param (URL-encoded).
- [ ] Implement per-kind cache: TTL 60_000 ms, `refresh` bypass, `invalidate()` clears all/one kind. Concurrent fetches deduplicated via in-flight promise per kind.
- [ ] Implement search scoring per spec §3.1 (exact 100 / prefix 80 / substring 60 / token-substring 40+ / subsequence 20 / description hits +10 capped; tie-break name asc). Empty query → name asc.
- [ ] Implement `resolveModelRef`: parse `modelRef` on first `/`; bare-id lookup across catalogue (unique → ok; multiple → prefer `current.providerID`, else throw listing providers); validate effort ∈ variants.
- [ ] Test (ad-hoc bun script in /tmp importing `catalog.ts`): commands count ≥100 incl. `evolve`/`eval`/`agentbus-init`; skills ≥400; models ≥1000; search `"evolve"` ranks `evolve` first; search `"claude sonnet"` returns only sonnet-ish models; second call `cacheAgeMs>0` & same `fetchedAt`; `refresh:true` changes `fetchedAt`; `resolveModelRef` ambiguous bare id throws with provider list; bad effort throws listing variants.

### Task 3: Config application helper + `index.ts` create wiring

**Files:**
- Modify: `.opencode/plugins/agentbus/tool.ts` (export helper), `.opencode/plugins/agentbus/index.ts:41-112` (`initSubAgentSession` signature → options object)

**Interfaces:**
- Consumes: `catalogue.resolveModelRef`, `catalogue.validateMode` (Task 2).
- Produces: `applyAgentConfig(ctx, catalogue, sessionID, cfg: {modelID?, providerID?, modelRef?, effort?, mode?}, current?: {model, agent}) → Promise<{model:{providerID,id,variant?}, mode}>` — resolves effective target (current session values as base via `ctx.session.get`), validates, calls `switchAgent` if mode differs, `switchModel` if model/effort differs; throws on any failure. Exported from `tool.ts`.
- `initSubAgentSession(headSessionID, agentId, opts?: {role?, workingDirectory?, writeScope?, cfg?})` — existing positional callers updated; after create+move, if `opts.cfg` apply it, else inherit HEAD model **including variant** (current code copies `headSession.model` whole — keep, it already includes variant when present).
- Registry entry snapshot fields filled from applied config (or inherited HEAD model).

- [ ] Implement `applyAgentConfig` in `tool.ts`; switch only on difference (idempotent).
- [ ] Refactor `initSubAgentSession` opts; store snapshot fields on entry.
- [ ] Verify: `bun build` syntax pass.

### Task 4: Tool schema + dispatch — lists, configure, create/send params, enriched list, rename title

**Files:**
- Modify: `.opencode/plugins/agentbus/tool.ts` (schema `tool.ts:46-94`, dispatch), `.opencode/plugins/agentbus/prompts.ts:41-56` (static schema block)

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces actions: `models`, `modes`, `commands`, `configure`; fields on `create`/`send`: `modelID, providerID, modelRef, effort, mode`; enriched `list` (adds `model`, `agentMode` from live session + snapshot write-back); `rename` also `ctx.session.update` title.

- [ ] Extend JSON schema: action enum += `configure, models, modes, commands, command, fork, export, compact`; new properties (all optional): `modelID, providerID, modelRef, effort, mode, files (string[]), skills (string[]), name, text, query, kind, limit, offset, refresh, outputPath, before, newName` (exists).
- [ ] `models`/`modes`/`commands`: delegate to catalogue, return JSON page. Bad page params → clamp limit [1,100], offset ≥0.
- [ ] `configure`: get entry → `applyAgentConfig` with current base → persist snapshot → return `{before, after}` JSON.
- [ ] `create`: pass cfg into `initSubAgentSession`; return entry incl. model/mode snapshot.
- [ ] `send`: if any cfg fields present apply before prompt (failure aborts send); persist snapshot.
- [ ] `list`: per entry fetch live session (existing parallel fetch), add `model`/`agentMode`, write-back snapshot + cwd (existing dirty pattern).
- [ ] `rename`: after store update, `ctx.session.update({sessionID, title: newName + " | " + dirName})` in try/catch.
- [ ] Update static prompt schema block: new actions + rules (search before guessing ids; effort validated; limit small).
- [ ] Verify: `bun build` pass; schema enum matches dispatch branches (grep count).

### Task 5: Attachments + `command` action

**Files:**
- Modify: `.opencode/plugins/agentbus/tool.ts` (send path, new `command` branch), `.opencode/plugins/agentbus/prompts.ts` (static rules)

**Interfaces:**
- Consumes: catalogue `findCommandOrSkill`, `validateSkills`; helper `buildFileAttachments(paths) → Promise<{uri}[]>` in `tool.ts` (resolve vs rootDir; stat: exists/isFile/≤20 MB; `pathToFileURL`).
- Produces: `send` accepts `files`/`skills` → passes `files`/`skills` into `ctx.session.prompt`; `command` action resolves name (command → `ctx.session.command`; skill-only → prompt with `skills:[{id}]` + text; unknown → error+suggestions), attaches files/skills, monitors via `activeTasks` + `ctx.session.wait` + `handleSubAgentFinished` with task `/<name>`.

- [ ] `buildFileAttachments` with all-offender error listing; media check: if attached file is non-text (by extension sniff: not in text-ext set) and resolved model `input` lacks `image`/`pdf`/`file` → error before dispatch. Unknown capabilities → allow.
- [ ] Wire `files`/`skills` into `send` prompt payload (feature-detect: pass through; ctx prompt mirrors HTTP body per spike/HOW_TO).
- [ ] Implement `command` branch incl. skill-only fallback and monitor reuse.
- [ ] Verify: `bun build` pass.

### Task 6: `fork`, `export`, `compact` actions + lifecycle invalidation

**Files:**
- Modify: `.opencode/plugins/agentbus/tool.ts` (new branches), `.opencode/plugins/agentbus/catalog.ts` (export HTTP helpers `forkSession`, `exportSession` using same service discovery), `.opencode/plugins/agentbus/lifecycle.ts` (event invalidation), `.opencode/plugins/agentbus/index.ts` (pass catalogue into lifecycle deps)

**Interfaces:**
- Produces: `fork {agent, newName?, before?}` → HTTP fork → register new entry (copy source snapshot, title, index) → return new entry JSON. `export {agent, outputPath?}` → HTTP export → atomic write (tmp+rename, default `<rootDir>/AGENTS/EXPORTS/<agentId>.json`) → return `{path, sessionID, messageCount, bytes}`. `compact {agent}` → `ctx.session.compact` + monitor (task `compact`); busy-conflict → readable error.
- `createLifecycleManager({ctx, rootDir, onCatalogueEvent?})` — in `subscribeEvents`, on `command.updated|skill.updated|model.updated|models-dev.refreshed|agent.updated` call `catalogue.invalidate()` (map event→kind where easy, else all).

- [ ] HTTP helpers in `catalog.ts` reusing auth/discovery; fork/export errors surfaced verbatim-ish.
- [ ] `fork` branch: collision check via `findAgentKey`; copy entry fields; `switchModel`/`switchAgent` to snapshot; `move` to source cwd; index insert.
- [ ] `export` branch: mkdir parent, atomic write, counts only in response.
- [ ] `compact` branch + monitor.
- [ ] Lifecycle invalidation wiring.
- [ ] Verify: `bun build` pass.

### Task 7: Sub-agent prompt snapshot lines

**Files:**
- Modify: `.opencode/plugins/agentbus/prompts.ts:116-135` (`buildSubAgentInstructions`)

- [ ] Append `Mode: <agentMode>` / `Model: <providerID>/<modelID> (effort: <variant>)` lines when snapshot fields exist.
- [ ] Verify: `bun build` pass.

### Task 8: Full verification + sync + live reload

**Files:**
- Sync: `.opencode/plugins/agentbus/*` → `~/.config/opencode/plugins/agentbus/` (exclude `dist/`, keep global-only `status.json` untouched).

- [ ] `bun build` every plugin file; re-run Task 2 ad-hoc catalogue tests.
- [ ] Copy files to global plugin dir; confirm watcher reload in `~/.local/share/opencode/log/opencode.log` (plugin loading lines, no errors).
- [ ] Smoke: create throwaway MAIN session via API, `agentbus-init`, prompt it to (a) `agentbus models limit=3`, (b) `commands query=evolve limit=3`, (c) create agent + `configure` effort/mode, (d) `send` with a small text attachment. Record results; delete throwaway sessions/agents.
- [ ] Update `HANDOFF.md` (tool table), `CHANGELOG.md` (Unreleased), `README.md` (feature bullets) — docs only.

## Self-review notes

- Spec coverage: §3.1→Task 2, §3.2→Tasks 3–4, §3.3→Tasks 1/3/4, §3.4→Task 4, §3.5→Task 5, §3.6→Task 6, §3.7→Task 4, §3.8→Tasks 4/7, §3.9→Task 6, §3.10 stretch dropped (noted), §6 phases→Tasks 2–8 sequencing, §7→Task 8.
- Type consistency: `applyAgentConfig`, `createCatalogue`, `Page<T>`, snapshot field names used identically across tasks.
- Deviations from spec forced by spike: fork/export via HTTP (no ctx methods) — Task 6; catalogue via HTTP for all kinds (ctx getters truncated/absent) — Task 2.
