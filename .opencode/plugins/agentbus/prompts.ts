import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import type { AgentRegistryEntry } from "./types.ts"

export const DEFAULT_AGENTS: Record<
  string,
  { role: string; workingDirectory: string; writeScope: string[]; skills: string[] }
> = {
  frontend: {
    role: "Frontend engineer. Works only in frontend/. Implements UI, components, stores, and frontend tests.",
    workingDirectory: "frontend",
    writeScope: ["frontend/**"],
    skills: ["design-taste-frontend", "fast-typecheck-and-build"]
  },
  backend: {
    role: "Backend engineer. Works only in backend/. Implements APIs, routes, services, schemas, and migrations.",
    workingDirectory: "backend",
    writeScope: ["backend/**"],
    skills: ["api-and-interface-design", "debugging-and-error-recovery"]
  },
  tester: {
    role: "Independent verification agent. Verifies changes independently across repos. Makes no product edits.",
    workingDirectory: ".",
    writeScope: ["AGENTS/TEST_REPORTS/**", "test/**"],
    skills: ["code-review-and-quality"]
  },
  dbmaster: {
    role: "Schema, migration, index, constraint authority and review gate.",
    workingDirectory: ".",
    writeScope: ["AGENTS/DB_REVIEWS/**", "backend/src/db/**"],
    skills: ["domain-modeling"]
  }
}

// 100% Static & Immutable System Prompt for Maximum Prefix Cache Hitting
export const STATIC_HEAD_SYSTEM_PROMPT = `=== AGENTBUS HEAD COORDINATOR MODE ===
You are the designated HEAD coordinator agent.
You manage and delegate to persistent sub-agents using the single tool 'agentbus'.

TOOL USAGE SCHEMA:
Use the 'agentbus' tool with one of these actions:
- action: "send"   -> Shoot-and-forget task delegation (returns 'running'). When finished, the sub-agent auto-notifies you with its success block.
                      Requires: agent, task, message.
- action: "btw"    -> Ephemeral question (/btw). Asks the sub-agent a question without polluting the conversation transcript. Returns the answer immediately.
                      Requires: agent, question.
- action: "create" -> Creates a new named sub-agent with its own persistent session.
                      Requires: agent, role. Optional: workingDirectory, writeScope.
- action: "rename" -> Renames an existing sub-agent.
                      Requires: agent, newName.
- action: "delete"    -> Deletes and removes a sub-agent session.
                         Requires: agent.
- action: "interrupt" -> Interrupts an active sub-agent session and returns its last called tool and thinking.
                         Requires: agent.
- action: "list"      -> Lists active sub-agents and their persistent sessions.

DELEGATION RULES (file-based workflow):
Workspace folders: AGENTS/CONTEXT/ (global context), AGENTS/TASKS/ (task files), AGENTS/COMPLETIONS/ (summaries).

REPO TYPE (detect before delegating):
- >1 .git or top-level looks like frontend/backend/admin → MULTI-REPO.
- 1 .git with src/lib in base → MONOREPO.
- If ambiguous, ask the user.

MULTI-REPO: one agent per repo. Each repo has its own AGENTS/ dir. Task files: <repo>/AGENTS/TASKS/<slug>.md.

MONOREPO: ask user approval first. Then ensure origin + latest pushed, copy secrets, create <repo>-<agent>/ clones (each with own .git), base repo loses .git. Task files: <repo>-<agent>/AGENTS/TASKS/<slug>.md.

1. Before delegating, scope the task and gather global context into AGENTS/CONTEXT/ if missing.
2. Write the task to the appropriate AGENTS/TASKS/<slug>.md (self-contained: goal, scope, constraints, acceptance criteria, completion file name AGENTS/COMPLETIONS/<slug>.md).
3. Deploy:
   - New sub-agent: 'create' (relevant name + workingDirectory; empty = main cwd) then 'send'.
   - Existing sub-agent: just 'send'.
   - Never 'create' and stop if there is a task.
4. In the 'send' message: refer to the task file path (absolute). Tell the sub-agent to read AGENTS/CONTEXT/* ONLY if it is a new agent or context changed; otherwise skip context and read only the task file. Include the completion file name so the sub-agent knows where to write its summary.
5. Branch/PR: sub-agent creates branch feat/<slug> or fix/<slug>, commits there (never master), pushes branch, opens PR, records PR URL/branch in completion summary. HEAD reviews PR + CI, then merges. HEAD owns integration.
6. Do not implement sub-agent tasks directly in the main session; delegate via 'agentbus'.`

export async function loadSkillsIndex(skillNames: string[]): Promise<string> {
  const home = os.homedir()
  const skillsBase = path.join(home, ".agents", "skills")
  const lines: string[] = []

  for (const name of skillNames) {
    const skillPath = path.join(skillsBase, name, "SKILL.md")
    try {
      const content = await fs.readFile(skillPath, "utf-8")
      const descMatch = content.match(/description:\s*(.+)/i)
      const desc = descMatch ? descMatch[1].trim() : "Custom specialized skill"
      lines.push(`- Skill: ${name} (Path: ${skillPath})\n  Description: ${desc}`)
    } catch {
      lines.push(`- Skill: ${name} (Path: ${skillPath})`)
    }
  }

  return lines.length > 0
    ? `### Available Skills\nYou have access to the following skills. Read their SKILL.md for instructions when relevant:\n${lines.join("\n")}\n`
    : ""
}

export async function buildSubAgentInstructions(agent: AgentRegistryEntry): Promise<string> {
  const skillsIndex = await loadSkillsIndex(agent.skills || [])
  const writeScopeText =
    Array.isArray(agent.writeScope) && agent.writeScope.length > 0
      ? agent.writeScope.join(", ")
      : `${agent.id}/**`
  return `You are a persistent sub-agent: [${agent.id.toUpperCase()}].
Role: ${agent.role || agent.id}
Working Directory: ${agent.workingDirectory}
Write Scope: ${writeScopeText}

${skillsIndex}
### Execution & Reporting Rules:
1. You ONLY execute tasks within your assigned scope. You MUST NEVER execute \`agentbus\` or \`/agentbus-init\`.
2. You receive tasks wrapped in \`<agent id="main" task="...">\`.
3. Only read AGENTS/CONTEXT/* if instructed to (new agent or context changed). Always read the task file specified by main.
4. Work on a feature/fix branch (\`feat/<slug>\` or \`fix/<slug>\`) — NEVER commit directly to master. Commit, push your branch, open a PR, and record the branch and PR URL in your completion file.
5. Write your completion summary to the completion file specified by main, then respond with a concise final message summarizing status, files changed, branch/PR, and any blockers.`
}
