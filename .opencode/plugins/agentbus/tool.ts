import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  findAgentKey,
  readHeadAgents,
  resolveSession,
  updateHeadAgents,
  updateIndex
} from "./store.ts"
import type { ActiveTaskInfo, AgentRegistryEntry } from "./types.ts"

export interface ToolDeps {
  ctx: any
  rootDir: string
  initSubAgentSession: (
    headSessionID: string,
    agentId: string,
    role?: string,
    workingDirectory?: string,
    writeScope?: string[]
  ) => Promise<AgentRegistryEntry>
  getOrCreateAgentSession: (headSessionID: string, agentId: string) => Promise<AgentRegistryEntry>
  activeTasks: Map<string, ActiveTaskInfo>
  setAgentStatus: (agentId: string, info: any, headSessionID?: string) => Promise<void>
  handleSubAgentFinished: (sid: string, info: ActiveTaskInfo) => Promise<void>
}

export async function registerAgentbusTool(deps: ToolDeps): Promise<void> {
  const {
    ctx,
    rootDir,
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
      description:
        "Manage and communicate with persistent sub-agents (send, btw, create, rename, delete, interrupt, list).",
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["send", "btw", "create", "rename", "delete", "interrupt", "list"],
            description: "The action to perform."
          },
          agent: {
            type: "string",
            description: "Sub-agent identifier (e.g., 'frontend', 'backend', 'tester', 'dbmaster', or custom name)."
          },
          task: {
            type: "string",
            description: "Short task identifier / title (required for action='send')."
          },
          message: {
            type: "string",
            description: "Detailed instructions or file path to task file (required for action='send')."
          },
          question: {
            type: "string",
            description: "Ephemeral question to ask the sub-agent (required for action='btw')."
          },
          role: {
            type: "string",
            description: "Role description when creating a new custom sub-agent (action='create')."
          },
          workingDirectory: {
            type: "string",
            description: "Working directory relative to workspace root (action='create' or optional override)."
          },
          writeScope: {
            type: "array",
            items: { type: "string" },
            description: "Glob patterns defining allowed write paths (action='create')."
          },
          newName: {
            type: "string",
            description: "New identifier name (required for action='rename')."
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
        const resolved = sessionID ? await resolveSession(sessionID) : undefined
        if (!resolved || resolved.kind !== "main") {
          return {
            content:
              "Error: Permission denied. This session is not registered in index.json and cannot run 'agentbus'. Run /agentbus-init first."
          }
        }

        const headSessionID = resolved.headId
        const { action, agent, task, message, question, role, workingDirectory, writeScope, newName, taskFilePath } =
          input

        if (action === "list") {
          const agents = await readHeadAgents(headSessionID)
          const entries = Object.values(agents)
          const liveDirs = new Map<string, string>()
          await Promise.all(
            entries.map(async e => {
              try {
                const sess = await ctx.session.get({ sessionID: e.sessionID })
                const live = sess?.directory || sess?.location?.directory
                if (typeof live === "string" && live) {
                  liveDirs.set(e.sessionID, path.resolve(live))
                }
              } catch {}
            })
          )

          let dirty = false
          await updateHeadAgents(headSessionID, current => {
            for (const key of Object.keys(current)) {
              const entry = current[key]
              const live = liveDirs.get(entry.sessionID)
              const normalized = live || path.resolve(rootDir, entry.workingDirectory || ".")
              if (entry.workingDirectory !== normalized) {
                current[key] = { ...entry, workingDirectory: normalized }
                dirty = true
              }
            }
            return dirty ? current : null
          })

          const updated = dirty ? await readHeadAgents(headSessionID) : agents
          return { content: JSON.stringify(Object.values(updated), null, 2) }
        }

        if (action === "create") {
          if (!agent) return { content: "Error: 'agent' identifier is required to create an agent." }
          const agents = await readHeadAgents(headSessionID)
          const existingKey = findAgentKey(agents, agent)
          if (existingKey) {
            return {
              content: `Error: Sub-agent '${agents[existingKey].id}' already exists with session '${agents[existingKey].sessionID}' (agent IDs are case-insensitive).`
            }
          }

          const created = await initSubAgentSession(headSessionID, agent, role, workingDirectory, writeScope)
          return {
            content: `Successfully created persistent sub-agent [${created.id}] (Session: ${created.sessionID}, WorkingDir: ${created.workingDirectory}).`
          }
        }

        if (action === "rename") {
          if (!agent || !newName) {
            return { content: "Error: Both 'agent' and 'newName' are required for action='rename'." }
          }
          const agents = await readHeadAgents(headSessionID)
          const oldKey = findAgentKey(agents, agent)
          if (!oldKey || !agents[oldKey]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const newKey = newName.toLowerCase()
          const conflictKey = findAgentKey(agents, newName)
          if (conflictKey && conflictKey !== oldKey) {
            return {
              content: `Error: Cannot rename '${agents[oldKey].id}' to '${newName}' because sub-agent '${agents[conflictKey].id}' already exists (agent IDs are case-insensitive).`
            }
          }

          const targetEntry = agents[oldKey]
          await updateHeadAgents(headSessionID, current => {
            const entry = current[oldKey]
            if (!entry) return null
            delete current[oldKey]
            current[newKey] = { ...entry, id: newName }
            return current
          })

          if (newKey !== oldKey) {
            await updateIndex(idx => {
              if (idx.bySession[targetEntry.sessionID]?.kind === "sub") {
                idx.bySession[targetEntry.sessionID] = {
                  kind: "sub",
                  headId: headSessionID,
                  key: newKey
                }
              }
              return idx
            })
          }

          return { content: `Successfully renamed sub-agent [${targetEntry.id}] to [${newName}].` }
        }

        if (action === "delete") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='delete'." }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const sid = agents[key].sessionID
          const displayId = agents[key].id

          await updateHeadAgents(headSessionID, current => {
            delete current[key]
            return current
          })

          await updateIndex(idx => {
            delete idx.bySession[sid]
            return idx
          })

          try {
            await ctx.session.remove({ sessionID: sid })
          } catch {}

          return { content: `Successfully deleted sub-agent [${displayId}] and removed session [${sid}].` }
        }

        if (action === "send") {
          if (!agent || !task || !message) {
            return { content: "Error: 'agent', 'task', and 'message' are all required for action='send'." }
          }

          const target = await getOrCreateAgentSession(headSessionID, agent)
          const agentKey = target.id.toLowerCase()
          let cwd = path.resolve(rootDir, target.workingDirectory || ".")

          if (workingDirectory) {
            const abs = path.resolve(rootDir, workingDirectory)
            cwd = abs
            try {
              await fs.mkdir(abs, { recursive: true })
              await ctx.session.move({ sessionID: target.sessionID, directory: abs })
            } catch {}
          } else {
            try {
              const sess = await ctx.session.get({ sessionID: target.sessionID })
              const live = sess?.directory || sess?.location?.directory
              if (typeof live === "string" && live) {
                cwd = path.resolve(live)
              }
            } catch {}
          }

          await updateHeadAgents(headSessionID, current => {
            const k = findAgentKey(current, target.id) || agentKey
            if (!current[k]) return null
            current[k] = {
              ...current[k],
              workingDirectory: cwd,
              status: "running",
              task
            }
            return current
          })

          if (taskFilePath) {
            const absTaskPath = path.resolve(rootDir, taskFilePath)
            await fs.mkdir(path.dirname(absTaskPath), { recursive: true })
            await fs.writeFile(absTaskPath, message, "utf-8")
          }

          const promptPayload = `<agent id="main" task="${task}">\n${message}\n</agent>`
          try {
            await ctx.session.prompt({ sessionID: target.sessionID, text: promptPayload })
          } catch {
            await ctx.session.prompt({
              sessionID: target.sessionID,
              text: promptPayload,
              delivery: "queue"
            })
          }

          const taskInfo: ActiveTaskInfo = { mainSessionID: headSessionID, agentId: target.id, task }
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
            content: `[status: running] Task "${task}" dispatched to sub-agent [${target.id}]. When the sub-agent finishes, you will be automatically triggered with its completion block.`
          }
        }

        if (action === "btw") {
          if (!agent || !question) {
            return { content: "Error: 'agent' and 'question' are required for action='btw'." }
          }

          const target = await getOrCreateAgentSession(headSessionID, agent)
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
                prompt: `You are sub-agent [${target.id.toUpperCase()}]. Context: ${target.role}. Question: ${question}`
              })
              answer = gen?.text || "No response received."
            } catch (e: any) {
              answer = `Failed to generate ephemeral response: ${e.message}`
            }
          }

          return { content: `[/btw answer from ${target.id}]:\n${answer}` }
        }

        if (action === "interrupt") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='interrupt'." }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const sid = agents[key].sessionID
          const displayId = agents[key].id
          const activeInfo = activeTasks.get(sid)
          activeTasks.delete(sid)

          try {
            await ctx.session.interrupt({ sessionID: sid, resume: false })
          } catch {}

          await setAgentStatus(
            displayId,
            { sessionID: sid, task: activeInfo?.task, status: "interrupted", finishedAt: Date.now() },
            headSessionID
          )

          let lastTool = ""
          let lastThinking = ""
          let lastText = ""

          try {
            const msgs = await ctx.session.context({ sessionID: sid })
            if (Array.isArray(msgs)) {
              for (let i = msgs.length - 1; i >= 0; i--) {
                const m = msgs[i]
                const isAssistant =
                  m?.role === "assistant" ||
                  m?.author === "assistant" ||
                  m?.agent === displayId ||
                  m?.type === "assistant"
                if (!isAssistant) continue

                const parts = Array.isArray(m.content) ? m.content : Array.isArray(m.parts) ? m.parts : []
                for (let j = parts.length - 1; j >= 0; j--) {
                  const p = parts[j]
                  if (!lastTool && (p?.type === "tool" || p?.type === "tool_use" || p?.tool)) {
                    const toolName = p.tool || p.name || "unknown"
                    const inputVal = p.state?.input ?? p.input ?? p.args
                    const statusVal = p.state?.status ? ` [${p.state.status}]` : ""
                    const inputStr = inputVal !== undefined ? `\nInput: ${JSON.stringify(inputVal)}` : ""
                    lastTool = `${toolName}${statusVal}${inputStr}`
                  }
                  if (!lastThinking && (p?.type === "thinking" || p?.type === "reasoning")) {
                    const thinkVal = p.thinking || p.text || p.content || ""
                    if (thinkVal) lastThinking = String(thinkVal)
                  }
                  if (!lastText && p?.type === "text" && p.text) {
                    lastText = String(p.text)
                  }
                  if (lastTool && lastThinking) break
                }

                if (!lastText && typeof m.text === "string" && m.text) lastText = m.text
                if (!lastText && typeof m.content === "string" && m.content) lastText = m.content
                if (lastTool || lastThinking || lastText) break
              }
            }
          } catch {}

          const sections: string[] = [`Interrupted sub-agent [${displayId}] (Session: ${sid}).`]
          if (lastThinking) sections.push(`Last Thinking:\n${lastThinking}`)
          if (lastTool) sections.push(`Last Tool Call:\n${lastTool}`)
          if (!lastThinking && !lastTool && lastText) sections.push(`Last Output:\n${lastText}`)
          if (!lastThinking && !lastTool && !lastText) {
            sections.push("No tool call or thinking was recorded before interruption.")
          }

          return { content: sections.join("\n\n") }
        }

        return {
          content: `Unknown action '${action}'. Supported: send, btw, create, rename, delete, interrupt, list.`
        }
      }
    })
  })
}
