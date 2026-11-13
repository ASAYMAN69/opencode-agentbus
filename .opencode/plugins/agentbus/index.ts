import * as fs from "node:fs/promises"
import * as path from "node:path"
import { createLifecycleManager } from "./lifecycle.ts"
import { buildSubAgentInstructions, DEFAULT_AGENTS, STATIC_HEAD_SYSTEM_PROMPT } from "./prompts.ts"
import { getAgentbusDir, getInitPromptPath, isHeadSession, isSameDir, readMap } from "./store.ts"
import { registerAgentbusTool } from "./tool.ts"
import type { AgentRegistryEntry } from "./types.ts"

export default {
  id: "agentbus",
  async setup(ctx: any) {
    const rootDir = ctx.location?.directory || process.cwd()

    async function getHeadSessionID(): Promise<string | undefined> {
      try {
        const saved = await ctx.storage.get("head_session_id")
        return typeof saved === "string" ? saved : undefined
      } catch {
        return undefined
      }
    }

    async function setHeadSessionID(sessionID: string): Promise<void> {
      await ctx.storage.set("head_session_id", sessionID)
    }

    let agentsLock: Promise<unknown> = Promise.resolve()
    function withAgentsLock<T>(fn: () => Promise<T>): Promise<T> {
      const next = agentsLock.then(fn, fn)
      agentsLock = next.catch(() => {})
      return next
    }

    async function getAgents(): Promise<Record<string, AgentRegistryEntry>> {
      try {
        return (await ctx.storage.get("agents")) || {}
      } catch {
        return {}
      }
    }

    async function saveAgents(agents: Record<string, AgentRegistryEntry>): Promise<void> {
      await ctx.storage.set("agents", agents)
    }

    async function isSubAgentSession(sessionID: string): Promise<boolean> {
      const registry = await getAgents()
      return Object.values(registry).some(a => a.sessionID === sessionID)
    }

    const lifecycle = createLifecycleManager({
      ctx,
      rootDir,
      getHeadSessionID,
      setHeadSessionID,
      getAgents,
      saveAgents
    })

    async function initSubAgentSession(
      agentId: string,
      role?: string,
      workingDirectory?: string,
      writeScope?: string[]
    ): Promise<AgentRegistryEntry> {
      return withAgentsLock(async () => {
        const registry = await getAgents()
        if (registry[agentId]) {
          return registry[agentId]
        }

        const template = DEFAULT_AGENTS[agentId] || {
          role: role || `Specialized sub-agent: ${agentId}`,
          workingDirectory: workingDirectory || ".",
          writeScope: writeScope || [`${agentId}/**`],
          skills: []
        }

        const dirName = path.basename(rootDir) || rootDir
        const session = await ctx.session.create({
          title: `${agentId} | ${dirName}`
        })

        try {
          const wd = template.workingDirectory || agentId
          const abs = path.resolve(rootDir, wd)
          await fs.mkdir(abs, { recursive: true })
          await ctx.session.move({ sessionID: session.id, directory: abs })
        } catch {}

        const headId = await getHeadSessionID()
        if (headId) {
          try {
            const headSession = await ctx.session.get({ sessionID: headId })
            if (headSession?.model) {
              await ctx.session.switchModel({
                sessionID: session.id,
                model: headSession.model
              })
            }
          } catch (e) {
            console.error("Failed to inherit model from head session:", e)
          }
        }

        const entry: AgentRegistryEntry = {
          id: agentId,
          sessionID: session.id,
          role: template.role,
          workingDirectory: workingDirectory || template.workingDirectory || ".",
          writeScope: writeScope || template.writeScope,
          skills: template.skills || []
        }

        registry[agentId] = entry
        await saveAgents(registry)
        await lifecycle.setAgentStatus(agentId, { sessionID: session.id, status: "idle" }, headId)

        return entry
      })
    }

    async function getOrCreateAgentSession(agentId: string): Promise<AgentRegistryEntry> {
      const registry = await getAgents()
      if (registry[agentId]) {
        try {
          const existing = await ctx.session.get({ sessionID: registry[agentId].sessionID })
          if (existing) return registry[agentId]
        } catch {}
        delete registry[agentId]
        await saveAgents(registry)
      }
      return initSubAgentSession(agentId)
    }

    lifecycle.subscribeEvents()
    lifecycle.startInitActionPoller()

    if (ctx.command?.transform) {
      await ctx.command.transform((cmdEditor: any) => {
        cmdEditor.add({
          name: "agentbus-init",
          description: "Initialize and lock the current session as the HEAD coordinator agent",
          execute: async (input: any) => {
            const sessionID = input?.sessionID
            if (!sessionID) return

            if (await isSubAgentSession(sessionID)) {
              await ctx.session.synthetic({
                sessionID,
                text: "Error: Sub-agent sessions are permanently forbidden from executing agentbus-init."
              })
              return
            }

            let userText = ""
            if (typeof input?.args === "string" && input.args.trim()) {
              userText = input.args.trim()
            } else if (Array.isArray(input?.args) && input.args.length > 0) {
              userText = input.args.join(" ").trim()
            } else if (typeof input?.prompt?.text === "string") {
              userText = input.prompt.text.replace(/^\/agentbus-init\s*/i, "").trim()
            } else if (typeof input?.text === "string") {
              userText = input.text.replace(/^\/agentbus-init\s*/i, "").trim()
            }

            const mapEntries = await readMap()
            const existing = mapEntries.find(e => isSameDir(e.workingDirectory, rootDir))

            if (existing?.sessionId === sessionID) {
              if (userText) {
                await ctx.session.prompt({
                  sessionID,
                  text: userText,
                  delivery: input?.delivery || "steer"
                })
              } else {
                await ctx.session.synthetic({
                  sessionID,
                  text: "AgentBus: This session is already initialized as the HEAD coordinator."
                })
              }
              return
            }

            if (existing?.sessionId && existing.sessionId !== sessionID) {
              await fs.mkdir(getAgentbusDir(), { recursive: true })
              const promptPath = getInitPromptPath()
              const tmpPath = `${promptPath}.tmp.${process.pid}.${Date.now()}`
              await fs.writeFile(
                tmpPath,
                JSON.stringify(
                  {
                    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    workingDirectory: rootDir,
                    newSessionId: sessionID,
                    prevSessionId: existing.sessionId,
                    userText,
                    delivery: input?.delivery || "steer"
                  },
                  null,
                  2
                ),
                "utf-8"
              )
              await fs.rename(tmpPath, promptPath)
              return
            }

            await lifecycle.finalizeMainInit(sessionID, rootDir, userText, input?.delivery || "steer")
          }
        })
      })
    }

    const injectInstructions = async (event: any) => {
      const isMain = event.sessionID ? await isHeadSession(event.sessionID) : false
      if (isMain) {
        event.system = event.system || []
        const exists = event.system.some(
          (p: any) => p.text && p.text.includes("=== AGENTBUS HEAD COORDINATOR MODE ===")
        )
        if (!exists) {
          event.system.push({ type: "text", text: STATIC_HEAD_SYSTEM_PROMPT })
        }
        return
      }

      const registry = await getAgents()
      const subAgent = Object.values(registry).find(a => a.sessionID === event.sessionID)
      if (subAgent) {
        event.system = event.system || []
        const exists = event.system.some(
          (p: any) => p.text && p.text.includes(`persistent sub-agent: [${subAgent.id.toUpperCase()}]`)
        )
        if (!exists) {
          event.system.push({ type: "text", text: await buildSubAgentInstructions(subAgent) })
        }
      }
    }

    if (ctx.session?.hook) {
      try {
        await ctx.session.hook("context", injectInstructions)
      } catch {}
      try {
        await ctx.session.hook("compaction", injectInstructions)
      } catch {}
    }

    await registerAgentbusTool({
      ctx,
      rootDir,
      getAgents,
      saveAgents,
      initSubAgentSession,
      getOrCreateAgentSession,
      activeTasks: lifecycle.activeTasks,
      setAgentStatus: lifecycle.setAgentStatus,
      handleSubAgentFinished: lifecycle.handleSubAgentFinished
    })

    return () => {}
  }
}
