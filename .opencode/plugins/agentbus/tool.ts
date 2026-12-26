import * as fs from "node:fs/promises"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import type { Catalogue, ModelSlim } from "./catalog.ts"
import {
  findAgentKey,
  readHeadAgents,
  resolveSession,
  updateHeadAgents,
  updateIndex
} from "./store.ts"
import type { ActiveTaskInfo, AgentRegistryEntry } from "./types.ts"

export interface SubAgentCreateOpts {
  role?: string
  workingDirectory?: string
  writeScope?: string[]
  cfg?: AgentConfigInput
}

export interface AgentConfigInput {
  modelID?: string
  providerID?: string
  modelRef?: string
  effort?: string
  mode?: string
}

export interface ToolDeps {
  ctx: any
  rootDir: string
  catalogue: Catalogue
  initSubAgentSession: (
    headSessionID: string,
    agentId: string,
    opts?: SubAgentCreateOpts
  ) => Promise<AgentRegistryEntry>
  getOrCreateAgentSession: (headSessionID: string, agentId: string) => Promise<AgentRegistryEntry>
  activeTasks: Map<string, ActiveTaskInfo>
  setAgentStatus: (agentId: string, info: any, headSessionID?: string) => Promise<void>
  handleSubAgentFinished: (sid: string, info: ActiveTaskInfo) => Promise<void>
}

export interface AppliedConfig {
  model: { providerID: string; id: string; variant?: string }
  mode: string
  resolvedModel: ModelSlim
}

/**
 * Validate-first then apply a model/provider/effort/mode change to a session.
 * Unspecified fields keep the session's current values. Throws (with
 * suggestions) on any validation or API failure — callers must not persist
 * state or send prompts when this throws.
 */
export async function applyAgentConfig(
  ctx: any,
  catalogue: Catalogue,
  sessionID: string,
  cfg: AgentConfigInput
): Promise<AppliedConfig> {
  const sess = await ctx.session.get({ sessionID })
  const curModel = sess?.model || {}
  const curMode: string | undefined = sess?.agent || undefined
  const currentRef = curModel.providerID || curModel.id
    ? { providerID: curModel.providerID, id: curModel.id || curModel.modelID, variant: curModel.variant }
    : undefined

  const resolved = await catalogue.resolveModelRef(cfg, currentRef)
  let mode = curMode || ""
  if (cfg.mode) {
    const modeEntry = await catalogue.validateMode(cfg.mode)
    mode = modeEntry.id
  }

  if (cfg.mode && mode !== curMode) {
    await ctx.session.switchAgent({ sessionID, agent: mode })
  }
  const differs =
    resolved.providerID !== curModel.providerID ||
    resolved.id !== (curModel.id || curModel.modelID) ||
    (resolved.variant || undefined) !== (curModel.variant || undefined)
  if (differs) {
    await ctx.session.switchModel({
      sessionID,
      model: {
        providerID: resolved.providerID,
        id: resolved.id,
        ...(resolved.variant ? { variant: resolved.variant } : {})
      }
    })
  }
  return {
    model: {
      providerID: resolved.providerID,
      id: resolved.id,
      ...(resolved.variant ? { variant: resolved.variant } : {})
    },
    mode,
    resolvedModel: resolved.model
  }
}

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".toml", ".xml", ".csv", ".ts", ".tsx",
  ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".hpp",
  ".cc", ".cs", ".php", ".sh", ".bash", ".zsh", ".sql", ".html", ".css", ".scss", ".log", ".ini",
  ".cfg", ".conf", ".graphql", ".proto"
])
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

/**
 * Resolve MAIN-supplied file paths to file:// attachments, validating all of
 * them up front (exists, is a file, ≤20 MB, media capability for binaries).
 * Throws one combined error listing every offender — callers must not
 * dispatch anything when this throws.
 */
async function buildFileAttachments(
  rootDir: string,
  filePaths: string[],
  model?: ModelSlim | null
): Promise<{ uri: string; name: string }[]> {
  const problems: string[] = []
  const attachments: { uri: string; name: string }[] = []
  const caps = model?.input || []
  const mediaCapable = caps.length === 0 || caps.some(c => ["image", "pdf", "file", "audio", "video"].includes(c))
  for (const p of filePaths) {
    const abs = path.resolve(rootDir, p)
    let stat: any = null
    try {
      stat = await fs.stat(abs)
    } catch {}
    if (!stat) {
      problems.push(`${p} (not found at ${abs})`)
      continue
    }
    if (!stat.isFile()) {
      problems.push(`${p} (not a file)`)
      continue
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      problems.push(`${p} (${(stat.size / 1024 / 1024).toFixed(1)} MB exceeds the 20 MB attachment limit)`)
      continue
    }
    const ext = path.extname(abs).toLowerCase()
    if (!TEXT_EXTENSIONS.has(ext) && !mediaCapable) {
      problems.push(
        `${p} (binary attachment, but model '${model?.providerID}/${model?.id}' input capabilities [${caps.join(", ")}] cannot consume it)`
      )
      continue
    }
    attachments.push({ uri: pathToFileURL(abs).href, name: path.basename(abs) })
  }
  if (problems.length) {
    throw new Error(`Invalid attachment(s):\n${problems.map(x => `- ${x}`).join("\n")}`)
  }
  return attachments
}

function cfgFromInput(input: any): AgentConfigInput {
  return {
    modelID: input?.modelID,
    providerID: input?.providerID,
    modelRef: input?.modelRef,
    effort: input?.effort,
    mode: input?.mode
  }
}

function hasCfg(cfg: AgentConfigInput): boolean {
  return Boolean(cfg.modelID || cfg.providerID || cfg.modelRef || cfg.effort || cfg.mode)
}

function snapshotFromApplied(applied: AppliedConfig): Partial<AgentRegistryEntry> {
  return {
    providerID: applied.model.providerID,
    modelID: applied.model.id,
    ...(applied.model.variant ? { variant: applied.model.variant } : {}),
    ...(applied.mode ? { agentMode: applied.mode } : {})
  }
}

export async function registerAgentbusTool(deps: ToolDeps): Promise<void> {
  const {
    ctx,
    rootDir,
    catalogue,
    initSubAgentSession,
    getOrCreateAgentSession,
    activeTasks,
    setAgentStatus,
    handleSubAgentFinished
  } = deps

  if (!ctx.tool?.transform) return

  await ctx.tool.transform((editor: any) => {
    editor.add({
      name: "agentbus",
      description:
        "Manage and communicate with persistent sub-agents (send, btw, create, rename, delete, interrupt, list, configure, models, modes, commands, command, fork, export, compact, answer).",
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["send", "btw", "create", "rename", "delete", "interrupt", "list", "configure", "models", "modes", "commands", "command", "fork", "export", "compact", "answer"],
            description: "The action to perform."
          },
          agent: {
            type: "string",
            description: "Sub-agent identifier (e.g., 'frontend', 'backend', 'tester', 'dbmaster', or custom name)."
          },
          task: {
            type: "string",
            description: "Short task identifier / title (required for action='send')."
          },
          message: {
            type: "string",
            description: "Detailed instructions or file path to task file (required for action='send')."
          },
          question: {
            type: "string",
            description: "Ephemeral question to ask the sub-agent (required for action='btw')."
          },
          role: {
            type: "string",
            description: "Role description when creating a new custom sub-agent (action='create')."
          },
          workingDirectory: {
            type: "string",
            description: "Working directory relative to workspace root (action='create' or optional override)."
          },
          writeScope: {
            type: "array",
            items: { type: "string" },
            description: "Glob patterns defining allowed write paths (action='create')."
          },
          newName: {
            type: "string",
            description: "New identifier name (required for action='rename')."
          },
          taskFilePath: {
            type: "string",
            description: "Optional file path to mirror the task brief on disk (e.g. 'backend/AGENT/TASK.md')"
          },
          modelID: {
            type: "string",
            description: "Model id for create/send/configure, e.g. 'meta/muse-ember-1.1'. Pair with providerID or use modelRef."
          },
          providerID: {
            type: "string",
            description: "Provider id for create/send/configure, e.g. 'kilo', 'opencode', 'openrouter'. See action='models'."
          },
          modelRef: {
            type: "string",
            description: "Convenience '<providerID>/<modelID>' for create/send/configure, e.g. 'kilo/meta/muse-ember-1.1'."
          },
          effort: {
            type: "string",
            description: "Effort level (model variant) for create/send/configure, e.g. 'low', 'medium', 'high', 'max'. Must be one of the model's variants (see action='models')."
          },
          mode: {
            type: "string",
            description: "Agent mode for create/send/configure: 'plan', 'build', 'general', 'explore', ... See action='modes'."
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: "File paths (absolute or workspace-relative, ≤20 MB each) attached to the sub-agent's prompt (action='send' or 'command'). Binary files allowed if the model supports media input."
          },
          skills: {
            type: "array",
            items: { type: "string" },
            description: "@-skill ids attached to the sub-agent's prompt (action='send' or 'command'). See action='commands' with kind='skill'."
          },
          name: {
            type: "string",
            description: "Command or skill name for action='command' (leading '/' optional), e.g. 'evolve', 'eval'."
          },
          text: {
            type: "string",
            description: "Arguments/topic text for action='command'."
          },
          query: {
            type: "string",
            description: "Fuzzy search query for actions 'models', 'modes', 'commands'."
          },
          providerFilter: {
            type: "string",
            description: "Provider filter for action='models' (same as providerID)."
          },
          kind: {
            type: "string",
            enum: ["all", "command", "skill"],
            description: "Catalogue filter for action='commands': slash commands only, skills only, or all."
          },
          limit: {
            type: "integer",
            description: "Page size for actions 'models', 'modes', 'commands' (default 20, max 100)."
          },
          offset: {
            type: "integer",
            description: "Page offset for actions 'models', 'modes', 'commands' (next batch)."
          },
          refresh: {
            type: "boolean",
            description: "Bypass the 60s catalogue cache for actions 'models', 'modes', 'commands'."
          },
          outputPath: {
            type: "string",
            description: "Optional export destination for action='export' (default: AGENTS/EXPORTS/<agent>.json in workspace root)."
          },
          before: {
            type: "string",
            description: "Optional message id boundary for action='fork' (fork before this message)."
          },
          answers: {
            type: "object",
            description: "Field-key → value answers for action='answer' (reply to a sub-agent's pending question/form). E.g. {\"choice\": \"option-a\"}.",
            additionalProperties: true
          },
          formID: {
            type: "string",
            description: "Optional specific form id for action='answer' (default: the sub-agent's latest pending form)."
          }
        },
        required: ["action"],
        additionalProperties: false
      },
      execute: async (input: any, context: any) => {
        const sessionID = context?.sessionID
        const resolved = sessionID ? await resolveSession(sessionID) : undefined
        if (!resolved || resolved.kind !== "main") {
          return {
            content:
              "Error: Permission denied. This session is not registered in index.json and cannot run 'agentbus'. Run /agentbus-init first."
          }
        }

        const headSessionID = resolved.headId
        const { action, agent, task, message, question, role, workingDirectory, writeScope, newName, taskFilePath } =
          input
        const cfg = cfgFromInput(input)
        const pageQuery = {
          query: input.query,
          providerID: input.providerID || input.providerFilter,
          limit: typeof input.limit === "number" ? input.limit : undefined,
          offset: typeof input.offset === "number" ? input.offset : undefined,
          refresh: input.refresh === true
        }

        if (action === "list") {
          const agents = await readHeadAgents(headSessionID)
          const entries = Object.values(agents)
          const liveDirs = new Map<string, string>()
          const liveConfig = new Map<string, { modelID?: string; providerID?: string; variant?: string; agentMode?: string }>()
          await Promise.all(
            entries.map(async e => {
              try {
                const sess = await ctx.session.get({ sessionID: e.sessionID })
                const live = sess?.directory || sess?.location?.directory
                if (typeof live === "string" && live) {
                  liveDirs.set(e.sessionID, path.resolve(live))
                }
                const m = sess?.model
                if (m?.providerID || m?.id || m?.modelID) {
                  liveConfig.set(e.sessionID, {
                    providerID: m.providerID,
                    modelID: m.id || m.modelID,
                    variant: m.variant || undefined,
                    agentMode: sess?.agent || undefined
                  })
                } else if (sess?.agent) {
                  liveConfig.set(e.sessionID, { agentMode: sess.agent })
                }
              } catch {}
            })
          )

          let dirty = false
          await updateHeadAgents(headSessionID, current => {
            for (const key of Object.keys(current)) {
              const entry = current[key]
              const live = liveConfig.get(entry.sessionID)
              const next: AgentRegistryEntry = { ...entry }
              const normalized = liveDirs.get(entry.sessionID) || path.resolve(rootDir, entry.workingDirectory || ".")
              if (entry.workingDirectory !== normalized) {
                next.workingDirectory = normalized
                dirty = true
              }
              if (live) {
                if (live.providerID && entry.providerID !== live.providerID) { next.providerID = live.providerID; dirty = true }
                if (live.modelID && entry.modelID !== live.modelID) { next.modelID = live.modelID; dirty = true }
                if ((live.variant || undefined) !== (entry.variant || undefined)) { next.variant = live.variant; dirty = true }
                if (live.agentMode && entry.agentMode !== live.agentMode) { next.agentMode = live.agentMode; dirty = true }
              }
              if (next !== entry) current[key] = next
            }
            return dirty ? current : null
          })

          const updated = dirty ? await readHeadAgents(headSessionID) : agents
          const enriched = Object.values(updated).map(entry => {
            const live = liveConfig.get(entry.sessionID)
            return {
              ...entry,
              model: live?.providerID || live?.modelID
                ? { providerID: live.providerID, id: live.modelID, variant: live.variant }
                : undefined,
              agentMode: live?.agentMode || entry.agentMode
            }
          })
          return { content: JSON.stringify(enriched, null, 2) }
        }

        if (action === "create") {
          if (!agent) return { content: "Error: 'agent' identifier is required to create an agent." }
          const agents = await readHeadAgents(headSessionID)
          const existingKey = findAgentKey(agents, agent)
          if (existingKey) {
            return {
              content: `Error: Sub-agent '${agents[existingKey].id}' already exists with session '${agents[existingKey].sessionID}' (agent IDs are case-insensitive).`
            }
          }

          let created: AgentRegistryEntry
          try {
            created = await initSubAgentSession(headSessionID, agent, {
              role,
              workingDirectory,
              writeScope,
              cfg: hasCfg(cfg) ? cfg : undefined
            })
          } catch (e: any) {
            return { content: `Error: Failed to create sub-agent '${agent}': ${e?.message || e}` }
          }
          return {
            content: `Successfully created persistent sub-agent [${created.id}] (Session: ${created.sessionID}, WorkingDir: ${created.workingDirectory}${created.providerID ? `, Model: ${created.providerID}/${created.modelID || ""}${created.variant ? ` (effort: ${created.variant})` : ""}` : ""}${created.agentMode ? `, Mode: ${created.agentMode}` : ""}).`
          }
        }

        if (action === "rename") {
          if (!agent || !newName) {
            return { content: "Error: Both 'agent' and 'newName' are required for action='rename'." }
          }
          const agents = await readHeadAgents(headSessionID)
          const oldKey = findAgentKey(agents, agent)
          if (!oldKey || !agents[oldKey]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const newKey = newName.toLowerCase()
          const conflictKey = findAgentKey(agents, newName)
          if (conflictKey && conflictKey !== oldKey) {
            return {
              content: `Error: Cannot rename '${agents[oldKey].id}' to '${newName}' because sub-agent '${agents[conflictKey].id}' already exists (agent IDs are case-insensitive).`
            }
          }

          const targetEntry = agents[oldKey]
          await updateHeadAgents(headSessionID, current => {
            const entry = current[oldKey]
            if (!entry) return null
            delete current[oldKey]
            current[newKey] = { ...entry, id: newName }
            return current
          })

          if (newKey !== oldKey) {
            await updateIndex(idx => {
              if (idx.bySession[targetEntry.sessionID]?.kind === "sub") {
                idx.bySession[targetEntry.sessionID] = {
                  kind: "sub",
                  headId: headSessionID,
                  key: newKey
                }
              }
              return idx
            })
          }

          try {
            const dirName = path.basename(rootDir) || rootDir
            await ctx.session.update({
              sessionID: targetEntry.sessionID,
              title: `${newName} | ${dirName}`
            })
          } catch {}

          return { content: `Successfully renamed sub-agent [${targetEntry.id}] to [${newName}].` }
        }

        if (action === "delete") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='delete'." }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const sid = agents[key].sessionID
          const displayId = agents[key].id

          await updateHeadAgents(headSessionID, current => {
            delete current[key]
            return current
          })

          await updateIndex(idx => {
            delete idx.bySession[sid]
            return idx
          })

          try {
            await ctx.session.remove({ sessionID: sid })
          } catch {}

          return { content: `Successfully deleted sub-agent [${displayId}] and removed session [${sid}].` }
        }

        if (action === "send") {
          if (!agent || !task || !message) {
            return { content: "Error: 'agent', 'task', and 'message' are all required for action='send'." }
          }

          const target = await getOrCreateAgentSession(headSessionID, agent)
          const agentKey = target.id.toLowerCase()
          let cwd = path.resolve(rootDir, target.workingDirectory || ".")

          if (workingDirectory) {
            const abs = path.resolve(rootDir, workingDirectory)
            cwd = abs
            try {
              await fs.mkdir(abs, { recursive: true })
              await ctx.session.move({ sessionID: target.sessionID, directory: abs })
            } catch {}
          } else {
            try {
              const sess = await ctx.session.get({ sessionID: target.sessionID })
              const live = sess?.directory || sess?.location?.directory
              if (typeof live === "string" && live) {
                cwd = path.resolve(live)
              }
            } catch {}
          }

          let applied: AppliedConfig | null = null
          if (hasCfg(cfg)) {
            try {
              applied = await applyAgentConfig(ctx, catalogue, target.sessionID, cfg)
            } catch (e: any) {
              return { content: `Error: Failed to apply model/mode configuration to sub-agent [${target.id}] before send: ${e?.message || e}` }
            }
          }

          let attachments: { uri: string; name: string }[] = []
          const skillIds: string[] = Array.isArray(input.skills) ? input.skills : []
          if (Array.isArray(input.files) && input.files.length) {
            try {
              let modelSlim: ModelSlim | null = applied?.resolvedModel || null
              if (!modelSlim) {
                try {
                  const sessNow = await ctx.session.get({ sessionID: target.sessionID })
                  const m = sessNow?.model
                  if (m?.providerID && (m?.id || m?.modelID)) {
                    modelSlim = (await catalogue.resolveModelRef({}, { providerID: m.providerID, id: m.id || m.modelID, variant: m.variant })).model
                  }
                } catch {}
              }
              attachments = await buildFileAttachments(rootDir, input.files, modelSlim)
            } catch (e: any) {
              return { content: `Error: ${e?.message || e}` }
            }
          }
          if (skillIds.length) {
            try {
              await catalogue.validateSkills(skillIds)
            } catch (e: any) {
              return { content: `Error: ${e?.message || e}` }
            }
          }

          await updateHeadAgents(headSessionID, current => {
            const k = findAgentKey(current, target.id) || agentKey
            if (!current[k]) return null
            current[k] = {
              ...current[k],
              workingDirectory: cwd,
              status: "running",
              task,
              ...(applied ? snapshotFromApplied(applied) : {})
            }
            return current
          })

          if (taskFilePath) {
            const absTaskPath = path.resolve(rootDir, taskFilePath)
            await fs.mkdir(path.dirname(absTaskPath), { recursive: true })
            await fs.writeFile(absTaskPath, message, "utf-8")
          }

          const promptPayload = `<agent id="main" task="${task}">\n${message}\n</agent>`
          let attachmentNote = ""
          try {
            await ctx.session.prompt({
              sessionID: target.sessionID,
              text: promptPayload,
              ...(attachments.length ? { files: attachments } : {}),
              ...(skillIds.length ? { skills: skillIds.map(id => ({ id })) } : {})
            })
          } catch (primaryErr) {
            try {
              await ctx.session.prompt({
                sessionID: target.sessionID,
                text: promptPayload,
                delivery: "queue"
              })
              if (attachments.length || skillIds.length) {
                attachmentNote = ` Warning: attachments could not be delivered (${(primaryErr as any)?.message || primaryErr}); the task was sent as text only.`
              }
            } catch (e: any) {
              return { content: `Error: Failed to dispatch task to sub-agent [${target.id}]: ${e?.message || e}` }
            }
          }

          const taskInfo: ActiveTaskInfo = { mainSessionID: headSessionID, agentId: target.id, task }
          activeTasks.set(target.sessionID, taskInfo)

          const monitorTask = async () => {
            try {
              await ctx.session.wait({ sessionID: target.sessionID })
              await handleSubAgentFinished(target.sessionID, taskInfo)
            } catch {
              await handleSubAgentFinished(target.sessionID, taskInfo)
            }
          }
          void monitorTask()

          return {
            content: `[status: running] Task "${task}" dispatched to sub-agent [${target.id}].${attachmentNote} When the sub-agent finishes, you will be automatically triggered with its completion block.`
          }
        }

        if (action === "btw") {
          if (!agent || !question) {
            return { content: "Error: 'agent' and 'question' are required for action='btw'." }
          }

          const target = await getOrCreateAgentSession(headSessionID, agent)
          let answer = ""
          try {
            const gen = await ctx.session.generate({
              sessionID: target.sessionID,
              prompt: `[Ephemeral Side-Question /btw]: ${question}`
            })
            answer = gen?.text || "No response received."
          } catch {
            try {
              const gen = await ctx.experimental?.generate?.text?.({
                prompt: `You are sub-agent [${target.id.toUpperCase()}]. Context: ${target.role}. Question: ${question}`
              })
              answer = gen?.text || "No response received."
            } catch (e: any) {
              answer = `Failed to generate ephemeral response: ${e.message}`
            }
          }

          return { content: `[/btw answer from ${target.id}]:\n${answer}` }
        }

        if (action === "interrupt") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='interrupt'." }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }

          const sid = agents[key].sessionID
          const displayId = agents[key].id
          const activeInfo = activeTasks.get(sid)
          activeTasks.delete(sid)

          try {
            await ctx.session.interrupt({ sessionID: sid, resume: false })
          } catch {}

          await setAgentStatus(
            displayId,
            { sessionID: sid, task: activeInfo?.task, status: "interrupted", finishedAt: Date.now() },
            headSessionID
          )

          let lastTool = ""
          let lastThinking = ""
          let lastText = ""

          try {
            const msgs = await ctx.session.context({ sessionID: sid })
            if (Array.isArray(msgs)) {
              for (let i = msgs.length - 1; i >= 0; i--) {
                const m = msgs[i]
                const isAssistant =
                  m?.role === "assistant" ||
                  m?.author === "assistant" ||
                  m?.agent === displayId ||
                  m?.type === "assistant"
                if (!isAssistant) continue

                const parts = Array.isArray(m.content) ? m.content : Array.isArray(m.parts) ? m.parts : []
                for (let j = parts.length - 1; j >= 0; j--) {
                  const p = parts[j]
                  if (!lastTool && (p?.type === "tool" || p?.type === "tool_use" || p?.tool)) {
                    const toolName = p.tool || p.name || "unknown"
                    const inputVal = p.state?.input ?? p.input ?? p.args
                    const statusVal = p.state?.status ? ` [${p.state.status}]` : ""
                    const inputStr = inputVal !== undefined ? `\nInput: ${JSON.stringify(inputVal)}` : ""
                    lastTool = `${toolName}${statusVal}${inputStr}`
                  }
                  if (!lastThinking && (p?.type === "thinking" || p?.type === "reasoning")) {
                    const thinkVal = p.thinking || p.text || p.content || ""
                    if (thinkVal) lastThinking = String(thinkVal)
                  }
                  if (!lastText && p?.type === "text" && p.text) {
                    lastText = String(p.text)
                  }
                  if (lastTool && lastThinking) break
                }

                if (!lastText && typeof m.text === "string" && m.text) lastText = m.text
                if (!lastText && typeof m.content === "string" && m.content) lastText = m.content
                if (lastTool || lastThinking || lastText) break
              }
            }
          } catch {}

          const sections: string[] = [`Interrupted sub-agent [${displayId}] (Session: ${sid}).`]
          if (lastThinking) sections.push(`Last Thinking:\n${lastThinking}`)
          if (lastTool) sections.push(`Last Tool Call:\n${lastTool}`)
          if (!lastThinking && !lastTool && lastText) sections.push(`Last Output:\n${lastText}`)
          if (!lastThinking && !lastTool && !lastText) {
            sections.push("No tool call or thinking was recorded before interruption.")
          }

          return { content: sections.join("\n\n") }
        }

        if (action === "models" || action === "modes" || action === "commands") {
          try {
            const page =
              action === "models"
                ? await catalogue.listModels(pageQuery)
                : action === "modes"
                  ? await catalogue.listModes(pageQuery)
                  : await catalogue.listCommands({ ...pageQuery, kind: input.kind || "all" })
            return { content: JSON.stringify(page, null, 2) }
          } catch (e: any) {
            return { content: `Error: Failed to list ${action}: ${e?.message || e}` }
          }
        }

        if (action === "configure") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='configure'." }
          if (!hasCfg(cfg)) {
            return { content: "Error: action='configure' requires at least one of: modelID, providerID, modelRef, effort, mode." }
          }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }
          const entry = agents[key]
          let before: any = { providerID: entry.providerID, modelID: entry.modelID, variant: entry.variant, mode: entry.agentMode }
          try {
            const sess = await ctx.session.get({ sessionID: entry.sessionID })
            if (sess?.model || sess?.agent) {
              before = {
                providerID: sess.model?.providerID,
                modelID: sess.model?.id || sess.model?.modelID,
                variant: sess.model?.variant,
                mode: sess.agent
              }
            }
          } catch {}
          let applied: AppliedConfig
          try {
            applied = await applyAgentConfig(ctx, catalogue, entry.sessionID, cfg)
          } catch (e: any) {
            return { content: `Error: ${e?.message || e}` }
          }
          const snapshot = snapshotFromApplied(applied)
          await updateHeadAgents(headSessionID, current => {
            const k = findAgentKey(current, entry.id)
            if (!k || !current[k]) return null
            current[k] = { ...current[k], ...snapshot }
            return current
          })
          return {
            content: JSON.stringify(
              {
                agent: entry.id,
                before,
                after: {
                  providerID: applied.model.providerID,
                  modelID: applied.model.id,
                  variant: applied.model.variant,
                  mode: applied.mode
                }
              },
              null,
              2
            )
          }
        }

        if (action === "command") {
          if (!agent || !input.name) {
            return { content: "Error: 'agent' and 'name' are required for action='command'." }
          }
          const cleanName = String(input.name).trim().replace(/^\//, "")
          const target = await getOrCreateAgentSession(headSessionID, agent)
          let found: Awaited<ReturnType<typeof catalogue.findCommandOrSkill>>
          try {
            found = await catalogue.findCommandOrSkill(cleanName)
          } catch (e: any) {
            return { content: `Error: ${e?.message || e}` }
          }
          if (!found) {
            const suggestions = await catalogue.suggestNames("commands", cleanName)
            return {
              content: `Error: Unknown command or skill '${cleanName}'.${suggestions.length ? ` Similar: ${suggestions.join(", ")}` : ""} Use action='commands' to browse the full catalogue.`
            }
          }
          const skillIds: string[] = Array.isArray(input.skills) ? input.skills : []
          let attachments: { uri: string; name: string }[] = []
          try {
            if (skillIds.length) await catalogue.validateSkills(skillIds)
            if (Array.isArray(input.files) && input.files.length) {
              let modelSlim: ModelSlim | null = null
              try {
                const sessNow = await ctx.session.get({ sessionID: target.sessionID })
                const m = sessNow?.model
                if (m?.providerID && (m?.id || m?.modelID)) {
                  modelSlim = (await catalogue.resolveModelRef({}, { providerID: m.providerID, id: m.id || m.modelID, variant: m.variant })).model
                }
              } catch {}
              attachments = await buildFileAttachments(rootDir, input.files, modelSlim)
            }
          } catch (e: any) {
            return { content: `Error: ${e?.message || e}` }
          }

          const taskLabel = `/${cleanName}`
          const taskInfo: ActiveTaskInfo = { mainSessionID: headSessionID, agentId: target.id, task: taskLabel }
          await updateHeadAgents(headSessionID, current => {
            const k = findAgentKey(current, target.id)
            if (!k || !current[k]) return null
            current[k] = { ...current[k], status: "running", task: taskLabel }
            return current
          })
          activeTasks.set(target.sessionID, taskInfo)
          try {
            if (found.kind === "command") {
              await ctx.session.command({
                sessionID: target.sessionID,
                name: found.name,
                text: input.text || "",
                ...(attachments.length ? { files: attachments } : {}),
                ...(skillIds.length ? { skills: skillIds.map(id => ({ id })) } : {})
              })
            } else {
              const skillId = found.id || found.name
              await ctx.session.prompt({
                sessionID: target.sessionID,
                text: input.text ? String(input.text) : `Run the skill '${skillId}' (invoked by MAIN via agentbus command).`,
                ...(attachments.length ? { files: attachments } : {}),
                skills: [{ id: skillId }, ...skillIds.filter(s => s !== skillId).map(id => ({ id }))]
              })
            }
          } catch (e: any) {
            activeTasks.delete(target.sessionID)
            await setAgentStatus(target.id, { sessionID: target.sessionID, status: "interrupted", finishedAt: Date.now() }, headSessionID)
            return { content: `Error: Failed to send command '/${cleanName}' to sub-agent [${target.id}]: ${e?.message || e}` }
          }
          const monitorTask = async () => {
            try {
              await ctx.session.wait({ sessionID: target.sessionID })
            } catch {}
            await handleSubAgentFinished(target.sessionID, taskInfo)
          }
          void monitorTask()
          return {
            content: `[status: running] Command "/${cleanName}" (${found.kind}: ${found.name}) dispatched to sub-agent [${target.id}]${skillIds.length ? ` with @skills: ${skillIds.join(", ")}` : ""}. You will be auto-notified on completion.`
          }
        }

        if (action === "fork") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='fork'." }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }
          const source = agents[key]
          const displayName = newName || `${source.id}-fork`
          if (findAgentKey(agents, displayName)) {
            return { content: `Error: Cannot fork '${source.id}' to '${displayName}' because that sub-agent already exists (agent IDs are case-insensitive). Pass a different newName.` }
          }
          let forked: any
          try {
            forked = await catalogue.forkSession(source.sessionID, input.before || null)
          } catch (e: any) {
            return { content: `Error: Failed to fork sub-agent [${source.id}]: ${e?.message || e}` }
          }
          const newSessionID = forked?.id || forked?.data?.id
          if (!newSessionID) return { content: `Error: Fork of sub-agent [${source.id}] did not return a new session id.` }
          const newKey = displayName.toLowerCase()
          let liveModel: any = null
          let liveAgent: string | undefined
          try {
            const srcSess = await ctx.session.get({ sessionID: source.sessionID })
            liveModel = srcSess?.model || null
            liveAgent = srcSess?.agent
          } catch {}
          try {
            await ctx.session.move({ sessionID: newSessionID, directory: path.resolve(rootDir, source.workingDirectory || ".") })
          } catch {}
          try {
            if (liveAgent) await ctx.session.switchAgent({ sessionID: newSessionID, agent: liveAgent })
          } catch {}
          try {
            if (liveModel?.providerID && (liveModel?.id || liveModel?.modelID)) {
              await ctx.session.switchModel({
                sessionID: newSessionID,
                model: { providerID: liveModel.providerID, id: liveModel.id || liveModel.modelID, ...(liveModel.variant ? { variant: liveModel.variant } : {}) }
              })
            }
          } catch {}
          const entry: AgentRegistryEntry = {
            ...source,
            id: displayName,
            sessionID: newSessionID,
            status: "idle",
            task: undefined,
            ...(liveModel?.providerID ? { providerID: liveModel.providerID } : {}),
            ...(liveModel?.id || liveModel?.modelID ? { modelID: liveModel.id || liveModel.modelID } : {}),
            ...(liveModel?.variant ? { variant: liveModel.variant } : {}),
            ...(liveAgent ? { agentMode: liveAgent } : {})
          }
          await updateHeadAgents(headSessionID, current => {
            current[newKey] = entry
            return current
          })
          await updateIndex(idx => {
            idx.bySession[newSessionID] = { kind: "sub", headId: headSessionID, key: newKey }
            return idx
          })
          try {
            const dirName = path.basename(rootDir) || rootDir
            await ctx.session.update({ sessionID: newSessionID, title: `${displayName} | ${dirName}` })
          } catch {}
          return { content: JSON.stringify({ forkedFrom: source.id, entry }, null, 2) }
        }

        if (action === "export") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='export'." }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }
          const entry = agents[key]
          let data: { info: any; messages: any[] }
          try {
            data = await catalogue.exportSession(entry.sessionID)
          } catch (e: any) {
            return { content: `Error: Failed to export sub-agent [${entry.id}]: ${e?.message || e}` }
          }
          const outPath = input.outputPath
            ? path.resolve(rootDir, String(input.outputPath))
            : path.join(rootDir, "AGENTS", "EXPORTS", `${entry.id.toLowerCase()}.json`)
          try {
            await fs.mkdir(path.dirname(outPath), { recursive: true })
            const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}`
            const payload = JSON.stringify({ info: data.info, messages: data.messages }, null, 2)
            await fs.writeFile(tmpPath, payload, "utf-8")
            await fs.rename(tmpPath, outPath)
            return {
              content: JSON.stringify(
                { agent: entry.id, sessionID: entry.sessionID, path: outPath, messageCount: data.messages.length, bytes: Buffer.byteLength(payload) },
                null,
                2
              )
            }
          } catch (e: any) {
            return { content: `Error: Failed to write export for sub-agent [${entry.id}]: ${e?.message || e}` }
          }
        }

        if (action === "answer") {
          if (!agent || !input.answers || typeof input.answers !== "object" || Object.keys(input.answers).length === 0) {
            return {
              content:
                "Error: action='answer' requires 'agent' and a non-empty 'answers' object mapping form field keys to values (see the status=\"question\" notification from the sub-agent for field names/options)."
            }
          }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }
          const entry = agents[key]
          let target: any = null
          if (input.formID) {
            // The notification carries the form id; question-tool forms are excluded
            // from the list endpoint, so reply directly instead of filtering pending.
            target = { id: String(input.formID) }
          } else {
            let forms: any[] = []
            try {
              forms = await catalogue.listForms(entry.sessionID)
            } catch (e: any) {
              return { content: `Error: Failed to list pending questions for sub-agent [${entry.id}]: ${e?.message || e}` }
            }
            const pending = forms.filter((f: any) => f?.state?.status === "pending" || !f?.state)
            target = pending[pending.length - 1] || null
            if (!target) {
              return {
                content: `Error: Sub-agent [${entry.id}] has no pending question right now. Pass formID from its status="question" notification (question-tool forms are not listed by the forms endpoint), or use btw/send to communicate normally.`
              }
            }
          }
          try {
            await catalogue.replyForm(entry.sessionID, target.id, input.answers)
          } catch (e: any) {
            return { content: `Error: Failed to answer sub-agent [${entry.id}]'s question (form ${target.id}): ${e?.message || e}` }
          }
          return {
            content: `Answered sub-agent [${entry.id}]'s pending question (form ${target.id}) with ${JSON.stringify(input.answers)}. The sub-agent will continue its task; you will be auto-notified when it finishes.`
          }
        }

        if (action === "compact") {
          if (!agent) return { content: "Error: 'agent' identifier is required for action='compact'." }
          const agents = await readHeadAgents(headSessionID)
          const key = findAgentKey(agents, agent)
          if (!key || !agents[key]) return { content: `Error: Sub-agent '${agent}' not found.` }
          const entry = agents[key]
          const taskInfo: ActiveTaskInfo = { mainSessionID: headSessionID, agentId: entry.id, task: "compact" }
          activeTasks.set(entry.sessionID, taskInfo)
          try {
            await ctx.session.compact({ sessionID: entry.sessionID })
          } catch (e: any) {
            activeTasks.delete(entry.sessionID)
            return { content: `Error: Failed to compact sub-agent [${entry.id}] (it may be busy — interrupt it first): ${e?.message || e}` }
          }
          await updateHeadAgents(headSessionID, current => {
            const k = findAgentKey(current, entry.id)
            if (!k || !current[k]) return null
            current[k] = { ...current[k], status: "running", task: "compact" }
            return current
          })
          const monitorTask = async () => {
            try {
              await ctx.session.wait({ sessionID: entry.sessionID })
            } catch {}
            await handleSubAgentFinished(entry.sessionID, taskInfo)
          }
          void monitorTask()
          return { content: `[status: running] Compaction queued for sub-agent [${entry.id}]. You will be auto-notified when it completes.` }
        }

        return {
          content: `Unknown action '${action}'. Supported: send, btw, create, rename, delete, interrupt, list, configure, models, modes, commands, command, fork, export, compact, answer.`
        }
      }
    })
  })
}
