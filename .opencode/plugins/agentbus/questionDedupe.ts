import * as fs from "node:fs/promises"
import * as path from "node:path"
import { Database } from "bun:sqlite"
import { getAgentbusDir } from "./store.ts"

/**
 * Shared, cross-instance question-form dedupe backed by SQLite (bun:sqlite).
 *
 * Why SQLite: the claim is a single transactional INSERT OR IGNORE guarded by
 * the (sid, form_id) primary key, so every plugin instance/reload/process
 * atomically contends for the same row and exactly one wins. That removes the
 * custom O_EXCL lock file plus read-modify-write JSON cycle (and its
 * whole-file rewrites/races), gives inspectable state with sqlite3, and keeps
 * the TTL cleanup in the same transaction as the claim.
 *
 * Schema: form_claims(sid, form_id, claimed_at) with PRIMARY KEY(sid, form_id).
 * claimForm() returns the claim timestamp when this caller wins, or null when
 * another scope already holds a non-expired claim. releaseForm() removes a
 * claim only when it still carries the timestamp this caller received.
 */

export const FORM_CLAIM_TTL_MS = 10 * 60 * 1000

export interface FormClaim {
  sid: string
  formId: string
  claimedAt: number
}

const DB_FILENAME = "agentbus.db"

let database: Database | null = null

export function getQuestionDedupePath(): string {
  return path.join(getAgentbusDir(), DB_FILENAME)
}

async function openDatabase(): Promise<Database> {
  if (database) return database
  await fs.mkdir(getAgentbusDir(), { recursive: true })
  const dbPath = path.join(getAgentbusDir(), DB_FILENAME)
  // Two processes can start simultaneously and both contend for the new DB /
  // WAL creation. Retry the open+schema initialization on SQLITE_BUSY/LOCKED
  // instead of failing the claim, so the first caller wins and the other sees
  // the existing row (or claims its own key) rather than erroring.
  const deadline = Date.now() + 10_000
  for (;;) {
    let db: Database | null = null
    try {
      db = new Database(dbPath, { create: true })
      db.exec("PRAGMA busy_timeout = 5000")
      db.exec("PRAGMA journal_mode = WAL")
      db.exec(`
        CREATE TABLE IF NOT EXISTS form_claims (
          sid TEXT NOT NULL,
          form_id TEXT NOT NULL,
          claimed_at INTEGER NOT NULL,
          PRIMARY KEY (sid, form_id)
        )
      `)
      database = db
      return db
    } catch (err: any) {
      try { db?.close() } catch {}
      const msg = String(err?.message || err)
      const busy = err?.code === "SQLITE_BUSY" || err?.code === "SQLITE_LOCKED" || msg.includes("locked") || msg.includes("busy")
      if (!busy || Date.now() >= deadline) throw err
      await new Promise(r => setTimeout(r, 25 + Math.floor(Math.random() * 50)))
    }
  }
}

/**
 * Atomically claim (sid, formId) for FORM_CLAIM_TTL_MS. Returns the claim
 * timestamp on success, or null when a non-expired claim already exists.
 */
export async function claimForm(
  sid: string,
  formId: string,
  ttlMs: number = FORM_CLAIM_TTL_MS
): Promise<number | null> {
  const db = await openDatabase()
  const now = Date.now()
  const claim = db.transaction(
    (s: string, f: string, at: number, ttl: number): number | null => {
      db.run("DELETE FROM form_claims WHERE claimed_at < ?", [at - ttl])
      const info = db.run(
        "INSERT OR IGNORE INTO form_claims (sid, form_id, claimed_at) VALUES (?, ?, ?)",
        [s, f, at]
      )
      return info.changes > 0 ? at : null
    }
  )
  return claim.immediate(sid, formId, now, ttlMs)
}

/** Remove a claim only if it still matches the timestamp this caller received. */
export async function releaseForm(
  sid: string,
  formId: string,
  claimedAt: number
): Promise<void> {
  const db = await openDatabase()
  db.run(
    "DELETE FROM form_claims WHERE sid = ? AND form_id = ? AND claimed_at = ?",
    [sid, formId, claimedAt]
  )
}

/** Remove all expired claims; returns the number of rows deleted. */
export async function pruneFormClaims(ttlMs: number = FORM_CLAIM_TTL_MS): Promise<number> {
  const db = await openDatabase()
  const info = db.run("DELETE FROM form_claims WHERE claimed_at < ?", [Date.now() - ttlMs])
  return info.changes
}

/** Close the shared handle (tests/shutdown). */
export function closeQuestionDedupe(): void {
  if (database) {
    database.close()
    database = null
  }
}