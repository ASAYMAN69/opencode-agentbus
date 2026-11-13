import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  getAgentbusDir,
  getFlarePath,
  getInitActionPath,
  getSessionDir,
  isHeadSession,
  isSameDir,
  readFlare,
  readMap,
  removeFlareEntry,
  updateFlare,
  upsertMapEntry,
  writeMap
} from "./store.ts"
import type { ActiveTaskInfo, AgentRegistryEntry, FlareEntry, InitActionPayload } from "./types.ts"

export interface LifecycleDeps {
  ctx: any
  rootDir: string
  getHeadSessionID: () => Promise<string | undefined>
  setHeadSessionID: (sessionID: string) => Promise<void>
  getAgents: () => Promise<Record<string, AgentRegistryEntry>>
  saveAgents: (agents: Record<string, AgentRegistryEntry>) => Promise<void>
}

export function createLifecycleManager(deps: LifecycleDeps) {
  const { ctx, rootDir, getHeadSessionID, setHeadSessionID, getAgents, saveAgents } = deps
  const activeTasks = new Map<string, ActiveTaskInfo>()

  async function setAgentStatus(agentId: string, info: any, headSessionID?: string): Promise<void> {
    try {
      const statuses: any = (await ctx.storage.get("agent_statuses")) || {}
      statuses[agentId] = info
      await ctx.storage.set("agent_statuses", statuses)
    } catch {}

    // Update status in flare.json atomically under lock
    try {
      const targetHead = headSessionID || (await getHeadSessionID())
      if (targetHead) {
        await updateFlare(targetHead, entries => {
          const idx = entries.findIndex(
            e => (info?.sessionID && e.session === info.sessionID) || e.name === agentId
          )
          if (idx < 0) return null
          entries[idx].status = info?.status || "idle"
          if (info?.task !== undefined) {
            entries[idx].task = info.task
          }
          return entries
        })
      }
    } catch {}
  }

  async function checkSessionInterrupted(
    sessionID: string,
    agentId: string
  ): Promise<{ interrupted: boolean; reason: string; summary: string }> {
    try {
      const msgs = await ctx.session.context({ sessionID })
      let lastAssistantMsg: any = null
      if (Array.isArray(msgs)) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]
          if (m.role === "assistant" || m.author === "assistant" || m.agent === agentId || m.type === "assistant") {
            lastAssistantMsg = m
            break
          }
        }
      }

      if (!lastAssistantMsg) {
        return { interrupted: true, reason: "No output produced before interruption", summary: "" }
      }

      if (lastAssistantMsg.finish === "error" || lastAssistantMsg.error) {
        const reason =
          lastAssistantMsg.error?.message ||
          (typeof lastAssistantMsg.error === "string" ? lastAssistantMsg.error : "Turn interrupted with error")
        return { interrupted: true, reason, summary: "" }
      }

      if (Array.isArray(lastAssistantMsg.content)) {
        for (const item of lastAssistantMsg.content) {
          if (item.type === "tool") {
            const errMsg = item.state?.error?.message || item.error?.message || ""
            if (errMsg.toLowerCase().includes("interrupted") || errMsg.toLowerCase().includes("aborted")) {
              return { interrupted: true, reason: errMsg, summary: "" }
            }
          }
        }
      }

      try {
        const sess = await ctx.session.get({ sessionID })
        if (sess?.status?.type === "error") {
          return { interrupted: true, reason: sess.status.message || "Sub-agent error", summary: "" }
        }
      } catch {}

      const body = lastAssistantMsg.text || lastAssistantMsg.content || ""
      const summary = typeof body === "string" ? body : JSON.stringify(body)
      return { interrupted: false, reason: "", summary: summary || "Task completed." }
    } catch (err: any) {
      return { interrupted: true, reason: err?.message || String(err), summary: "" }
    }
  }

  async function handleSubAgentFinished(sid: string, info: ActiveTaskInfo): Promise<void> {
    if (!activeTasks.has(sid)) return
    activeTasks.delete(sid)

    try {
      let liveCwd = ""
      try {
        const sess = await ctx.session.get({ sessionID: sid })
        const rawDir = sess?.directory || sess?.location?.directory
        if (typeof rawDir === "string" && rawDir) {
          liveCwd = path.resolve(rawDir)
        }
      } catch {}

      if (liveCwd && info.mainSessionID) {
        await updateFlare(info.mainSessionID, entries => {
          const idx = entries.findIndex(e => e.session === sid)
          if (idx < 0 || entries[idx].cwd === liveCwd) return null
          entries[idx].cwd = liveCwd
          return entries
        })
      }

      const cwdAttr = liveCwd ? ` cwd="${liveCwd}"` : ""
      const result = await checkSessionInterrupted(sid, info.agentId)
      if (result.interrupted) {
        await setAgentStatus(
          info.agentId,
          { sessionID: sid, task: info.task, status: "interrupted", finishedAt: Date.now() },
          info.mainSessionID
        )

        await ctx.session.synthetic({
          sessionID: info.mainSessionID,
          text: `Sub-agent '${info.agentId}' was interrupted during task '${info.task}'${result.reason ? ` (${result.reason})` : ""}.`
        })

        if (info.mainSessionID) {
          const notification = `<agent id="${info.agentId}" task="${info.task}"${cwdAttr} status="interrupted">
Task was interrupted before completion. Reason: ${result.reason || "Execution stopped."}
</agent>`
          await ctx.session.prompt({
            sessionID: info.mainSessionID,
            text: notification,
            delivery: "queue"
          })
        }
      } else {
        await setAgentStatus(
          info.agentId,
          { sessionID: sid, task: info.task, status: "completed", finishedAt: Date.now() },
          info.mainSessionID
        )

        if (info.mainSessionID) {
          const notification = `<agent id="${info.agentId}" task="${info.task}"${cwdAttr}>
${result.summary}
</agent>`
          await ctx.session.prompt({
            sessionID: info.mainSessionID,
            text: notification,
            delivery: "queue"
          })
        }
      }
    } catch (err) {
      console.error("Error handling sub-agent finish:", err)
      await setAgentStatus(
        info.agentId,
        { sessionID: sid, task: info.task, status: "interrupted", finishedAt: Date.now() },
        info.mainSessionID
      )
      await ctx.session.synthetic({
        sessionID: info.mainSessionID,
        text: `Sub-agent '${info.agentId}' was interrupted or failed during task '${info.task}'.`
      })
    }
  }

  async function handleMainAgentDeleted(deletedMainSid: string): Promise<void> {
    const flareEntries = await readFlare(deletedMainSid)
    for (const sub of flareEntries) {
      if (sub?.session) {
        activeTasks.delete(sub.session)
        try {
          await ctx.session.remove({ sessionID: sub.session })
        } catch {}
      }
    }

    try {
      await fs.rm(getSessionDir(deletedMainSid), { recursive: true, force: true })
    } catch {}

    try {
      const mapEntries = await readMap()
      const filtered = mapEntries.filter(e => e.sessionId !== deletedMainSid)
      if (filtered.length !== mapEntries.length) {
        await writeMap(filtered)
      }
    } catch {}

    try {
      const registry = await getAgents()
      const flareSessionIds = new Set(flareEntries.map(e => e.session))
      let changed = false
      for (const [key, entry] of Object.entries(registry)) {
        if (flareSessionIds.has(entry.sessionID)) {
          delete registry[key]
          changed = true
        }
      }
      if (changed) await saveAgents(registry)
    } catch {}

    try {
      const currentHead = await getHeadSessionID()
      if (currentHead === deletedMainSid) {
        await ctx.storage.set("head_session_id", "")
      }
    } catch {}
  }

  async function findFlareBySubAgent(subSid: string): Promise<{ headId: string; entries: FlareEntry[] } | null> {
    try {
      const mapEntries = await readMap()
      const currentMain = mapEntries.find(e => isSameDir(e.workingDirectory, rootDir))?.sessionId
      if (currentMain) {
        const entries = await readFlare(currentMain)
        if (entries.some(e => e.session === subSid)) {
          return { headId: currentMain, entries }
        }
      }
    } catch {}

    try {
      const dirEntries = await fs.readdir(getAgentbusDir(), { withFileTypes: true })
      for (const dir of dirEntries) {
        if (dir.isDirectory()) {
          const headId = dir.name
          const entries = await readFlare(headId)
          if (entries.some(e => e.session === subSid)) {
            return { headId, entries }
          }
        }
      }
    } catch {}

    return null
  }

  async function handleMainDirectoryChanged(mainSid: string, newDir: string): Promise<void> {
    try {
      const mapEntries = await readMap()
      const idx = mapEntries.findIndex(e => e.sessionId === mainSid)
      if (idx >= 0 && !isSameDir(mapEntries[idx].workingDirectory, newDir)) {
        mapEntries[idx].workingDirectory = newDir
        await writeMap(mapEntries)
      }
    } catch {}
  }

  async function handleSubAgentDirectoryChanged(subSid: string, newDir: string): Promise<void> {
    const found = await findFlareBySubAgent(subSid)
    if (!found) return

    await updateFlare(found.headId, entries => {
      const idx = entries.findIndex(e => e.session === subSid)
      if (idx < 0 || entries[idx].cwd === newDir) return null
      entries[idx].cwd = newDir
      return entries
    })

    try {
      const registry = await getAgents()
      let changed = false
      for (const entry of Object.values(registry)) {
        if (entry.sessionID === subSid && entry.workingDirectory !== newDir) {
          entry.workingDirectory = newDir
          changed = true
        }
      }
      if (changed) await saveAgents(registry)
    } catch {}
  }

  async function handleSubAgentDeleted(deletedSid: string): Promise<void> {
    activeTasks.delete(deletedSid)

    try {
      const registry = await getAgents()
      let changed = false
      for (const [key, entry] of Object.entries(registry)) {
        if (entry.sessionID === deletedSid) {
          delete registry[key]
          changed = true
        }
      }
      if (changed) await saveAgents(registry)
    } catch {}

    const found = await findFlareBySubAgent(deletedSid)
    if (found) {
      await removeFlareEntry(found.headId, deletedSid)
    }
  }

  async function finalizeMainInit(
    sessionID: string,
    workingDirectory: string,
    userText: string,
    delivery: string
  ): Promise<void> {
    await setHeadSessionID(sessionID)

    const sessionDir = getSessionDir(sessionID)
    await fs.mkdir(sessionDir, { recursive: true })
    const flarePath = getFlarePath(sessionID)
    try {
      await fs.access(flarePath)
    } catch {
      try {
        await fs.writeFile(flarePath, "[]", "utf-8")
      } catch {}
    }

    await upsertMapEntry(workingDirectory, sessionID)

    try {
      const dirName = path.basename(workingDirectory) || workingDirectory
      await ctx.session.update({ sessionID, title: `MAIN | ${dirName}` })
    } catch {}

    if (userText) {
      await ctx.session.prompt({
        sessionID,
        text: userText,
        delivery: delivery || "steer"
      })
    } else {
      await ctx.session.synthetic({
        sessionID,
        text: "AgentBus initialized. This session is now the HEAD coordinator agent."
      })
    }
  }

  function startInitActionPoller(): void {
    let handlingInitAction = false
    setInterval(async () => {
      if (handlingInitAction) return
      const actionPath = getInitActionPath()
      try {
        const raw = await fs.readFile(actionPath, "utf-8")
        handlingInitAction = true
        try {
          await fs.unlink(actionPath)
        } catch {}

        const act = JSON.parse(raw) as InitActionPayload
        if (act?.action === "compact" && act?.prevSessionId) {
          try {
            await ctx.session.compact({ sessionID: act.prevSessionId })
          } catch (err) {
            console.error("Failed to compact existing main session:", err)
          }
        } else if (act?.action === "new_remove" && act?.prevSessionId && act?.newSessionId) {
          const prevFlare = await readFlare(act.prevSessionId)
          for (const sub of prevFlare) {
            if (sub?.session) {
              try {
                await ctx.session.remove({ sessionID: sub.session })
              } catch {}
            }
          }
          try {
            await fs.rm(getSessionDir(act.prevSessionId), { recursive: true, force: true })
          } catch {}
          await saveAgents({})
          await finalizeMainInit(
            act.newSessionId,
            act.workingDirectory || rootDir,
            act.userText || "",
            act.delivery || "steer"
          )
        } else if (act?.action === "sync_dir" && act?.sessionID && act?.directory) {
          if (await isHeadSession(act.sessionID)) {
            await handleMainDirectoryChanged(act.sessionID, act.directory)
          } else {
            await handleSubAgentDirectoryChanged(act.sessionID, act.directory)
          }
        } else if (act?.action === "new_keep" && act?.prevSessionId && act?.newSessionId) {
          const prevDir = getSessionDir(act.prevSessionId)
          const newDir = getSessionDir(act.newSessionId)
          try {
            await fs.rename(prevDir, newDir)
          } catch {}
          await finalizeMainInit(
            act.newSessionId,
            act.workingDirectory || rootDir,
            act.userText || "",
            act.delivery || "steer"
          )
        } else if (act?.action === "sync_dir" && act?.sessionID && act?.directory) {
          if (await isHeadSession(act.sessionID)) {
            await handleMainDirectoryChanged(act.sessionID, act.directory)
          } else {
            await handleSubAgentDirectoryChanged(act.sessionID, act.directory)
          }
        }
      } catch {
        // File does not exist or invalid JSON
      } finally {
        handlingInitAction = false
      }
    }, 300)
  }

  function subscribeEvents(): void {
    if (!ctx.event?.subscribe) return
    const abortCtrl = new AbortController()
    ;(async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abortCtrl.signal })) {
          if (event.type === "session.idle" || event.type === "session.status") {
            const sid = (event as any).sessionID || (event as any).data?.sessionID || (event as any).data?.id
            const statusType = (event as any).data?.status?.type || (event as any).status?.type
            if (sid && (statusType === "busy" || statusType === "running")) {
              const info = activeTasks.get(sid)
              if (info) {
                await setAgentStatus(
                  info.agentId,
                  { sessionID: sid, task: info.task, status: "running" },
                  info.mainSessionID
                )
              }
            } else if (sid && activeTasks.has(sid)) {
              const info = activeTasks.get(sid)!
              await handleSubAgentFinished(sid, info)
            }
          } else if (event.type === "session.updated" || event.type === "session.next.moved") {
            const sid = (event as any).data?.sessionID || (event as any).data?.info?.id || (event as any).sessionID
            if (sid) {
              const locDir = (event as any).data?.location?.directory || (event as any).location?.directory
              const subDir = (event as any).data?.subdirectory
              let newDir =
                (locDir && subDir ? path.resolve(locDir, subDir) : locDir) ||
                (event as any).data?.info?.directory ||
                (event as any).data?.directory ||
                (event as any).directory

              if (!newDir) {
                try {
                  const sess = await ctx.session.get({ sessionID: sid })
                  newDir = sess?.directory
                } catch {}
              }

              if (typeof newDir === "string" && newDir) {
                if (await isHeadSession(sid)) {
                  await handleMainDirectoryChanged(sid, newDir)
                } else {
                  await handleSubAgentDirectoryChanged(sid, newDir)
                }
              }
            }
          } else if (event.type === "session.deleted") {
            const sid = (event as any).data?.sessionID || (event as any).data?.info?.id || (event as any).sessionID
            if (sid) {
              if (await isHeadSession(sid)) {
                await handleMainAgentDeleted(sid)
              } else {
                await handleSubAgentDeleted(sid)
              }
            }
          }
        }
      } catch {}
    })()
  }

  return {
    activeTasks,
    setAgentStatus,
    handleSubAgentFinished,
    finalizeMainInit,
    startInitActionPoller,
    subscribeEvents
  }
}
