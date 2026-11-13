import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import type { FlareEntry, MapEntry } from "./types.ts"

export function getAgentbusDir(): string {
  return path.join(os.homedir(), ".agents", ".agentbus")
}

export function getSessionDir(sessionID: string): string {
  return path.join(getAgentbusDir(), sessionID)
}

export function getFlarePath(sessionID: string): string {
  return path.join(getSessionDir(sessionID), "flare.json")
}

export function getMapPath(): string {
  return path.join(getAgentbusDir(), "map.json")
}

export function getInitPromptPath(): string {
  return path.join(getAgentbusDir(), "init_prompt.json")
}

export function getInitActionPath(): string {
  return path.join(getAgentbusDir(), "init_action.json")
}

let writeSeq = 0
const flareLocks = new Map<string, Promise<unknown>>()
let mapLock: Promise<unknown> = Promise.resolve()

function withFlareLock<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
  const prev = flareLocks.get(sessionID) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  flareLocks.set(sessionID, next.catch(() => {}))
  return next
}

function withMapLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = mapLock.then(fn, fn)
  mapLock = next.catch(() => {})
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

export async function readFlare(sessionID: string): Promise<FlareEntry[]> {
  try {
    const content = await fs.readFile(getFlarePath(sessionID), "utf-8")
    const parsed = JSON.parse(content)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function writeFlare(sessionID: string, entries: FlareEntry[]): Promise<void> {
  return withFlareLock(sessionID, () => atomicWriteJson(getFlarePath(sessionID), entries))
}

export async function updateFlare(
  sessionID: string,
  updater: (entries: FlareEntry[]) => FlareEntry[] | null
): Promise<void> {
  return withFlareLock(sessionID, async () => {
    const entries = await readFlare(sessionID)
    const next = updater(entries)
    if (next !== null) {
      await atomicWriteJson(getFlarePath(sessionID), next)
    }
  })
}

export async function updateFlareEntry(
  sessionID: string,
  entry: Partial<FlareEntry> & { session: string; name: string; cwd: string }
): Promise<void> {
  return updateFlare(sessionID, entries => {
    const idx = entries.findIndex(e => e.session === entry.session)
    if (idx >= 0) {
      entries[idx] = {
        ...entries[idx],
        ...entry,
        status: entry.status ?? entries[idx].status ?? "idle"
      }
    } else {
      entries.push({
        ...entry,
        status: entry.status ?? "idle"
      })
    }
    return entries
  })
}

export async function removeFlareEntry(sessionID: string, subAgentSessionID: string): Promise<void> {
  return updateFlare(sessionID, entries => entries.filter(e => e.session !== subAgentSessionID))
}

export async function isHeadSession(sessionID: string): Promise<boolean> {
  try {
    const stat = await fs.stat(getSessionDir(sessionID))
    return stat.isDirectory()
  } catch {
    return false
  }
}

export async function readMap(): Promise<MapEntry[]> {
  try {
    const content = await fs.readFile(getMapPath(), "utf-8")
    const parsed = JSON.parse(content)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function writeMap(entries: MapEntry[]): Promise<void> {
  return withMapLock(() => atomicWriteJson(getMapPath(), entries))
}

export async function upsertMapEntry(workingDirectory: string, sessionId: string): Promise<void> {
  return withMapLock(async () => {
    const entries = await readMap()
    const idx = entries.findIndex(e => isSameDir(e.workingDirectory, workingDirectory))
    if (idx >= 0) {
      entries[idx].workingDirectory = workingDirectory
      entries[idx].sessionId = sessionId
    } else {
      entries.push({ workingDirectory, sessionId })
    }
    await atomicWriteJson(getMapPath(), entries)
  })
}
