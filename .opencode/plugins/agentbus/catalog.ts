import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

// ---------------------------------------------------------------------------
// Catalogue: authenticated in-process HTTP access to the local OpenCode
// service, with merging, in-memory caching, fuzzy search and model-ref
// resolution. This is the ONLY module that talks to list endpoints.
//
// Why HTTP instead of ctx.*.list(): plugin ctx getters are truncated to
// config-registered entries (ctx.command.list() returned 5 vs the full 105
// over HTTP). Every fetch passes an explicit location[directory] — without
// it the server silently returns only built-in defaults.
// ---------------------------------------------------------------------------

export interface SearchQuery {
  query?: string
  providerID?: string
  limit?: number
  offset?: number
  refresh?: boolean
}

export interface Page<T> {
  total: number
  offset: number
  limit: number
  nextOffset: number | null
  cacheAgeMs: number
  fetchedAt: string
  results: T[]
}

export interface ModelSlim {
  providerID: string
  id: string
  name: string
  family?: string
  variants: string[]
  input: string[]
  contextLimit?: number
}

export interface ModeSlim {
  id: string
  name: string
  description?: string
  mode: string
}

export interface CommandSlim {
  kind: "command" | "skill"
  name: string
  id?: string
  description?: string
  autoinvoke?: boolean
}

export interface ModelRefInput {
  modelID?: string
  providerID?: string
  modelRef?: string
  effort?: string
}

export interface ResolvedModel {
  providerID: string
  id: string
  variant?: string
  model: ModelSlim
}

type CatalogueKind = "models" | "modes" | "commands"

const TTL_MS = 60000
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 20

interface ServiceInfo {
  url: string
  password: string
}

async function loadServiceInfo(): Promise<ServiceInfo> {
  const candidates: string[] = []
  const xdg = process.env.XDG_STATE_HOME
  if (xdg) candidates.push(path.join(xdg, "opencode", "service.json"))
  candidates.push(path.join(os.homedir(), ".local", "state", "opencode", "service.json"))
  candidates.push(path.join(os.homedir(), ".opencode", "service.json"))
  for (const candidate of candidates) {
    try {
      const raw = await fs.readFile(candidate, "utf-8")
      const parsed = JSON.parse(raw)
      if (parsed?.url && parsed?.password) {
        return { url: String(parsed.url).replace(/\/+$/, ""), password: String(parsed.password) }
      }
    } catch {}
  }
  throw new Error(
    "Cannot locate the local OpenCode service registration (service.json). Catalogue, fork and export actions are unavailable."
  )
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/^[@/]+/, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return false
  let i = 0
  for (const ch of haystack) {
    if (ch === needle[i]) i++
    if (i >= needle.length) return true
  }
  return i >= needle.length
}

function scoreFields(fields: string[], description: string, query: string): number {
  const q = query.trim().toLowerCase().replace(/^[@/]+/, "")
  if (!q) return 0
  const tokens = tokenize(q)
  const lowered = fields.map(f => f.toLowerCase())
  let score = 0
  for (const field of lowered) {
    if (field === q) score = Math.max(score, 100)
  }
  if (score === 100) return score + 50
  for (const token of tokens) {
    let best = 0
    for (const field of lowered) {
      if (field.startsWith(token)) best = Math.max(best, 80)
      else if (field.includes(token)) best = Math.max(best, 60)
      else if (isSubsequence(token, field.replace(/[^a-z0-9]/g, ""))) best = Math.max(best, 20)
    }
    score += best
    if (description.toLowerCase().includes(token)) score += 10
  }
  return score
}

function paginate<T>(all: T[], q: SearchQuery, cacheAgeMs: number, fetchedAt: string): Page<T> {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(q.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT))
  const offset = Math.max(0, Math.floor(q.offset ?? 0) || 0)
  const results = all.slice(offset, offset + limit)
  const next = offset + results.length
  return {
    total: all.length,
    offset,
    limit,
    nextOffset: next < all.length ? next : null,
    cacheAgeMs,
    fetchedAt,
    results
  }
}

export function createCatalogue(deps: { rootDir: string }) {
  const { rootDir } = deps
  const cache = new Map<CatalogueKind, { at: number; data: unknown[] }>()
  const inflight = new Map<CatalogueKind, Promise<unknown[]>>()

  async function fetchJson(apiPath: string, init?: { method?: string; body?: unknown }): Promise<any> {
    const svc = await loadServiceInfo()
    const auth = Buffer.from(`opencode:${svc.password}`).toString("base64")
    const res = await fetch(`${svc.url}${apiPath}`, {
      method: init?.method || "GET",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json"
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined
    })
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`OpenCode service ${init?.method || "GET"} ${apiPath} failed (${res.status}): ${text.slice(0, 300)}`)
    }
    if (!text.trim()) return {} // 204 No Content (e.g. form reply) is success
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`OpenCode service returned non-JSON for ${apiPath}`)
    }
  }

  function locationQuery(): string {
    return `?location[directory]=${encodeURIComponent(rootDir)}`
  }

  async function fetchKind(kind: CatalogueKind): Promise<unknown[]> {
    if (kind === "models") {
      const r = await fetchJson(`/api/model${locationQuery()}`)
      const rows: any[] = Array.isArray(r?.data) ? r.data : []
      const slim: ModelSlim[] = rows.map(m => ({
        providerID: String(m.providerID || ""),
        id: String(m.id || m.modelID || ""),
        name: String(m.name || m.id || ""),
        family: m.family ? String(m.family) : undefined,
        variants: Array.isArray(m.variants) ? m.variants.map((v: any) => String(v?.id || v)).filter(Boolean) : [],
        input: Array.isArray(m.capabilities?.input) ? m.capabilities.input.map(String) : [],
        contextLimit: typeof m.limit?.context === "number" ? m.limit.context : undefined
      }))
      return slim
    }
    if (kind === "modes") {
      const r = await fetchJson(`/api/agent${locationQuery()}`)
      const rows: any[] = Array.isArray(r?.data) ? r.data : []
      const slim: ModeSlim[] = rows.map(a => ({
        id: String(a.id || ""),
        name: String(a.name || a.id || ""),
        description: a.description ? String(a.description) : undefined,
        mode: String(a.mode || "")
      }))
      return slim
    }
    const [cmdRes, skillRes] = await Promise.all([
      fetchJson(`/api/command${locationQuery()}`),
      fetchJson(`/api/skill${locationQuery()}`)
    ])
    const merged: CommandSlim[] = []
    for (const c of Array.isArray(cmdRes?.data) ? cmdRes.data : []) {
      merged.push({ kind: "command", name: String(c.name || ""), description: c.description ? String(c.description) : undefined })
    }
    for (const s of Array.isArray(skillRes?.data) ? skillRes.data : []) {
      merged.push({
        kind: "skill",
        name: String(s.name || s.id || ""),
        id: String(s.id || s.name || ""),
        description: s.description ? String(s.description) : undefined,
        autoinvoke: typeof s.autoinvoke === "boolean" ? s.autoinvoke : undefined
      })
    }
    return merged
  }

  async function getKind<T>(kind: CatalogueKind, refresh?: boolean): Promise<{ data: T[]; cacheAgeMs: number; fetchedAt: string }> {
    const hit = cache.get(kind)
    if (!refresh && hit && Date.now() - hit.at < TTL_MS) {
      return { data: hit.data as T[], cacheAgeMs: Date.now() - hit.at, fetchedAt: new Date(hit.at).toISOString() }
    }
    let pending = inflight.get(kind)
    if (!pending) {
      pending = fetchKind(kind)
      inflight.set(kind, pending)
      pending
        .then(data => {
          cache.set(kind, { at: Date.now(), data })
        })
        .catch(() => {})
        .finally(() => {
          inflight.delete(kind)
        })
    }
    const data = (await pending) as T[]
    const stored = cache.get(kind)
    const at = stored?.at ?? Date.now()
    return { data, cacheAgeMs: refresh ? 0 : Date.now() - at, fetchedAt: new Date(at).toISOString() }
  }

  function invalidate(kind?: CatalogueKind): void {
    if (kind) cache.delete(kind)
    else cache.clear()
  }

  function searchEntries<T extends { name: string }>(
    entries: T[],
    q: SearchQuery,
    fieldsOf: (e: T) => string[],
    descriptionOf: (e: T) => string
  ): T[] {
    const query = (q.query || "").trim()
    if (!query) {
      return [...entries].sort((a, b) => a.name.localeCompare(b.name) || fieldsOf(a).join(" ").localeCompare(fieldsOf(b).join(" ")))
    }
    return entries
      .map(e => ({ e, score: scoreFields(fieldsOf(e), descriptionOf(e), query) }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || a.e.name.localeCompare(b.e.name))
      .map(x => x.e)
  }

  async function listModels(q: SearchQuery = {}): Promise<Page<ModelSlim>> {
    const { data, cacheAgeMs, fetchedAt } = await getKind<ModelSlim>("models", q.refresh)
    const filtered = q.providerID ? data.filter(m => m.providerID === q.providerID) : data
    const searched = searchEntries(filtered, q, m => [m.id, m.name, m.providerID, m.family || ""], m => `${m.id} ${m.name}`)
    return paginate(searched, q, cacheAgeMs, fetchedAt)
  }

  async function listModes(q: SearchQuery = {}): Promise<Page<ModeSlim>> {
    const { data, cacheAgeMs, fetchedAt } = await getKind<ModeSlim>("modes", q.refresh)
    const searched = searchEntries(data, q, m => [m.id, m.name], m => m.description || "")
    return paginate(searched, q, cacheAgeMs, fetchedAt)
  }

  async function listCommands(q: SearchQuery & { kind?: "all" | "command" | "skill" } = {}): Promise<Page<CommandSlim>> {
    const { data, cacheAgeMs, fetchedAt } = await getKind<CommandSlim>("commands", q.refresh)
    const kind = q.kind || "all"
    const filtered = kind === "all" ? data : data.filter(c => c.kind === kind)
    const searched = searchEntries(filtered, q, c => [c.name, c.id || ""], c => c.description || "")
    return paginate(searched, q, cacheAgeMs, fetchedAt)
  }

  async function suggestNames(kind: CatalogueKind, query: string, n = 5): Promise<string[]> {
    if (!query.trim()) return []
    const page =
      kind === "models"
        ? await listModels({ query, limit: n })
        : kind === "modes"
          ? await listModes({ query, limit: n })
          : await listCommands({ query, limit: n })
    return page.results.map((r: any) => (kind === "models" ? `${r.providerID}/${r.id}` : r.name))
  }

  async function resolveModelRef(
    input: ModelRefInput,
    current?: { providerID?: string; id?: string; variant?: string }
  ): Promise<ResolvedModel> {
    let providerID = input.providerID
    let modelID = input.modelID
    if (input.modelRef) {
      const slash = input.modelRef.indexOf("/")
      if (slash <= 0) {
        throw new Error(`Invalid modelRef '${input.modelRef}'. Expected '<providerID>/<modelID>'.`)
      }
      providerID = input.modelRef.slice(0, slash)
      modelID = input.modelRef.slice(slash + 1)
    }
    const wantsChange = Boolean(providerID || modelID || input.effort)
    if (!wantsChange && current?.providerID && current?.id) {
      const { data } = await getKind<ModelSlim>("models")
      const found = data.find(m => m.providerID === current.providerID && m.id === current.id)
      return {
        providerID: current.providerID,
        id: current.id,
        variant: current.variant,
        model: found || { providerID: current.providerID, id: current.id, name: current.id, variants: [], input: [] }
      }
    }
    if (providerID && !modelID) modelID = current?.id
    if (!providerID && !modelID && input.effort && current?.providerID && current?.id) {
      providerID = current.providerID
      modelID = current.id
    }
    if (!providerID && !modelID) {
      throw new Error("No model specified: pass modelID, providerID, modelRef, or effort.")
    }
    const { data } = await getKind<ModelSlim>("models")
    let slim: ModelSlim | undefined
    if (!providerID && modelID) {
      const candidates = data.filter(m => m.id === modelID)
      if (candidates.length === 0) {
        const suggestions = await suggestNames("models", modelID)
        throw new Error(
          `Model '${modelID}' not found in any provider.${suggestions.length ? ` Similar: ${suggestions.join(", ")}` : ""}`
        )
      }
      slim =
        candidates.find(m => m.providerID === current?.providerID) ||
        (candidates.length === 1
          ? candidates[0]
          : undefined)
      if (!slim) {
        const providers = [...new Set(candidates.map(c => c.providerID))].join(", ")
        throw new Error(
          `Model '${modelID}' exists under multiple providers (${providers}). Pass providerID or modelRef '<provider>/${modelID}' to disambiguate.`
        )
      }
    } else if (providerID && modelID) {
      slim = data.find(m => m.providerID === providerID && m.id === modelID)
      if (!slim) {
        const suggestions = await suggestNames("models", modelID)
        throw new Error(
          `Model '${providerID}/${modelID}' not found.${suggestions.length ? ` Similar: ${suggestions.join(", ")}` : ""}`
        )
      }
    }
    if (!slim) throw new Error(`Model '${modelID}' could not be resolved.`)
    const sameAsCurrent = Boolean(current && current.providerID === slim.providerID && current.id === slim.id)
    const effort = input.effort ?? (sameAsCurrent ? current?.variant : undefined)
    if (effort) {
      if (slim.variants.length === 0) {
        throw new Error(`Model '${slim.providerID}/${slim.id}' has no effort variants, but effort '${effort}' was requested.`)
      }
      if (!slim.variants.includes(effort)) {
        throw new Error(
          `Invalid effort '${effort}' for model '${slim.providerID}/${slim.id}'. Valid effort levels: ${slim.variants.join(", ")}.`
        )
      }
    }
    return { providerID: slim.providerID, id: slim.id, variant: effort, model: slim }
  }

  async function validateMode(mode: string): Promise<ModeSlim> {
    const { data } = await getKind<ModeSlim>("modes")
    const found = data.find(m => m.id === mode)
    if (found) return found
    const suggestions = await suggestNames("modes", mode)
    throw new Error(
      `Unknown agent mode '${mode}'. Available modes: ${data.map(m => m.id).join(", ")}.${suggestions.length ? ` Similar: ${suggestions.join(", ")}` : ""}`
    )
  }

  async function findCommandOrSkill(name: string): Promise<CommandSlim | null> {
    const clean = name.trim().replace(/^\//, "")
    const { data } = await getKind<CommandSlim>("commands")
    const asCommand = data.find(c => c.kind === "command" && c.name === clean)
    if (asCommand) return asCommand
    const asSkill = data.find(c => c.kind === "skill" && (c.id === clean || c.name === clean))
    return asSkill || null
  }

  async function validateSkills(ids: string[]): Promise<void> {
    if (!ids.length) return
    const { data } = await getKind<CommandSlim>("commands")
    const skillIds = new Set(data.filter(c => c.kind === "skill").map(c => c.id || c.name))
    const unknown = ids.filter(id => !skillIds.has(id))
    if (unknown.length) {
      const suggestions = await suggestNames("commands", unknown[0])
      throw new Error(
        `Unknown skill(s): ${unknown.join(", ")}. Skills are the @-mention catalogue (see action='commands', kind='skill').${suggestions.length ? ` Similar: ${suggestions.join(", ")}` : ""}`
      )
    }
  }

  async function forkSession(sessionID: string, before?: string | null): Promise<any> {
    const r = await fetchJson(`/api/session/${encodeURIComponent(sessionID)}/fork`, {
      method: "POST",
      body: { before: before ?? null }
    })
    return r?.data ?? r
  }

  async function exportSession(sessionID: string): Promise<{ info: any; messages: any[] }> {
    const r = await fetchJson(`/api/experimental/session/${encodeURIComponent(sessionID)}/export`)
    const data = r?.data ?? r
    return { info: data?.info ?? null, messages: Array.isArray(data?.messages) ? data.messages : [] }
  }

  async function listForms(sessionID: string): Promise<any[]> {
    const r = await fetchJson(`/api/session/${encodeURIComponent(sessionID)}/form${locationQuery()}`)
    return Array.isArray(r?.data) ? r.data : []
  }

  async function getForm(sessionID: string, formID: string): Promise<any | null> {
    try {
      const r = await fetchJson(`/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`)
      const data = r?.data ?? r
      if (data && typeof data === "object" && data.id) return data
      return null
    } catch {
      return null
    }
  }

  async function replyForm(sessionID: string, formID: string, answer: Record<string, unknown>): Promise<any> {
    const r = await fetchJson(
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply${locationQuery()}`,
      { method: "POST", body: { answer } }
    )
    return r?.data ?? r
  }

  return {
    listModels,
    listModes,
    listCommands,
    suggestNames,
    resolveModelRef,
    validateMode,
    findCommandOrSkill,
    validateSkills,
    invalidate,
    forkSession,
    exportSession,
    listForms,
    replyForm,
    fetchJson
  }
}

export type Catalogue = ReturnType<typeof createCatalogue>
