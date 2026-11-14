import { Plugin } from "@opencode/plugin/tui"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createSignal, onCleanup } from "solid-js"

interface FlareEntry {
  session: string
  name: string
  cwd: string
  status?: string
  task?: string
}

interface InitPromptData {
  id: string
  workingDirectory: string
  newSessionId: string
  prevSessionId: string
  userText?: string
  delivery?: string
}

export default Plugin.define({
  id: "agentbus.tui",
  setup(context: any) {
    const agentbusDir = path.join(os.homedir(), ".agents", ".agentbus")

    const [headSessions, setHeadSessions] = createSignal<Set<string>>(new Set())
    const [headFlares, setHeadFlares] = createSignal<Map<string, FlareEntry[]>>(new Map())
    const [flareMap, setFlareMap] = createSignal<Map<string, FlareEntry>>(new Map())
    const [blinkOn, setBlinkOn] = createSignal<boolean>(true)

    let handlingPrompt = false
    let isInitialRead = true
    const knownSubSessions = new Set<string>()
    const lastSyncedDirs = new Map<string, string>()

    const normDir = (d: string) => {
      const resolved = path.resolve(d)
      return process.platform === "win32" ? resolved.toLowerCase() : resolved
    }

    const syncLiveDirectories = (
      flares: Map<string, FlareEntry>,
      heads: Set<string>,
      headDirs: Map<string, string>
    ) => {
      // Check sub-agent directories from TUI live session cache
      for (const [sid, entry] of flares.entries()) {
        const liveDir = context.data?.session?.get?.(sid)?.directory
        if (typeof liveDir === "string" && liveDir && normDir(liveDir) !== normDir(entry.cwd || ".")) {
          if (lastSyncedDirs.get(sid) !== normDir(liveDir)) {
            lastSyncedDirs.set(sid, normDir(liveDir))
            writeInitAction({ action: "sync_dir", sessionID: sid, directory: liveDir })
          }
        }
      }
      // Check main agent directories from TUI live session cache
      for (const headId of heads) {
        const liveDir = context.data?.session?.get?.(headId)?.directory
        const recordedDir = headDirs.get(headId)
        if (
          typeof liveDir === "string" &&
          liveDir &&
          recordedDir &&
          normDir(liveDir) !== normDir(recordedDir)
        ) {
          if (lastSyncedDirs.get(headId) !== normDir(liveDir)) {
            lastSyncedDirs.set(headId, normDir(liveDir))
            writeInitAction({ action: "sync_dir", sessionID: headId, directory: liveDir })
          }
        }
      }
    }

    const openSubAgentTab = (sessionID: string) => {
      if (!sessionID || typeof sessionID !== "string" || !sessionID.startsWith("ses")) return
      const tabs = context.ui?.tabs || context.tabs
      if (!tabs || typeof tabs.open !== "function") return
      try {
        void Promise.resolve(tabs.open(sessionID)).catch(() => {})
      } catch {}
    }

    const writeInitAction = (payload: Record<string, unknown>) => {
      try {
        fs.mkdirSync(agentbusDir, { recursive: true })
        const actionPath = path.join(agentbusDir, "init_action.json")
        const tmpPath = `${actionPath}.tmp.${process.pid}.${Date.now()}`
        fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf-8")
        fs.renameSync(tmpPath, actionPath)
      } catch {}
    }

    const handleInitPrompt = async (promptData: InitPromptData) => {
      handlingPrompt = true
      try {
        const dirName = path.basename(promptData.workingDirectory) || promptData.workingDirectory
        while (true) {
          const choice = await context.ui?.dialog?.select?.({
            title: "Another Main Agent Exists",
            message: `A main agent (${promptData.prevSessionId}) already exists for ${dirName}.`,
            options: [
              { title: "Compact — Compact existing main agent and open it", value: "compact" },
              { title: "New — Replace with a brand new main agent", value: "new" },
              { title: "Cancel — Stop initiation", value: "cancel" }
            ]
          })

          if (!choice || choice === "cancel") {
            return
          }

          if (choice === "compact") {
            writeInitAction({
              action: "compact",
              prevSessionId: promptData.prevSessionId,
              newSessionId: promptData.newSessionId,
              workingDirectory: promptData.workingDirectory
            })
            try {
              if (typeof context.ui?.router?.navigate === "function") {
                context.ui.router.navigate("session", { sessionID: promptData.prevSessionId })
              } else if (typeof context.route?.navigate === "function") {
                context.route.navigate("session", { sessionID: promptData.prevSessionId })
              }
            } catch {}
            return
          }

          if (choice === "new") {
            const subChoice = await context.ui?.dialog?.select?.({
              title: "Existing Sub-Agents",
              message: "What should happen to the existing sub-agents?",
              options: [
                { title: "Remove existing subagents", value: "remove" },
                { title: "Keep existing subagents", value: "keep" },
                { title: "Back", value: "back" }
              ]
            })

            if (!subChoice || subChoice === "back") {
              continue
            }

            if (subChoice === "remove") {
              writeInitAction({
                action: "new_remove",
                prevSessionId: promptData.prevSessionId,
                newSessionId: promptData.newSessionId,
                workingDirectory: promptData.workingDirectory,
                userText: promptData.userText || "",
                delivery: promptData.delivery || "steer"
              })
              return
            }

            if (subChoice === "keep") {
              writeInitAction({
                action: "new_keep",
                prevSessionId: promptData.prevSessionId,
                newSessionId: promptData.newSessionId,
                workingDirectory: promptData.workingDirectory,
                userText: promptData.userText || "",
                delivery: promptData.delivery || "steer"
              })
              return
            }
          }
        }
      } finally {
        handlingPrompt = false
      }
    }

    const readData = () => {
      if (!handlingPrompt) {
        const promptPath = path.join(agentbusDir, "init_prompt.json")
        try {
          if (fs.existsSync(promptPath)) {
            const raw = fs.readFileSync(promptPath, "utf-8")
            const parsed = JSON.parse(raw) as InitPromptData
            const curSid = context.ui?.router?.current?.()?.sessionID
            const curDir = curSid ? context.data?.session?.get?.(curSid)?.directory : undefined
            const tuiDir = curDir || context.directory || context.data?.path?.directory || process.cwd()
            const matchesTui =
              (curSid && curSid === parsed?.newSessionId) ||
              (parsed?.workingDirectory && tuiDir && normDir(tuiDir) === normDir(parsed.workingDirectory))
            if (matchesTui && parsed?.prevSessionId && parsed?.newSessionId) {
              try {
                fs.unlinkSync(promptPath)
              } catch {}
              void handleInitPrompt(parsed)
            }
          }
        } catch {}
      }
      const nextHeads = new Set<string>()
      const nextHeadFlares = new Map<string, FlareEntry[]>()
      const nextFlares = new Map<string, FlareEntry>()
      const headDirs = new Map<string, string>()

      try {
        const indexPath = path.join(agentbusDir, "index.json")
        if (fs.existsSync(indexPath)) {
          const idx = JSON.parse(fs.readFileSync(indexPath, "utf-8"))
          if (idx?.bySession && typeof idx.bySession === "object") {
            for (const [sid, info] of Object.entries<any>(idx.bySession)) {
              if (info?.kind === "main") {
                const headId = info.headId || sid
                nextHeads.add(headId)
                if (typeof info.cwd === "string" && info.cwd) {
                  headDirs.set(headId, info.cwd)
                }
              }
            }
          }
          if (idx?.byCwd && typeof idx.byCwd === "object") {
            for (const [cwd, headId] of Object.entries<any>(idx.byCwd)) {
              if (typeof headId === "string" && headId) {
                nextHeads.add(headId)
                if (!headDirs.has(headId)) headDirs.set(headId, cwd)
              }
            }
          }
        }
      } catch {}

      const headsDir = path.join(agentbusDir, "heads")
      try {
        if (fs.existsSync(headsDir)) {
          const entries = fs.readdirSync(headsDir, { withFileTypes: true })
          for (const entry of entries) {
            if (!entry.isDirectory()) continue
            const headId = entry.name
            nextHeads.add(headId)
            const agentsPath = path.join(headsDir, headId, "agents.json")
            try {
              const raw = fs.readFileSync(agentsPath, "utf-8")
              const parsed = JSON.parse(raw)
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const validEntries: FlareEntry[] = []
                for (const item of Object.values<any>(parsed)) {
                  if (item && typeof item.sessionID === "string" && typeof item.id === "string") {
                    const fe: FlareEntry = {
                      session: item.sessionID,
                      name: item.id,
                      cwd: item.workingDirectory || ".",
                      status: item.status || "idle",
                      task: item.task
                    }
                    validEntries.push(fe)
                    nextFlares.set(fe.session, fe)
                  }
                }
                nextHeadFlares.set(headId, validEntries)
              }
            } catch {}
          }
        }
      } catch {}

      setHeadSessions(nextHeads)
      setHeadFlares(nextHeadFlares)
      setFlareMap(nextFlares)
      syncLiveDirectories(nextFlares, nextHeads, headDirs)

      const currentSid = context.ui?.router?.current?.()?.sessionID
      const currentSessionDir = currentSid ? context.data?.session?.get?.(currentSid)?.directory : undefined
      const localDir = context.directory || context.data?.path?.directory || process.cwd()

      const isLocalHead = (headId: string, entries: FlareEntry[]): boolean => {
        const mainDir = headDirs.get(headId) || context.data?.session?.get?.(headId)?.directory
        if (currentSid) {
          if (currentSid === headId) return true
          if (entries.some((e) => e.session === currentSid)) return true
          if (currentSessionDir && mainDir) {
            return normDir(currentSessionDir) === normDir(mainDir)
          }
          return false
        }
        if (localDir && mainDir) {
          return normDir(localDir) === normDir(mainDir)
        }
        return false
      }

      for (const [headId, entries] of nextHeadFlares.entries()) {
        const shouldOpenForHead = !isInitialRead && isLocalHead(headId, entries)
        for (const item of entries) {
          const sid = item.session
          if (!knownSubSessions.has(sid)) {
            knownSubSessions.add(sid)
            if (shouldOpenForHead) {
              openSubAgentTab(sid)
            }
          }
        }
      }
      isInitialRead = false
    }

    readData()

    // Event-driven watcher on ~/.agents/.agentbus/ so flare.json changes stream immediately to the sidebar
    let watcher: fs.FSWatcher | undefined
    const subWatchers = new Map<string, fs.FSWatcher>()
    const syncSubWatchers = () => {
      const headsDir = path.join(agentbusDir, "heads")
      try {
        if (!fs.existsSync(headsDir)) return
        const entries = fs.readdirSync(headsDir, { withFileTypes: true })
        const activeDirs = new Set<string>()
        for (const entry of entries) {
          if (entry.isDirectory()) {
            activeDirs.add(entry.name)
            if (!subWatchers.has(entry.name)) {
              try {
                const subWatcher = fs.watch(path.join(headsDir, entry.name), (_ev, fname) => {
                  if (!fname || !String(fname).includes(".tmp.")) {
                    readData()
                  }
                })
                subWatchers.set(entry.name, subWatcher)
              } catch {}
            }
          }
        }
        for (const [name, w] of subWatchers.entries()) {
          if (!activeDirs.has(name)) {
            w.close()
            subWatchers.delete(name)
          }
        }
      } catch {}
    }

    try {
      fs.mkdirSync(agentbusDir, { recursive: true })
      watcher = fs.watch(agentbusDir, { recursive: true }, (_eventType, filename) => {
        const fname = filename ? String(filename) : ""
        if (!fname || (!fname.includes(".tmp.") && (fname.endsWith("flare.json") || fname.endsWith("init_prompt.json") || !fname.includes(".")))) {
          readData()
        }
      })
    } catch {
      // Fallback for platforms where recursive fs.watch is unavailable: watch root + each session subdir
      try {
        syncSubWatchers()
        watcher = fs.watch(agentbusDir, () => {
          syncSubWatchers()
          readData()
        })
      } catch {}
    }

    // Fallback poll in case fs.watch misses an event
    const interval = setInterval(readData, 2000)
    const blinkInterval = setInterval(() => setBlinkOn(v => !v), 500)
    const unsubMoved = context.data?.on?.("session.next.moved", () => readData())
    const unsubUpdated = context.data?.on?.("session.updated", () => readData())
    onCleanup(() => {
      watcher?.close()
      for (const w of subWatchers.values()) w.close()
      subWatchers.clear()
      clearInterval(interval)
      clearInterval(blinkInterval)
      unsubMoved?.()
      unsubUpdated?.()
    })

    function getBadge(sid: string) {
      if (!sid) return null

      if (headSessions().has(sid)) {
        return <text bg="red" fg="#d0d0d0" bold> MAIN </text>
      }

      const entry = flareMap().get(sid)
      if (entry?.name) {
        return <text bg="yellow" fg="black" bold> {entry.name.toUpperCase()} </text>
      }

      return null
    }

    // 1. Badge directly above prompt box (just below the chat history/title)
    const unregisterComposerSlot = context.ui?.slot?.({
      prepend: "session.composer.top",
      render: () => {
        const currentRoute = context.ui?.router?.current?.()
        const sid = currentRoute?.sessionID
        if (!sid) return null
        const badge = getBadge(sid)
        if (!badge) return null
        return (
          <box paddingBottom={1}>
            {badge}
          </box>
        )
      }
    })

    function formatTaskName(task?: string, maxLen = 22): string {
      if (!task) return ""
      const singleLine = task.replace(/\s+/g, " ").trim()
      if (singleLine.length <= maxLen) return singleLine
      return `${singleLine.slice(0, Math.max(0, maxLen - 3))}...`
    }

    function renderStatusRow(entry: FlareEntry, includeName: boolean) {
      const status = entry.status || "idle"
      const upperName = entry.name.toUpperCase()
      const taskText = formatTaskName(entry.task)
      const label = taskText ? (includeName ? `${upperName} - ${taskText}` : taskText) : (includeName ? upperName : "")

      const dotColor =
        status === "running" ? "yellow" :
        status === "completed" ? "green" :
        status === "interrupted" ? "red" :
        "#606060"

      const textColor =
        status === "running" ? "#a0a0a0" :
        status === "completed" || status === "interrupted" ? "#808080" :
        "#606060"

      const dot = status === "running" ? (blinkOn() ? "● " : "  ") : "● "

      return (
        <box flexDirection="row">
          <text fg={dotColor} bold={status !== "idle"}>{dot}</text>
          {label ? <text fg={textColor}>{label}</text> : null}
        </box>
      )
    }

    // 2. Right navbar / sidebar: Show processes and status of each delegated sub-agent from flare.json
    const unregisterSidebarSlot = context.ui?.slot?.({
      append: "sidebar.content",
      render: ({ sessionID }: { sessionID?: string }) => {
        if (!sessionID) return null

        // Main agent: show all sub-agent statuses from this session's flare.json
        const isMain = headSessions().has(sessionID)
        if (isMain) {
          const entries = headFlares().get(sessionID) || []
          if (entries.length === 0) {
            return (
              <box paddingLeft={1}>
                <text fg="#606060">no sub-agents</text>
              </box>
            )
          }
          return (
            <box paddingLeft={1} flexDirection="column">
              {entries.map((entry) => renderStatusRow(entry, true))}
            </box>
          )
        }

        // Sub-agent: show its own status from flare.json
        const flareEntry = flareMap().get(sessionID)
        if (flareEntry) {
          return (
            <box paddingLeft={1}>
              {renderStatusRow(flareEntry, false)}
            </box>
          )
        }

        return null
      }
    })

    return () => {
      unregisterComposerSlot?.()
      unregisterSidebarSlot?.()
    }
  }
})
