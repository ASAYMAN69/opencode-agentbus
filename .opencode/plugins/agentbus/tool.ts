import * as fs from "node:fs/promises"
import * as path from "node:path"
import { isHeadSession, readFlare, removeFlareEntry, updateFlare, updateFlareEntry } from "./store.ts"
import type { ActiveTaskInfo, AgentRegistryEntry } from "./types.ts"

export interface ToolDeps {
  ctx: any
  rootDir: string
  getAgents: () => Promise<Record<string, AgentRegistryEntry>>
  saveAgents: (agents: Record<string, AgentRegistryEntry>) => Promise<void>
  initSubAgentSession: (
    agentId: string,
    role?: string,
    workingDirectory?: string,
    writeScope?: string[]
  ) => Promise<AgentRegistryEntry>
  getOrCreateAgentSession: (agentId: string) => Promise<AgentRegistryEntry>
  activeTasks: Map<string, ActiveTaskInfo>
  setAgentStatus: (agentId: string, info: any, headSessionID?: string) => Promise<void>
  handleSubAgentFinished: (sid: string, info: ActiveTaskInfo) => Promise<void>
}

export async function registerAgentbusTool(deps: ToolDeps): Promise<void> {
  const {
    ctx,
    rootDir,
    getAgents,
    saveAgents,
    initSubAgentSession,
    getOrCreateAgentSession,
    activeTasks,
    setAgentStatus,
    handleSubAgentFinished
  } = deps

  if (!ctx.tool?.transform) return

  await ctx.tool.transform((editor: any) => {
    editor.add({
      name: "agentbus",
      description: "Coordinate, delegate, query, create, rename, or delete persistent sub-agents. Restricted to HEAD session.",
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["send", "btw", "create", "rename", "delete", "list"],
            description:
              "Action to perform: 'send' (shoot-and-forget task), 'btw' (ephemeral question), 'create' (new agent), 'rename' (rename agent), 'delete' (delete agent), 'list' (view all agents)"
          },
          agent: {
            type: "string",
            description: "Target sub-agent identifier (e.g. 'frontend', 'backend', 'tester', 'dbmaster', or custom)"
          },
          task: {
            type: "string",
            description: "Task title, brief identifier, or slug (required for action='send')"
          },
          message: {
            type: "string",
            description: "Task instructions to relay to the sub-agent (required for action='send')"
          },
          question: {
            type: "string",
            description: "Ephemeral question for the sub-agent (required for action='btw')"
          },
          role: {
            type: "string",
            description: "Role description for new sub-agent (used with action='create')"
          },
          workingDirectory: {
            type: "string",
            description: "Working directory for new sub-agent or per-task override (defaults to agent's registered cwd / main cwd)"
          },
          writeScope: {
            type: "array",
            items: { type: "string" },
            description: "Allowed write globs (used with action='create', e.g. ['mobile/**'])"
          },
          newName: {
            type: "string",
            description: "New name for the sub-agent (used with action='rename')"
          },
          taskFilePath: {
            type: "string",
            description: "Optional file path to mirror the task brief on disk (e.g. 'backend/AGENT/TASK.md')"
          }
        },
        required: ["action"],
        additionalProperties: false
      },
      execute: async (input: any, context: any) => {
        const sessionID = context?.sessionID
        const isMain = sessionID ? await isHeadSession(sessionID) : false
        if (!isMain) {
          return {
            content: "Error: The 'agentbus' tool is restricted to the HEAD coordinator session. Run /agentbus-init first."
          }
        }

        const headSessionID = sessionID
        const { action, agent, task, message, question, role, workingDirectory, writeScope, newName, taskFilePath } =
          input

        if (action === "list") {
          const flareEntries = await readFlare(headSessionID)
          return { content: JSON.stringify(flareEntries, null, 2) }
        }

        if (action === "create") {
          if (!agent) return { content: "Error: 'agent' identifier is required to create an agent." }
          const registry = await getAgents()
          if (registry[agent]) {
            return {
              content: `Error: Sub-agent '${agent}' already exists with session '${registry[agent].sessionID}'.`
            }
          }

          const created = await initSubAgentSession(agent, role, workingDirectory, writeScope)
          const cwd = workingDirectory || created.workingDirectory || "."
          await updateFlareEntry(headSessionID, {
            session: created.sessionID,
            name: agent,
            cwd,
            status: "idle"
          })

          return {
            content: `Successfully created persistent sub-agent [${agent}] (Session: ${created.sessionID}, WorkingDir: ${created.workingDirectory}).`
          }
        }

        if (action === "rename") {
          if (!agent || !newName) {
            return { content: "Error: Both 'agent' and 'newName' are required for action='rename'." }
          }
          const registry = await getAgents()
          if (!registry[agent]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const entry = registry[agent]
          await updateFlare(headSessionID, entries => {
            const flareIdx = entries.findIndex(e => e.session === entry.sessionID)
            if (flareIdx < 0) return null
            entries[flareIdx].name = newName
            return entries
          })

          delete registry[agent]
          entry.id = newName
          registry[newName] = entry
          await saveAgents(registry)

          return { content: `Successfully renamed sub-agent [${agent}] to [${newName}].` }
        }

        if (action === "delete") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='delete'." }
          const registry = await getAgents()
          if (!registry[agent]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const sid = registry[agent].sessionID
          await removeFlareEntry(headSessionID, sid)
          delete registry[agent]
          await saveAgents(registry)

          try {
            await ctx.session.remove({ sessionID: sid })
          } catch {}

          return { content: `Successfully deleted sub-agent [${agent}] and removed session [${sid}].` }
        }

        if (action === "send") {
          if (!agent || !task || !message) {
            return { content: "Error: 'agent', 'task', and 'message' are all required for action='send'." }
          }

          const target = await getOrCreateAgentSession(agent)
          const cwd = workingDirectory || target.workingDirectory || "."
          await updateFlareEntry(headSessionID, {
            session: target.sessionID,
            name: agent,
            cwd,
            status: "running",
            task
          })

          if (workingDirectory) {
            const registry = await getAgents()
            if (registry[agent]) {
              registry[agent].workingDirectory = workingDirectory
              await saveAgents(registry)
            }
            try {
              const abs = path.resolve(rootDir, workingDirectory)
              await fs.mkdir(abs, { recursive: true })
              await ctx.session.move({ sessionID: target.sessionID, directory: abs })
            } catch {}
          }

          if (taskFilePath) {
            const absTaskPath = path.resolve(rootDir, taskFilePath)
            await fs.mkdir(path.dirname(absTaskPath), { recursive: true })
            await fs.writeFile(absTaskPath, message, "utf-8")
          }

          const promptPayload = `<agent id="main" task="${task}">\n${message}\n</agent>`
          await setAgentStatus(
            agent,
            { sessionID: target.sessionID, task, status: "running", startedAt: Date.now() },
            headSessionID
          )

          try {
            await ctx.session.prompt({ sessionID: target.sessionID, text: promptPayload })
          } catch {
            await ctx.session.prompt({
              sessionID: target.sessionID,
              text: promptPayload,
              delivery: "queue"
            })
          }

          const taskInfo: ActiveTaskInfo = { mainSessionID: headSessionID || "", agentId: agent, task }
          activeTasks.set(target.sessionID, taskInfo)

          const monitorTask = async () => {
            try {
              await ctx.session.wait({ sessionID: target.sessionID })
              await handleSubAgentFinished(target.sessionID, taskInfo)
            } catch {
              await handleSubAgentFinished(target.sessionID, taskInfo)
            }
          }
          void monitorTask()

          return {
            content: `[status: running] Task "${task}" dispatched to sub-agent [${agent}]. When the sub-agent finishes, you will be automatically triggered with its completion block.`
          }
        }

        if (action === "btw") {
          if (!agent || !question) {
            return { content: "Error: 'agent' and 'question' are required for action='btw'." }
          }

          const target = await getOrCreateAgentSession(agent)
          let answer = ""
          try {
            const gen = await ctx.session.generate({
              sessionID: target.sessionID,
              prompt: `[Ephemeral Side-Question /btw]: ${question}`
            })
            answer = gen?.text || "No response received."
          } catch {
            try {
              const gen = await ctx.experimental?.generate?.text?.({
                prompt: `You are sub-agent [${agent.toUpperCase()}]. Context: ${target.role}. Question: ${question}`
              })
              answer = gen?.text || "No response received."
            } catch (e: any) {
              answer = `Failed to generate ephemeral response: ${e.message}`
            }
          }

          return { content: `[/btw answer from ${agent}]:\n${answer}` }
        }

        return { content: `Unknown action '${action}'. Supported: send, btw, create, rename, delete, list.` }
      }
    })
  })
}
