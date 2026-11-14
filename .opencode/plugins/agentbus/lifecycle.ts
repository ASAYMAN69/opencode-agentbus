import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  findAgentKey,
  getHeadAgentsPath,
  getHeadDir,
  getInitActionPath,
  normalizeDirPath,
  readHeadAgents,
  resolveSession,
  updateHeadAgents,
  updateIndex
} from "./store.ts"
import type { ActiveTaskInfo, InitActionPayload } from "./types.ts"

export interface LifecycleDeps {
  ctx: any
  rootDir: string
}

export function createLifecycleManager(deps: LifecycleDeps) {
  const { ctx, rootDir } = deps
  const activeTasks = new Map<string, ActiveTaskInfo>()

  async function setAgentStatus(agentId: string, info: any, headSessionID?: string): Promise<void> {
    let targetHead = headSessionID
    if (!targetHead && info?.sessionID) {
      const resolved = await resolveSession(info.sessionID)
      if (resolved) targetHead = resolved.headId
    }
    if (!targetHead) return

    try {
      await updateHeadAgents(targetHead, agents => {
        const key =
          (info?.sessionID
            ? Object.keys(agents).find(k => agents[k]?.sessionID === info.sessionID)
            : undefined) || findAgentKey(agents, agentId)
        if (!key || !agents[key]) return null
        agents[key] = {
          ...agents[key],
          status: info?.status || "idle",
          ...(info?.task !== undefined ? { task: info.task } : {}),
          ...(info?.finishedAt !== undefined ? { finishedAt: info.finishedAt } : {})
        }
        return agents
      })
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
        await updateHeadAgents(info.mainSessionID, agents => {
          const key = Object.keys(agents).find(k => agents[k]?.sessionID === sid)
          if (!key || agents[key].workingDirectory === liveCwd) return null
          agents[key] = { ...agents[key], workingDirectory: liveCwd }
          return agents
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
    const agents = await readHeadAgents(deletedMainSid)
    for (const sub of Object.values(agents)) {
      if (sub?.sessionID) {
        activeTasks.delete(sub.sessionID)
        try {
          await ctx.session.remove({ sessionID: sub.sessionID })
        } catch {}
      }
    }

    try {
      await fs.rm(getHeadDir(deletedMainSid), { recursive: true, force: true })
    } catch {}

    await updateIndex(idx => {
      for (const [cwd, hid] of Object.entries(idx.byCwd)) {
        if (hid === deletedMainSid) delete idx.byCwd[cwd]
      }
      for (const [sid, entry] of Object.entries(idx.bySession)) {
        if (entry.headId === deletedMainSid) delete idx.bySession[sid]
      }
      return idx
    })
  }

  async function handleMainDirectoryChanged(mainSid: string, newDir: string): Promise<void> {
    const normNew = normalizeDirPath(newDir)
    await updateIndex(idx => {
      const existing = idx.bySession[mainSid]
      if (!existing || existing.kind !== "main") return null
      if (existing.cwd === normNew && idx.byCwd[normNew] === mainSid) return null

      for (const [cwd, hid] of Object.entries(idx.byCwd)) {
        if (hid === mainSid) delete idx.byCwd[cwd]
      }
      idx.byCwd[normNew] = mainSid
      idx.bySession[mainSid] = { kind: "main", headId: mainSid, cwd: normNew }
      return idx
    })
  }

  async function handleSubAgentDirectoryChanged(subSid: string, newDir: string): Promise<void> {
    const resolved = await resolveSession(subSid)
    if (!resolved || resolved.kind !== "sub") return

    await updateHeadAgents(resolved.headId, agents => {
      const key = agents[resolved.key]
        ? resolved.key
        : Object.keys(agents).find(k => agents[k]?.sessionID === subSid)
      if (!key || agents[key].workingDirectory === newDir) return null
      agents[key] = { ...agents[key], workingDirectory: newDir }
      return agents
    })
  }

  async function handleSubAgentDeleted(deletedSid: string): Promise<void> {
    activeTasks.delete(deletedSid)
    const resolved = await resolveSession(deletedSid)
    if (!resolved || resolved.kind !== "sub") return

    await updateHeadAgents(resolved.headId, agents => {
      const key = agents[resolved.key]?.sessionID === deletedSid
        ? resolved.key
        : Object.keys(agents).find(k => agents[k]?.sessionID === deletedSid)
      if (!key) return null
      delete agents[key]
      return agents
    })

    await updateIndex(idx => {
      if (!idx.bySession[deletedSid]) return null
      delete idx.bySession[deletedSid]
      return idx
    })
  }

  async function finalizeMainInit(
    sessionID: string,
    workingDirectory: string,
    userText: string,
    delivery: string
  ): Promise<void> {
    const headDir = getHeadDir(sessionID)
    await fs.mkdir(headDir, { recursive: true })
    const agentsPath = getHeadAgentsPath(sessionID)
    try {
      await fs.access(agentsPath)
    } catch {
      try {
        await fs.writeFile(agentsPath, "{}", "utf-8")
      } catch {}
    }

    const normCwd = normalizeDirPath(workingDirectory)
    await updateIndex(idx => {
      for (const [cwd, hid] of Object.entries(idx.byCwd)) {
        if (cwd === normCwd || hid === sessionID) delete idx.byCwd[cwd]
      }
      idx.byCwd[normCwd] = sessionID
      idx.bySession[sessionID] = { kind: "main", headId: sessionID, cwd: normCwd }
      return idx
    })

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
          const prevAgents = await readHeadAgents(act.prevSessionId)
          for (const sub of Object.values(prevAgents)) {
            if (sub?.sessionID) {
              try {
                await ctx.session.remove({ sessionID: sub.sessionID })
              } catch {}
            }
          }
          try {
            await fs.rm(getHeadDir(act.prevSessionId), { recursive: true, force: true })
          } catch {}
          await updateIndex(idx => {
            for (const [sid, entry] of Object.entries(idx.bySession)) {
              if (entry.headId === act.prevSessionId) delete idx.bySession[sid]
            }
            return idx
          })
          await finalizeMainInit(
            act.newSessionId,
            act.workingDirectory || rootDir,
            act.userText || "",
            act.delivery || "steer"
          )
        } else if (act?.action === "new_keep" && act?.prevSessionId && act?.newSessionId) {
          if (act.prevSessionId !== act.newSessionId) {
            const prevDir = getHeadDir(act.prevSessionId)
            const newDir = getHeadDir(act.newSessionId)
            try {
              await fs.mkdir(path.dirname(newDir), { recursive: true })
              await fs.rename(prevDir, newDir)
            } catch {}
            await updateIndex(idx => {
              delete idx.bySession[act.prevSessionId!]
              for (const [sid, entry] of Object.entries(idx.bySession)) {
                if (entry.kind === "sub" && entry.headId === act.prevSessionId) {
                  idx.bySession[sid] = { ...entry, headId: act.newSessionId! }
                }
              }
              return idx
            })
          }
          await finalizeMainInit(
            act.newSessionId,
            act.workingDirectory || rootDir,
            act.userText || "",
            act.delivery || "steer"
          )
        } else if (act?.action === "sync_dir" && act?.sessionID && act?.directory) {
          const resolved = await resolveSession(act.sessionID)
          if (resolved?.kind === "main") {
            await handleMainDirectoryChanged(act.sessionID, act.directory)
          } else if (resolved?.kind === "sub") {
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
                const resolved = await resolveSession(sid)
                if (resolved?.kind === "main") {
                  await handleMainDirectoryChanged(sid, newDir)
                } else if (resolved?.kind === "sub") {
                  await handleSubAgentDirectoryChanged(sid, newDir)
                }
              }
            }
          } else if (event.type === "session.deleted") {
            const sid = (event as any).data?.sessionID || (event as any).data?.info?.id || (event as any).sessionID
            if (sid) {
              const resolved = await resolveSession(sid)
              if (resolved?.kind === "main") {
                await handleMainAgentDeleted(sid)
              } else if (resolved?.kind === "sub") {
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
