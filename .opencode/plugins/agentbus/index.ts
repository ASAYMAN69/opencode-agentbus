import * as fs from "node:fs/promises"
import * as path from "node:path"
import { createLifecycleManager } from "./lifecycle.ts"
import { buildSubAgentInstructions, DEFAULT_AGENTS, STATIC_HEAD_SYSTEM_PROMPT } from "./prompts.ts"
import {
  findAgentKey,
  getAgentbusDir,
  getInitPromptPath,
  getMainByCwd,
  migrateLegacyStoreIfNeeded,
  readHeadAgents,
  resolveSession,
  updateHeadAgents,
  updateIndex
} from "./store.ts"
import { registerAgentbusTool } from "./tool.ts"
import type { AgentRegistryEntry } from "./types.ts"

export default {
  id: "agentbus",
  async setup(ctx: any) {
    const rootDir = ctx.location?.directory || process.cwd()

    // Ensure legacy map.json + flare.json are migrated on startup if index.json doesn't exist yet
    await migrateLegacyStoreIfNeeded().catch(() => {})

    async function findSubAgentEntry(sessionID: string): Promise<AgentRegistryEntry | undefined> {
      const resolved = await resolveSession(sessionID)
      if (!resolved || resolved.kind !== "sub") return undefined
      const agents = await readHeadAgents(resolved.headId)
      return agents[resolved.key] || Object.values(agents).find(a => a.sessionID === sessionID)
    }

    async function isSubAgentSession(sessionID: string): Promise<boolean> {
      const resolved = await resolveSession(sessionID)
      return resolved?.kind === "sub"
    }

    const lifecycle = createLifecycleManager({ ctx, rootDir })

    async function initSubAgentSession(
      headSessionID: string,
      agentId: string,
      role?: string,
      workingDirectory?: string,
      writeScope?: string[]
    ): Promise<AgentRegistryEntry> {
      const agents = await readHeadAgents(headSessionID)
      const existingKey = findAgentKey(agents, agentId)
      if (existingKey && agents[existingKey]) {
        return agents[existingKey]
      }

      const lowerKey = agentId.toLowerCase()
      const template = DEFAULT_AGENTS[lowerKey] || DEFAULT_AGENTS[agentId] || {
        role: role || `Specialized sub-agent: ${agentId}`,
        workingDirectory: workingDirectory || ".",
        writeScope: writeScope || [`${agentId}/**`],
        skills: []
      }

      const dirName = path.basename(rootDir) || rootDir
      const session = await ctx.session.create({
        title: `${agentId} | ${dirName}`
      })

      const resolvedCwd = path.resolve(rootDir, workingDirectory || template.workingDirectory || ".")
      try {
        await fs.mkdir(resolvedCwd, { recursive: true })
        await ctx.session.move({ sessionID: session.id, directory: resolvedCwd })
      } catch {}

      if (headSessionID) {
        try {
          const headSession = await ctx.session.get({ sessionID: headSessionID })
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
        workingDirectory: resolvedCwd,
        writeScope: writeScope || template.writeScope,
        skills: template.skills || [],
        status: "idle"
      }

      await updateHeadAgents(headSessionID, current => {
        current[lowerKey] = entry
        return current
      })

      await updateIndex(idx => {
        idx.bySession[session.id] = {
          kind: "sub",
          headId: headSessionID,
          key: lowerKey
        }
        return idx
      })

      return entry
    }

    async function getOrCreateAgentSession(headSessionID: string, agentId: string): Promise<AgentRegistryEntry> {
      const agents = await readHeadAgents(headSessionID)
      const existingKey = findAgentKey(agents, agentId)
      if (existingKey && agents[existingKey]) {
        const entry = agents[existingKey]
        try {
          const existing = await ctx.session.get({ sessionID: entry.sessionID })
          if (existing) return entry
        } catch {}
        await updateHeadAgents(headSessionID, current => {
          delete current[existingKey]
          return current
        })
        await updateIndex(idx => {
          delete idx.bySession[entry.sessionID]
          return idx
        })
      }
      return initSubAgentSession(headSessionID, agentId)
    }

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
                text: "Error: Sub-agent sessions cannot execute agentbus-init."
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

            const existingHeadId = await getMainByCwd(rootDir)
            if (existingHeadId) {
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
                    prevSessionId: existingHeadId,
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
      const resolved = event.sessionID ? await resolveSession(event.sessionID) : undefined
      if (resolved?.kind === "main") {
        event.system = event.system || []
        const exists = event.system.some(
          (p: any) => p?.text && p.text.includes("=== AGENTBUS HEAD COORDINATOR MODE ===")
        )
        if (!exists) {
          event.system.push({ type: "text", text: STATIC_HEAD_SYSTEM_PROMPT })
        }
        return
      }

      if (resolved?.kind === "sub") {
        const subAgent = await findSubAgentEntry(event.sessionID)
        if (!subAgent) return
        const subPrompt = await buildSubAgentInstructions(subAgent)
        event.system = event.system || []
        const exists = event.system.some(
          (p: any) => p?.text && p.text.includes(`You are a persistent sub-agent: [${subAgent.id.toUpperCase()}].`)
        )
        if (!exists) {
          event.system.push({ type: "text", text: subPrompt })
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
      initSubAgentSession,
      getOrCreateAgentSession,
      activeTasks: lifecycle.activeTasks,
      setAgentStatus: lifecycle.setAgentStatus,
      handleSubAgentFinished: lifecycle.handleSubAgentFinished
    })

    lifecycle.startInitActionPoller()
    lifecycle.subscribeEvents()
  }
}
