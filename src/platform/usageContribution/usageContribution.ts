/**
 * "What's driving your token usage?" — a provider-agnostic, local-only analysis
 * that attributes recent token usage to subagent-heavy sessions and to named
 * subagent types (e.g. `fork`, `Plan`).
 *
 * Everything is derived from the on-disk session transcripts under
 * `~/.claudin/projects/` — nothing is sent anywhere. Token usage lives in each
 * assistant record's `message.usage`, and every record carries an ISO
 * `timestamp`, so results can be windowed to the last 24h / 7d. Subagents write
 * to their own `agent-<id>.jsonl` files with a sibling `agent-<id>.meta.json`
 * carrying `{ agentType }`, which is how usage is attributed per agent type.
 *
 * "% of usage" is approximated by total-token share (input + output + cache) —
 * there is no local rate-limit weighting — hence the "Approximate" framing.
 */

import { createReadStream, type Dirent } from 'fs'
import { readdir, readFile } from 'fs/promises'
import { join } from 'path'
import { getTokenCountFromUsage } from 'src/agent/context/usageTokens.js'
import { safeParseJSON } from 'src/shared/data/json.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isFsInaccessible } from 'src/shared/errors.js'
import { getProjectsDir } from 'src/sessions/pure/paths.js'
import { usagePerResponse } from 'src/sessions/pure/usagePerResponse.js'
import { getSessionFilesWithMtime } from 'src/sessions/indexing/liteMetadata.js'
import { FORK_SUBAGENT_TYPE } from 'src/tools/AgentTool/forkSubagent.js'

export type UsageWindow = 'day' | 'week'

export type AgentUsage = {
  agentType: string
  tokens: number
  /** Share of total windowed tokens, 0-100. */
  pct: number
}

export type ContributionResult = {
  window: UsageWindow
  totalTokens: number
  /** Number of sessions with any activity inside the window. */
  sessionCount: number
  /** Share (0-100) of tokens that came from subagent-heavy sessions. */
  subagentHeavyPct: number
  /** Per-agent-type token share, sorted desc, filtered to ≥ MIN_SHARE, top N. */
  agentBreakdown: AgentUsage[]
}

const WINDOW_MS: Record<UsageWindow, number> = {
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
}

/** A session counts as "subagent-heavy" when this fraction of its tokens came
 * from subagents. */
const SUBAGENT_HEAVY_RATIO = 0.5
/** Minimum token share for an insight/table row to be surfaced (0-1). */
const MIN_SHARE = 0.05
/** Cap on the number of agent-type rows shown. */
const TOP_N = 5

const AGENT_FILE_RE = /^agent-.*\.jsonl$/
const USAGE_MARK = '"usage"'
/** Agent files with no sidecar: older agents, and the forks behind a compaction or /btw. */
const UNNAMED_AGENT_TYPE = 'subagent'

type ParsedRecord = {
  type?: string
  timestamp?: string
  forkedFrom?: unknown
  message?: { id?: string; usage?: unknown }
}

/** The tokens of a session, in its own transcript and in its sub-agents'. */
type SessionTokens = { main: number; subagents: number }

/** Whose a transcript is: a session's own when it names no agent type. */
type Owner = { session: SessionTokens; agentType?: string }

/** A transcript entry cut down to its usage. */
type UsageEntry = Owner & {
  type?: string
  message: { id?: string; usage?: unknown }
  /** Another transcript may hold the original. */
  copied: boolean
}

/** Not readline: on Node it also breaks at U+2028, which JSON leaves raw in a string. */
async function* linesOf(filePath: string): AsyncGenerator<string> {
  let rest = ''
  for await (const chunk of createReadStream(filePath, 'utf8')) {
    const lines = (chunk as string).split('\n')
    lines[0] = rest + lines[0]
    rest = lines.pop()!
    yield* lines
  }
  yield rest
}

/**
 * The entries of a transcript that carry usage, timestamped at/after
 * `cutoffMs`. Read line by line, keeping only that usage: a session file can
 * grow to multiple GB (inc-3930). Fails soft: an unreadable one has none.
 */
async function readUsage(
  filePath: string,
  cutoffMs: number,
  owner: Owner,
): Promise<UsageEntry[]> {
  // A fork's transcript repeats its parent's history.
  const ofFork = owner.agentType === FORK_SUBAGENT_TYPE || owner.agentType === UNNAMED_AGENT_TYPE
  const entries: UsageEntry[] = []
  try {
    for await (const line of linesOf(filePath)) {
      if (!line.includes(USAGE_MARK)) continue
      // null for a partial/corrupt line
      const record = safeParseJSON(line, false) as ParsedRecord | null
      const ts = Date.parse(record?.timestamp ?? '')
      if (Number.isNaN(ts) || ts < cutoffMs) continue
      entries.push({
        ...owner,
        type: record?.type,
        message: { id: record?.message?.id, usage: record?.message?.usage },
        // /branch marks what it copies.
        copied: ofFork || record?.forkedFrom !== undefined,
      })
    }
  } catch (e) {
    if (!isFsInaccessible(e)) {
      logForDebugging(`usageContribution: skip ${filePath}: ${String(e)}`)
    }
    return []
  }
  return entries
}

/** Recursively collect every `agent-*.jsonl` path under a subagents dir
 * (subdirs like `subagents/workflows/<runId>/` are nested). */
async function collectAgentTranscripts(dir: string): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (isFsInaccessible(e)) return []
    throw e
  }
  const out: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await collectAgentTranscripts(full)))
    } else if (entry.isFile() && AGENT_FILE_RE.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

/** Read the agentType from a transcript's sibling `.meta.json`, or a fallback. */
async function readAgentType(agentJsonlPath: string): Promise<string> {
  const metaPath = agentJsonlPath.replace(/\.jsonl$/, '.meta.json')
  try {
    const raw = await readFile(metaPath, 'utf-8')
    const meta = JSON.parse(raw) as { agentType?: string }
    return meta.agentType || UNNAMED_AGENT_TYPE
  } catch {
    // Older agents or a missing/corrupt sidecar — bucket as generic.
    return UNNAMED_AGENT_TYPE
  }
}

/**
 * Compute the token-usage contribution breakdown for the given window by
 * scanning all local session transcripts. Provider-agnostic and read-only.
 */
export async function computeUsageContribution(
  window: UsageWindow,
): Promise<ContributionResult> {
  const cutoffMs = Date.now() - WINDOW_MS[window]
  const empty: ContributionResult = {
    window,
    totalTokens: 0,
    sessionCount: 0,
    subagentHeavyPct: 0,
    agentBreakdown: [],
  }

  const projectsDir = getProjectsDir()
  let projectDirents: Dirent[]
  try {
    projectDirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return empty // no projects dir yet
  }
  const projectDirs = projectDirents
    .filter(d => d.isDirectory())
    .map(d => join(projectsDir, d.name))

  const sessions: SessionTokens[] = []
  const transcripts: UsageEntry[][] = []

  for (let i = 0; i < projectDirs.length; i++) {
    const projectDir = projectDirs[i]!
    const sessionFiles = await getSessionFilesWithMtime(projectDir)
    for (const [sessionId, info] of sessionFiles) {
      // Cheap prune: a file whose last write predates the window has no
      // in-window records. Skip without opening it.
      if (info.mtime < cutoffMs) continue

      const session: SessionTokens = { main: 0, subagents: 0 }
      sessions.push(session)
      transcripts.push(await readUsage(info.path, cutoffMs, { session }))

      const subagentsDir = join(projectDir, sessionId, 'subagents')
      for (const agentPath of await collectAgentTranscripts(subagentsDir)) {
        const agentType = await readAgentType(agentPath)
        transcripts.push(await readUsage(agentPath, cutoffMs, { session, agentType }))
      }
    }
    // Yield to the event loop periodically so a large scan doesn't block paint.
    if (i % 10 === 9) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  // Originals first: the first entry to show a response has its tokens.
  const entries = transcripts.flat().sort((a, b) => Number(a.copied) - Number(b.copied))
  const agentTypeTotals = new Map<string, number>()
  for (const { entry, usage } of usagePerResponse(entries)) {
    const { session, agentType } = entry
    const tokens = getTokenCountFromUsage(usage)
    if (agentType === undefined) {
      session.main += tokens
      continue
    }
    session.subagents += tokens
    agentTypeTotals.set(agentType, (agentTypeTotals.get(agentType) ?? 0) + tokens)
  }

  let totalTokens = 0
  let subagentHeavyTokens = 0
  let sessionCount = 0
  for (const { main, subagents } of sessions) {
    const sessionTotal = main + subagents
    if (sessionTotal <= 0) continue
    sessionCount++
    totalTokens += sessionTotal
    if (subagents / sessionTotal > SUBAGENT_HEAVY_RATIO) {
      subagentHeavyTokens += sessionTotal
    }
  }

  if (totalTokens === 0) return empty

  const agentBreakdown: AgentUsage[] = [...agentTypeTotals.entries()]
    .map(([agentType, tokens]) => ({
      agentType,
      tokens,
      pct: (tokens / totalTokens) * 100,
    }))
    .filter(a => a.tokens / totalTokens >= MIN_SHARE)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, TOP_N)

  return {
    window,
    totalTokens,
    sessionCount,
    subagentHeavyPct: (subagentHeavyTokens / totalTokens) * 100,
    agentBreakdown,
  }
}
