---
name: agentbus-orchestration
description: Plan and run multi-sub-agent work for code projects (multi-repo, monorepo, docs, data, ops, research, file management). Load before writing a delegation plan with the agentbus tool.
---

# AgentBus Orchestration

Use this skill whenever MAIN is about to delegate work in a code project, especially when:
- the workspace is a multi-repo or monorepo layout,
- the task is not pure coding (docs, research, data, ops, file management),
- or the plan is large enough that writing it into chat would bloat the session.

Keep plans in files, not in chat. MAIN is the coordinator: it scopes, dispatches,
reviews and integrates — it does not do the delegated work itself.

## 1. Detect the workspace layout first

Before planning delegation, look at the workspace:
- **Multi-repo**: more than one `.git`, or top-level folders like `frontend/`,
  `backend/`, `admin/` each acting as a project. → one sub-agent per repo.
- **Monorepo**: one `.git` whose base holds `src/`/`lib/` for several packages or
  apps. → follow the monorepo procedure below.
- **Single repo / plain folder**: use the normal per-domain split.
- **Ambiguous**: ask the user rather than guessing.

## 2. Choose the split

- One sub-agent per repository (multi-repo) or per domain/area (frontend,
  backend, testing, docs, data, research, file-ops).
- Bundle related steps of one domain into ONE cohesive task file (goal, scope,
  constraints, acceptance criteria, completion file name) instead of many tiny
  tasks.
- Split into separate sub-agents only for distinct domains, parallel execution,
  or independent verification.

## 3. Multi-repo rule

One agent per repo. Each repo keeps its own `AGENTS/` folder.
Task files: `<repo>/AGENTS/TASKS/<slug>.md`; completions:
`<repo>/AGENTS/COMPLETIONS/<slug>.md`.

## 4. Monorepo procedure (ask the user first)

This is heavyweight — confirm with the user before starting:

1. Ensure the origin exists and the base repo is pushed and up to date.
2. Copy secrets/env files needed by each clone (never print secrets in chat).
3. Create one clone per sub-agent: `<repo>-<agent>/`, each with its own `.git`.
4. Remove `.git` from the base repo so sub-agents own their trees.
5. Task files: `<repo>-<agent>/AGENTS/TASKS/<slug>.md`.

## 5. Git & review workflow (code projects)

- Each sub-agent works on its own branch: `feat/<slug>` or `fix/<slug>` — NEVER commit
  directly to master/main.
- The sub-agent commits, pushes its branch, opens a PR, and records the branch name
  and PR URL in its completion file/summary.
- Code review / PR checks / CI verification can be delegated to a dedicated reviewer
  sub-agent; MAIN verifies the completion claim and merges (or asks the user).
- If the repo has no PR workflow, the sub-agent commits on its branch and MAIN
  decides how to integrate.

## 6. Non-coding tasks inside a code project

For docs, research, data ops, file management, etc.:
- Still create a sub-agent (`agentbus: create`) with a clear `role`,
  `workingDirectory` and `writeScope`.
- Write the brief to a task file with acceptance criteria and the completion file
  path; in `send`, pass absolute paths and point the sub-agent at the task file.
- Use `files`/`skills` attachments on `send`/`command` when material must travel
  with the task.

## 7. Context hygiene

- Do NOT paste long instructions into the chat; put them in `AGENTS/CONTEXT/`
  (shared context) and `AGENTS/TASKS/<slug>.md` (per-task), and pass file paths.
- Sub-agents read only the task file unless context is marked new/changed.
- Keep the static prompt short; this skill carries the layout-specific rules.

## 8. AgentBus action cheat-sheet

- `create` — provision a sub-agent (`agent`, `role`, `workingDirectory`, `writeScope`;
  optional `modelID`/`providerID`/`modelRef`/`effort`/`mode`).
- `send` — dispatch a task (`agent`, `task`, `message`; optional `files`, `skills`).
- `list` — current roster with live model/mode.
- `configure` — change model/effort/mode; `models`/`modes`/`commands` — searchable
  catalogues; `command` — send a slash command or @-skill.
- `answer` — reply to a sub-agent `status="question"` notification.
- `fork` / `export` / `compact` / `rename` / `delete` / `interrupt` / `btw`.
