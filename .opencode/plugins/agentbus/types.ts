export interface AgentRegistryEntry {
  id: string
  sessionID: string
  role: string
  workingDirectory: string
  writeScope: string[]
  skills: string[]
  status?: string
  task?: string
  finishedAt?: number
  // Snapshot of the sub-agent's live OpenCode configuration (session is authoritative;
  // refreshed on list/configure/create/send). variant = effort level.
  modelID?: string
  providerID?: string
  variant?: string
  agentMode?: string
}

export type AgentbusIndexSession =
  | { kind: "main"; headId: string; cwd: string }
  | { kind: "sub"; headId: string; key: string }

export interface AgentbusIndex {
  byCwd: Record<string, string>
  bySession: Record<string, AgentbusIndexSession>
}

export interface FlareEntry {
  session: string
  name: string
  cwd: string
  status: string
  task?: string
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
  action: "compact" | "new_remove" | "new_keep" | "sync_dir" | "first_init"
  id?: string
  prevSessionId?: string
  newSessionId?: string
  sessionID?: string
  directory?: string
  workingDirectory?: string
  userText?: string
  delivery?: string
}
