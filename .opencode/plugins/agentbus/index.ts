import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { createCatalogue } from "./catalog.ts"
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
import { applyAgentConfig, registerAgentbusTool, type SubAgentCreateOpts } from "./tool.ts"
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
      const byKey = agents[resolved.key]
      if (byKey && byKey.sessionID === sessionID) return byKey
      return Object.values(agents).find(a => a.sessionID === sessionID)
    }

    async function isSubAgentSession(sessionID: string): Promise<boolean> {
      const resolved = await resolveSession(sessionID)
      return resolved?.kind === "sub"
    }

    const catalogue = createCatalogue({ rootDir })

    // Install the orchestration skill from the plugin's own files into the
    // OpenCode skills directory on load and remove it on unload. It is also
    // shipped in the repo under skills/ for `npx skills add`.
    async function installOrchestrationSkill(): Promise<() => Promise<void>> {
      const pluginDir = (import.meta as any).dir || process.cwd()
      const src = path.join(pluginDir, "skills", "agentbus-orchestration", "SKILL.md")
      const dstDir = path.join(os.homedir(), ".config", "opencode", "skills", "agentbus-orchestration")
      const dst = path.join(dstDir, "SKILL.md")
      let content = ""
      try {
        content = await fs.readFile(src, "utf-8")
      } catch {
        return async () => {}
      }
      const ensure = async () => {
        try {
          if (!content) content = await fs.readFile(src, "utf-8")
          let existing = ""
          try {
            existing = await fs.readFile(dst, "utf-8")
          } catch {}
          if (existing !== content) {
            await fs.mkdir(dstDir, { recursive: true })
            await fs.writeFile(dst, content, "utf-8")
          }
        } catch {}
      }
      await ensure()
      const timer = setInterval(() => {
        void ensure()
      }, 3000)
      return async () => {
        clearInterval(timer)
        try {
          await fs.rm(dstDir, { recursive: true, force: true })
        } catch {}
      }
    }
    const uninstallOrchestrationSkill = await installOrchestrationSkill()

    const lifecycle = createLifecycleManager({
      ctx,
      rootDir,
      onCatalogueEvent: () => catalogue.invalidate(),
      catalogue
    })

    async function initSubAgentSession(
      headSessionID: string,
      agentId: string,
      opts?: SubAgentCreateOpts
    ): Promise<AgentRegistryEntry> {
      const role = opts?.role
      const workingDirectory = opts?.workingDirectory
      const writeScope = opts?.writeScope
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

      let snapProviderID: string | undefined
      let snapModelID: string | undefined
      let snapVariant: string | undefined
      let snapAgentMode: string | undefined

      if (opts?.cfg && (opts.cfg.modelID || opts.cfg.providerID || opts.cfg.modelRef || opts.cfg.effort || opts.cfg.mode)) {
        const applied = await applyAgentConfig(ctx, catalogue, session.id, opts.cfg)
        snapProviderID = applied.model.providerID
        snapModelID = applied.model.id
        snapVariant = applied.model.variant
        snapAgentMode = applied.mode || undefined
      } else if (headSessionID) {
        try {
          const headSession = await ctx.session.get({ sessionID: headSessionID })
          if (headSession?.model) {
            await ctx.session.switchModel({
              sessionID: session.id,
              model: headSession.model
            })
            snapProviderID = headSession.model.providerID
            snapModelID = headSession.model.id || headSession.model.modelID
            snapVariant = headSession.model.variant
          }
          if (headSession?.agent) snapAgentMode = headSession.agent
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
        status: "idle",
        ...(snapProviderID ? { providerID: snapProviderID } : {}),
        ...(snapModelID ? { modelID: snapModelID } : {}),
        ...(snapVariant ? { variant: snapVariant } : {}),
        ...(snapAgentMode ? { agentMode: snapAgentMode } : {})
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
            if (existingHeadId === sessionID) {
              // Already the head for this workspace: short-circuit with a
              // fast response instead of enqueueing a re-init.
              return `AgentBus: this session is already the main head for ${rootDir}.`
            }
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

            // First init: enqueue to the existing poller and return immediately.
            // The HTTP command path never runs init work and never awaits a
            // plugin reload; the poller (~300ms, handlingInitAction guard)
            // calls finalizeMainInit, which is serialized and idempotent.
            const enqueueResult = await lifecycle.enqueueFirstInit(
              sessionID,
              rootDir,
              userText,
              input?.delivery || "steer"
            )
            if (enqueueResult === "queued") {
              return "AgentBus: initialization queued; the HEAD coordinator will start shortly."
            }
            if (enqueueResult === "already_queued") {
              return "AgentBus: initialization already queued for this session."
            }
            if (enqueueResult === "busy") {
              return "AgentBus: another initialization is in progress; retry shortly."
            }
            return "AgentBus: this session is already registered as the main head."
          }
        })
      })
    }

    const injectInstructions = async (event: any) => {
      const resolved = event.sessionID ? await resolveSession(event.sessionID) : undefined
      // AgentBus prompts are appended ONLY to sessions explicitly registered by
      // /agentbus-init (kind "main", headId === own session id) or provisioned by
      // it as sub-agents (kind "sub"). Normal sessions get nothing.
      if (resolved?.kind === "main" && resolved.headId === event.sessionID) {
        event.system = event.system || []
        const exists = event.system.some(
          (p: any) => p?.text && p.text.includes("=== AGENTBUS HEAD COORDINATOR MODE ===")
        )
        if (!exists) {
          event.system.push({ type: "text", text: STATIC_HEAD_SYSTEM_PROMPT })
        }
        const queued = lifecycle.consumePendingNotifications(event.sessionID)
        if (queued.length > 0) {
          event.system.push({
            type: "text",
            text: `Sub-agent completion(s) received:\n\n${queued.join("\n\n")}`
          })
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
      catalogue,
      initSubAgentSession,
      getOrCreateAgentSession,
      activeTasks: lifecycle.activeTasks,
      setAgentStatus: lifecycle.setAgentStatus,
      handleSubAgentFinished: lifecycle.handleSubAgentFinished
    })

    lifecycle.startInitActionPoller()
    lifecycle.subscribeEvents()
    void lifecycle.rehydrateRunningTasks()
    return uninstallOrchestrationSkill
  }
}
