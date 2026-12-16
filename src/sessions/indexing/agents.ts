/**
 * Agent + remote-agent metadata sidecars — extracted Wave 4 of the 11c split.
 *
 * Local agents: `<agentId>.meta.json` sibling to the agent's transcript JSONL.
 * Remote agents: `<sessionId>/remote-agents/remote-agent-<taskId>.meta.json`.
 *
 * Read/write helpers plus a directory scanner for restoring still-running CCR
 * sessions on resume. The only state is the queue of in-flight metadata writes.
 */

import { randomUUID } from 'crypto'
import type { Dirent } from 'fs'
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import {
  getOriginalCwd,
  getSessionId,
  getSessionProjectDir,
} from 'src/platform/bootstrap/state.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { EffortLevel } from 'src/providers/effort/effort.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isFsInaccessible } from 'src/shared/errors.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  getAgentTranscriptPath,
  getProjectDir,
} from 'src/sessions/pure/paths.js'

function getAgentMetadataPath(agentId: AgentId): string {
  return getAgentTranscriptPath(agentId).replace(/\.jsonl$/, '.meta.json')
}

export type AgentMetadata = {
  agentType: string
  /** Worktree path if the agent was spawned with isolation: "worktree" */
  worktreePath?: string
  /** Original task description from the AgentTool input. Persisted so a
   * resumed agent's notification can show the original description instead
   * of a placeholder. Optional — older metadata files lack this field. */
  description?: string
  /** The spawn passed `readOnly: true`. Resume re-applies it — the definition
   * is looked up again by agentType, which alone would hand a research agent
   * its write tools back. */
  readOnly?: boolean
  /** The spawn's `effort`. Resume re-applies it over the definition's. */
  effort?: EffortLevel
  /** The filter that picked the first run's tools. A resume always runs in the
   * background, and keeps this filter instead of the background allowlist.
   * Absent in metadata written before 2026-10-11, which resumes as before. */
  toolFilter?: 'sync' | 'async'
}

/**
 * Persist the agentType used to launch a subagent. Read by resume to
 * route correctly when subagent_type is omitted — without this, resuming
 * a fork silently degrades to code (4KB system prompt, no
 * inherited history). Sidecar file avoids JSONL schema changes.
 *
 * Also stores the worktreePath when the agent was spawned with worktree
 * isolation, enabling resume to restore the correct cwd.
 *
 * Writes for one agent run in call order, so the last call wins: runAgent
 * writes the worktree path without awaiting it, and the cleanup that removes
 * the worktree rewrites the file without the path. Unordered, a fast run let
 * the first write land last and keep the deleted path.
 */
export function writeAgentMetadata(
  agentId: AgentId,
  metadata: AgentMetadata,
): Promise<void> {
  const path = getAgentMetadataPath(agentId)
  const run = (): Promise<void> => writeMetadataFile(path, metadata)
  // Run after the previous write either way: its failure is its own caller's.
  const write = (pendingMetadataWrites.get(path) ?? Promise.resolve()).then(run, run)
  pendingMetadataWrites.set(path, write)
  const settle = (): void => {
    if (pendingMetadataWrites.get(path) === write) pendingMetadataWrites.delete(path)
  }
  write.then(settle, settle)
  return write
}

const pendingMetadataWrites = new Map<string, Promise<void>>()

async function writeMetadataFile(path: string, metadata: AgentMetadata): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  // Staged beside it and renamed into place: runAgent does not await this
  // write, and a reader landing between writeFile's truncate and its write
  // would parse an empty file.
  const staging = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(staging, JSON.stringify(metadata))
    await rename(staging, path)
  } catch (e) {
    await rm(staging, { force: true })
    throw e
  }
}

export async function readAgentMetadata(
  agentId: AgentId,
): Promise<AgentMetadata | null> {
  const path = getAgentMetadataPath(agentId)
  try {
    const raw = await readFile(path, 'utf-8')
    return JSON.parse(raw) as AgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export type RemoteAgentMetadata = {
  taskId: string
  remoteTaskType: string
  /** CCR session ID — used to fetch live status from the Sessions API on resume. */
  sessionId: string
  title: string
  command: string
  spawnedAt: number
  toolUseId?: string
  isLongRunning?: boolean
  isRemoteReview?: boolean
  remoteTaskMetadata?: Record<string, unknown>
}

function getRemoteAgentsDir(): string {
  // Same sessionProjectDir fallback as getAgentTranscriptPath — the project
  // dir (containing the .jsonl), not the session dir, so sessionId is joined.
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  return join(projectDir, getSessionId(), 'remote-agents')
}

function getRemoteAgentMetadataPath(taskId: string): string {
  return join(getRemoteAgentsDir(), `remote-agent-${taskId}.meta.json`)
}

/**
 * Persist metadata for a remote-agent task so it can be restored on session
 * resume. Per-task sidecar file (sibling dir to subagents/) survives
 * hydrateSessionFromRemote's .jsonl wipe; status is always fetched fresh
 * from CCR on restore — only identity is persisted locally.
 */
export async function writeRemoteAgentMetadata(
  taskId: string,
  metadata: RemoteAgentMetadata,
): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(metadata))
}

export async function readRemoteAgentMetadata(
  taskId: string,
): Promise<RemoteAgentMetadata | null> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    const raw = await readFile(path, 'utf-8')
    return JSON.parse(raw) as RemoteAgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export async function deleteRemoteAgentMetadata(taskId: string): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    await unlink(path)
  } catch (e) {
    if (isFsInaccessible(e)) return
    throw e
  }
}

/**
 * Scan the remote-agents/ directory for all persisted metadata files.
 * Used by restoreRemoteAgentTasks to reconnect to still-running CCR sessions.
 */
export async function listRemoteAgentMetadata(): Promise<
  RemoteAgentMetadata[]
> {
  const dir = getRemoteAgentsDir()
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (isFsInaccessible(e)) return []
    throw e
  }
  const results: RemoteAgentMetadata[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue
    try {
      const raw = await readFile(join(dir, entry.name), 'utf-8')
      results.push(JSON.parse(raw) as RemoteAgentMetadata)
    } catch (e) {
      // Skip unreadable or corrupt files — a partial write from a crashed
      // fire-and-forget persist shouldn't take down the whole restore.
      logForDebugging(
        `listRemoteAgentMetadata: skipping ${entry.name}: ${String(e)}`,
      )
    }
  }
  return results
}

export function sessionIdExists(sessionId: string): boolean {
  const projectDir = getProjectDir(getOriginalCwd())
  const sessionFile = join(projectDir, `${sessionId}.jsonl`)
  const fs = getFsImplementation()
  try {
    fs.statSync(sessionFile)
    return true
  } catch {
    return false
  }
}
