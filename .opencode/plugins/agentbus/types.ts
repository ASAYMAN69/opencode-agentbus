export interface AgentRegistryEntry {
  id: string
  sessionID: string
  role: string
  workingDirectory: string
  writeScope: string[]
  skills: string[]
}

export interface FlareEntry {
  session: string  // sub-agent session ID
  name: string     // agent name (e.g., "frontend", "backend")
  cwd: string      // current working directory
  status: string   // e.g., "idle" | "running" | "completed" | "interrupted"
  task?: string    // current or last task description
}

export interface MapEntry {
  workingDirectory: string
  sessionId: string
}

export interface ActiveTaskInfo {
  mainSessionID: string
  agentId: string
  task: string
}

export interface InitActionPayload {
  action: "compact" | "new_remove" | "new_keep" | "sync_dir"
  prevSessionId?: string
  newSessionId?: string
  sessionID?: string
  directory?: string
  workingDirectory?: string
  userText?: string
  delivery?: string
}
