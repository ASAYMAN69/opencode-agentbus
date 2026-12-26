import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { DEFAULT_AGENTS } from "./prompts.ts"
import type {
  AgentbusIndex,
  AgentbusIndexSession,
  AgentRegistryEntry,
  FlareEntry,
  MapEntry
} from "./types.ts"

export function getAgentbusDir(): string {
  return path.join(os.homedir(), ".agents", ".agentbus")
}

export function getIndexPath(): string {
  return path.join(getAgentbusDir(), "index.json")
}

export function getHeadsDir(): string {
  return path.join(getAgentbusDir(), "heads")
}

export function getHeadDir(headId: string): string {
  return path.join(getHeadsDir(), headId)
}

export function getHeadAgentsPath(headId: string): string {
  return path.join(getHeadDir(headId), "agents.json")
}

export function getInitPromptPath(): string {
  return path.join(getAgentbusDir(), "init_prompt.json")
}

export function getInitActionPath(): string {
  return path.join(getAgentbusDir(), "init_action.json")
}

export function getInitLockPath(): string {
  return path.join(getAgentbusDir(), "init.lock")
}

let writeSeq = 0
let indexLock: Promise<unknown> = Promise.resolve()
const headLocks = new Map<string, Promise<unknown>>()

function withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = indexLock.then(fn, fn)
  indexLock = next.catch(() => {})
  return next
}

function withHeadLock<T>(headId: string, fn: () => Promise<T>): Promise<T> {
  const prev = headLocks.get(headId) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  headLocks.set(headId, next.catch(() => {}))
  return next
}

export function normalizeDirPath(dir: string): string {
  const resolved = path.resolve(dir)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export function isSameDir(a: string, b: string): boolean {
  return normalizeDirPath(a) === normalizeDirPath(b)
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.rename(src, dest)
      return
    } catch (err: any) {
      if ((err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") && attempt < 2) {
        await new Promise(r => setTimeout(r, 15 * (attempt + 1)))
        continue
      }
      throw err
    }
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${++writeSeq}`
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8")
  await renameWithRetry(tmpPath, filePath)
}

function emptyIndex(): AgentbusIndex {
  return { byCwd: {}, bySession: {} }
}

/** Migrates legacy map.json + <headId>/flare.json into index.json + heads/<headId>/agents.json once. */
export async function migrateLegacyStoreIfNeeded(): Promise<AgentbusIndex> {
  try {
    const raw = await fs.readFile(getIndexPath(), "utf-8")
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.byCwd === "object" && typeof parsed.bySession === "object") {
      return parsed as AgentbusIndex
    }
  } catch {}

  const index = emptyIndex()
  const baseDir = getAgentbusDir()

  let mapEntries: MapEntry[] = []
  try {
    const mapRaw = await fs.readFile(path.join(baseDir, "map.json"), "utf-8")
    const parsed = JSON.parse(mapRaw)
    if (Array.isArray(parsed)) mapEntries = parsed
  } catch {}

  for (const m of mapEntries) {
    if (!m?.sessionId || !m?.workingDirectory) continue
    const normCwd = normalizeDirPath(m.workingDirectory)
    index.byCwd[normCwd] = m.sessionId
    index.bySession[m.sessionId] = {
      kind: "main",
      headId: m.sessionId,
      cwd: normCwd
    }

    let flareEntries: FlareEntry[] = []
    try {
      const flareRaw = await fs.readFile(path.join(baseDir, m.sessionId, "flare.json"), "utf-8")
      const parsed = JSON.parse(flareRaw)
      if (Array.isArray(parsed)) flareEntries = parsed
    } catch {}

    const agents: Record<string, AgentRegistryEntry> = {}
    for (const f of flareEntries) {
      if (!f?.session || !f?.name) continue
      const key = f.name.toLowerCase()
      const template = DEFAULT_AGENTS[key] || DEFAULT_AGENTS[f.name]
      agents[key] = {
        id: f.name,
        sessionID: f.session,
        role: template?.role || `Specialized sub-agent: ${f.name}`,
        workingDirectory: f.cwd || normCwd,
        writeScope: template?.writeScope || [`${f.name}/**`],
        skills: template?.skills || [],
        status: f.status || "idle",
        ...(f.task ? { task: f.task } : {})
      }
    }

    for (const [key, entry] of Object.entries(agents)) {
      index.bySession[entry.sessionID] = {
        kind: "sub",
        headId: m.sessionId,
        key
      }
    }

    await atomicWriteJson(getHeadAgentsPath(m.sessionId), agents)
  }

  if (Object.keys(index.byCwd).length > 0 || Object.keys(index.bySession).length > 0) {
    await atomicWriteJson(getIndexPath(), index)
  }
  return index
}

export async function readIndex(): Promise<AgentbusIndex> {
  try {
    const raw = await fs.readFile(getIndexPath(), "utf-8")
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.byCwd === "object" && typeof parsed.bySession === "object") {
      return parsed as AgentbusIndex
    }
  } catch {}
  return migrateLegacyStoreIfNeeded()
}

export async function updateIndex(
  updater: (index: AgentbusIndex) => AgentbusIndex | null
): Promise<AgentbusIndex> {
  return withIndexLock(async () => {
    const current = await readIndex()
    const next = updater(current)
    if (next !== null) {
      await atomicWriteJson(getIndexPath(), next)
      return next
    }
    return current
  })
}

export async function resolveSession(sessionID: string): Promise<AgentbusIndexSession | undefined> {
  if (!sessionID) return undefined
  const index = await readIndex()
  return index.bySession[sessionID]
}

export async function getMainByCwd(cwd: string): Promise<string | undefined> {
  if (!cwd) return undefined
  const norm = normalizeDirPath(cwd)
  const index = await readIndex()
  if (index.byCwd[norm]) return index.byCwd[norm]
  for (const [k, headId] of Object.entries(index.byCwd)) {
    if (isSameDir(k, norm)) return headId
  }
  return undefined
}

export async function readHeadAgents(headId: string): Promise<Record<string, AgentRegistryEntry>> {
  if (!headId) return {}
  try {
    const raw = await fs.readFile(getHeadAgentsPath(headId), "utf-8")
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, AgentRegistryEntry>
    }
  } catch {}
  return {}
}

export async function updateHeadAgents(
  headId: string,
  updater: (agents: Record<string, AgentRegistryEntry>) => Record<string, AgentRegistryEntry> | null
): Promise<Record<string, AgentRegistryEntry>> {
  return withHeadLock(headId, async () => {
    const current = await readHeadAgents(headId)
    const next = updater(current)
    if (next !== null) {
      await atomicWriteJson(getHeadAgentsPath(headId), next)
      return next
    }
    return current
  })
}

export function findAgentKey(agents: Record<string, AgentRegistryEntry>, agentId: string): string | undefined {
  const lower = agentId.toLowerCase()
  if (agents[lower]) return lower
  return Object.keys(agents).find(k => k.toLowerCase() === lower || agents[k]?.id?.toLowerCase() === lower)
}

const EMPTY_LOCK_GRACE_MS = 2000

const lockChains = new Map<string, Promise<unknown>>()

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, "utf-8")
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === "EPERM"
  }
}

async function readLockOwner(lockPath: string): Promise<number | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(lockPath, "utf-8"))
    return typeof parsed?.pid === "number" ? parsed.pid : null
  } catch {
    return null
  }
}

/**
 * Cross-process, cross-instance mutex backed by an O_EXCL lock file plus an
 * in-process promise chain. The lock file records the owner PID; a lock is
 * only reclaimed when that PID is dead (or the file is empty/unparseable and
 * older than the tiny write window), so a live init holding the lock is never
 * stolen. Callers must keep critical sections short; init-action writes and
 * finalization do. Question-form dedupe uses SQLite (see questionDedupe.ts).
 */
async function acquireFileLock<T>(lockPath: string, fn: () => Promise<T>, waitMs: number): Promise<T> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const handle = await fs.open(lockPath, "wx")
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
        return await fn()
      } finally {
        await handle.close()
        await fs.unlink(lockPath).catch(() => {})
      }
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err
      const owner = await readLockOwner(lockPath)
      let stale = false
      if (owner === null) {
        try {
          const st = await fs.stat(lockPath)
          stale = Date.now() - st.mtimeMs > EMPTY_LOCK_GRACE_MS
        } catch {
          stale = true
        }
      } else {
        stale = !isPidAlive(owner)
      }
      if (stale) {
        await fs.unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for agentbus lock: ${lockPath}`)
      }
      await new Promise(r => setTimeout(r, 10 + Math.floor(Math.random() * 25)))
    }
  }
}

export function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  waitMs = 3000
): Promise<T> {
  const prev = lockChains.get(lockPath) ?? Promise.resolve()
  const next = prev.then(
    () => acquireFileLock(lockPath, fn, waitMs),
    () => acquireFileLock(lockPath, fn, waitMs)
  )
  lockChains.set(lockPath, next.catch(() => {}))
  return next
}

export async function readInitAction(): Promise<InitActionPayload | null> {
  return readJsonFile<InitActionPayload>(getInitActionPath())
}

/**
 * Enqueue a first-init action atomically. Never clobbers a pending action for
 * another session; returns "busy" in that case so the caller can retry.
 */
export async function enqueueFirstInitAction(
  action: InitActionPayload
): Promise<"queued" | "already_queued" | "busy"> {
  return withFileLock(getInitActionPath() + ".lock", async () => {
    const existing = await readInitAction()
    if (existing?.newSessionId === action.newSessionId) return "already_queued"
    if (existing && existing.newSessionId !== action.newSessionId) return "busy"
    await atomicWriteJson(getInitActionPath(), action)
    return "queued"
  })
}
