/**
 * The dream digest — what the consolidation fork is handed about the period
 * since the last consolidation, so it judges decisions with data instead of
 * grepping transcripts.
 *
 * Three sources, all already on disk:
 *   - plan files (`.claudin/plans/`): their `## Context` and
 *     `## Agreed Decisions`, plus a blast radius counted from the `files:`
 *     lines of `## Tasks` — a plan touching three slices or adding files is a
 *     structural candidate, a one-file plan almost never is;
 *   - the session index: `firstPrompt`, `customTitle` and `summary` per
 *     session, as getSessionFilesLite derives them from the head and tail of
 *     each transcript — `firstPrompt` is the user's own prompt text, clipped
 *     to `promptChars`; the transcript body, where a paste may hold a secret,
 *     is never handed over — only the memory files the session wrote, read
 *     from its tool calls (memoryWrites.ts), and, apart, the memory files
 *     that changed in the period without a session to show for it;
 *   - the commit subjects since then, filtered to `feat`, `refactor` and
 *     breaking (`!`) — the `type(scope)!:` convention git-conventions.md
 *     already enforces is the impact classifier the team maintains for free.
 *
 * Beside them, from one scan of the memory dirs (memoryScan.ts, uncapped),
 * the memories changed in the period with no session to show for it, and
 * those past their `expires:` date, with what the dream does with one:
 * re-verify it. And, unless CLAUDIN_MEMORY_HYGIENE=0, what the hygiene pass
 * of the audit finds (memoryHygiene.ts) — near-duplicates, user memories
 * outside the global dir, open contradictions, indexes over their cap,
 * oversized memories — each with what the dream does about it.
 * And, once the team files its knowledge by subject (derivedIndex.ts), the
 * team memories still outside a subject, for the dream to move.
 * And, from one `git log`, the team memories whose cited code changed after
 * they were last committed (codeChangedSince), the oldest first and capped:
 * the dream re-verifies a few a run.
 *
 * buildDreamDigest is pure over injected inputs and capped so the digest stays
 * a few KB; collectDreamDigest is the I/O half, and each source that fails to
 * read is simply left out.
 */

import { readFileSync } from 'fs'
import { readdir, readFile, stat } from 'fs/promises'
import { join, relative } from 'path'
import { getPlansDirectory } from 'src/agent/plans/plans.js'
import { readMemoryWrites } from 'src/memory/autoDream/memoryWrites.js'
import { declaredSubjects, indexedMemoriesOnDisk, prefaceLinks, teamSubjects } from 'src/memory/memdir/derivedIndex.js'
import { getMemoryDirs, type MemoryDir } from 'src/memory/memdir/memoryDirs.js'
import { auditHygiene, auditLinks, codeContextOf, readMemoryFiles } from 'src/memory/memdir/memoryAudit.js'
import { codePaths, memoryFacts } from 'src/memory/memdir/memoryFacts.js'
import { isExpired, localDay, verifiedAt, verifiedOf } from 'src/memory/memdir/memoryExpires.js'
import { type HygieneFinding, isMemoryHygieneEnabled } from 'src/memory/memdir/memoryHygiene.js'
import type { LinkFinding } from 'src/memory/memdir/memoryLinks.js'
import { type MemoryHeader, scanMemoryFiles } from 'src/memory/memdir/memoryScan.js'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { relativeIfInside } from 'src/shared/fs/path.js'
import { logError } from 'src/shared/log.js'
import { execFileNoThrow } from 'src/shared/proc/execFileNoThrow.js'
import {
  enrichLogs,
  getSessionFilesLite,
} from 'src/sessions/indexing/liteMetadata.js'
import { getProjectDir } from 'src/sessions/sessionStorage.js'

type DigestPlan = { path: string; mtimeMs: number; content: string }

type DigestSession = {
  sessionId: string
  mtimeMs: number
  firstPrompt: string
  customTitle?: string
  summary?: string
  /** The memory files the session's main agent wrote (absolute). */
  memoryWrites?: string[]
}

type DigestExpired = { path: string; expires: string }

/** The team's subjects, and its memories still filed outside them (relative to the team dir). */
type TeamLayout = { teamRoot: string; subjects: string[]; unsorted: string[] }

/** A team memory whose cited code changed after the memory was last committed. */
export type CodeChange = { path: string; changed: string[] }

/** How many changed-code memories one dream is handed: each costs it a look at the code. */
const CODE_CHANGES_PER_RUN = 8

/**
 * How many memories citing gone code one dream is handed, for the same
 * reason; the rest are counted, and the next runs list them. Uncapped, this
 * repo's 53 drifted team memories filled the section, and the obsolete and
 * misplaced findings after them never reached the dream (review 2026-12-06).
 */
const CODE_DRIFT_PER_RUN = 8

export type DreamDigestInputs = {
  sinceMs: number
  plans: DigestPlan[]
  sessions: DigestSession[]
  commitSubjects: string[]
  expired?: DigestExpired[]
  /** Memory files modified in the period (absolute), whoever wrote them. */
  changedMemories?: string[]
  /**
   * What the hygiene pass found, when memory hygiene is on; undefined when
   * it is off, which also keeps the old rule for expired memories.
   */
  hygiene?: HygieneFinding[]
  /** A link no reader can follow, and a name two memories share (memoryLinks.ts); with hygiene only. */
  links?: LinkFinding[]
  /** The team memories to file by subject; absent when the team has no subject. */
  layout?: TeamLayout
  /** Team memories whose cited code changed since (codeChangedSince); with hygiene only. */
  codeChanges?: CodeChange[]
  /** What a memory path is shown relative to (relativeIfInside). */
  cwd: string
}

export type DreamDigestCaps = {
  plansChars: number
  planChars: number
  sessionsChars: number
  promptChars: number
  commitsChars: number
  expiredChars: number
  /** Memory files named per session before the rest are counted. */
  writesPerSession: number
  changedChars: number
  hygieneChars: number
  layoutChars: number
}

export const DEFAULT_DIGEST_CAPS: DreamDigestCaps = {
  plansChars: 5_000,
  planChars: 1_800,
  sessionsChars: 2_000,
  promptChars: 200,
  commitsChars: 1_500,
  expiredChars: 1_000,
  writesPerSession: 5,
  changedChars: 800,
  hygieneChars: 2_500,
  layoutChars: 1_500,
}

const SECTION_HEADING_RE = /^## +(.+?)\s*$/
const FILES_LINE_RE = /^\s*-\s*files:\s*(.+)$/i
const NEW_FILE_MARKER_RE = /\((novo|new)\)/i
const IMPACTFUL_COMMIT_RE = /^(feat|refactor)(\(|!|:)|^\w+(\([^)]*\))?!:/

/** `src/memory/x.ts` → `memory`; `scripts/x` → `scripts`; `.claudin/x` → `.claudin`. */
function sliceOf(filePath: string): string {
  const parts = filePath.split('/').filter(p => p.length > 0)
  if (parts[0] === 'src' && parts.length > 1) return parts[1]!
  return parts[0] ?? filePath
}

/**
 * Counts what a plan touches from the `files:` sub-bullets of its `## Tasks`
 * section: distinct files, the slices they fall in, and how many are marked
 * new (`(novo)` / `(new)`). A path written as `a → b` (a move) counts once.
 */
export function summarizePlanBlastRadius(content: string): {
  files: number
  slices: string[]
  newFiles: number
} {
  const files = new Set<string>()
  const slices = new Set<string>()
  let newFiles = 0
  let inTasks = false
  for (const line of content.split('\n')) {
    const heading = SECTION_HEADING_RE.exec(line)
    if (heading) {
      inTasks = heading[1]!.toLowerCase() === 'tasks'
      continue
    }
    if (!inTasks) continue
    const match = FILES_LINE_RE.exec(line)
    if (!match) continue
    for (const raw of match[1]!.split(',')) {
      const entry = raw.trim()
      if (!entry) continue
      if (NEW_FILE_MARKER_RE.test(entry)) newFiles++
      const path = entry
        .split('→')[0]!
        .replace(/\s*\(.*\)\s*$/, '')
        .trim()
      if (!path) continue
      files.add(path)
      slices.add(sliceOf(path))
    }
  }
  return { files: files.size, slices: [...slices].sort(), newFiles }
}

/** The body of `## Context` and `## Agreed Decisions`, empty when absent. */
export function extractPlanSections(content: string): {
  context: string
  decisions: string
} {
  const sections = new Map<string, string[]>()
  let current: string | null = null
  for (const line of content.split('\n')) {
    const heading = SECTION_HEADING_RE.exec(line)
    if (heading) {
      current = heading[1]!.toLowerCase()
      sections.set(current, [])
      continue
    }
    if (current !== null) sections.get(current)!.push(line)
  }
  const body = (name: string): string =>
    (sections.get(name) ?? []).join('\n').trim()
  return { context: body('context'), decisions: body('agreed decisions') }
}

export function isImpactfulCommitSubject(subject: string): boolean {
  return IMPACTFUL_COMMIT_RE.test(subject.trim())
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

function clipBlock(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1).trimEnd()}…`
}

function renderPlan(plan: DigestPlan, caps: DreamDigestCaps): string {
  const radius = summarizePlanBlastRadius(plan.content)
  const { context, decisions } = extractPlanSections(plan.content)
  const header = `- \`${plan.path}\` — ${radius.files} files across ${radius.slices.length} slices (${radius.slices.join(', ') || 'none listed'}), ${radius.newFiles} new`
  const budget = Math.max(0, caps.planChars - header.length)
  const parts: string[] = [header]
  if (context) {
    parts.push(`  Context: ${clipBlock(context, Math.floor(budget / 3))}`)
  }
  if (decisions) {
    parts.push(
      `  Agreed Decisions:\n${clipBlock(decisions, budget - (parts[1]?.length ?? 0))
        .split('\n')
        .map(l => `  ${l}`)
        .join('\n')}`,
    )
  }
  return parts.join('\n')
}

function renderSession(session: DigestSession, caps: DreamDigestCaps, cwd: string): string {
  const title = session.customTitle ? `${clip(session.customTitle, 80)} — ` : ''
  const summary = session.summary
    ? ` · summary: ${clip(session.summary, caps.promptChars)}`
    : ''
  const writes = session.memoryWrites ?? []
  const named = writes.slice(0, caps.writesPerSession).map(p => relativeIfInside(p, cwd))
  const more = writes.length > named.length ? ` and ${writes.length - named.length} more` : ''
  const written = named.length > 0 ? `\n  memories written: ${named.join(', ')}${more}` : ''
  return `- ${session.sessionId.slice(0, 8)} · ${title}"${clip(session.firstPrompt, caps.promptChars)}"${summary}${written}`
}

/** Fills `lines` from `items` until the character cap; returns how many were left out. */
function takeUnderCap(items: string[], cap: number): { kept: string[]; left: number } {
  const kept: string[] = []
  let used = 0
  for (const item of items) {
    if (used + item.length + 1 > cap) break
    kept.push(item)
    used += item.length + 1
  }
  return { kept, left: items.length - kept.length }
}

export function buildDreamDigest(
  inputs: DreamDigestInputs,
  caps: DreamDigestCaps = DEFAULT_DIGEST_CAPS,
): string {
  const since = new Date(inputs.sinceMs).toISOString()
  const out: string[] = [
    `## Decision sources since ${inputs.sinceMs > 0 ? since : 'the beginning'}`,
    '',
    'Judge each candidate against the decisions bar (impact class + why outside the diff + what changes for a teammate). A plan with a small blast radius or a session whose prompt is routine work is usually not one.',
  ]

  const plans = inputs.plans
    .filter(p => p.mtimeMs > inputs.sinceMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (plans.length > 0) {
    const rendered = plans.map(p => renderPlan(p, caps))
    const { kept, left } = takeUnderCap(rendered, caps.plansChars)
    out.push('', `### Plans modified (${plans.length}) — blast radius from their Tasks`, ...kept)
    if (left > 0) {
      out.push(
        `Also modified, not expanded here (read them if the ones above suggest a pattern): ${plans
          .slice(kept.length)
          .map(p => `\`${p.path}\``)
          .join(', ')}`,
      )
    }
  }

  const sessions = inputs.sessions
    .filter(s => s.mtimeMs > inputs.sinceMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (sessions.length > 0) {
    const rendered = sessions.map(s => renderSession(s, caps, inputs.cwd))
    const { kept, left } = takeUnderCap(rendered, caps.sessionsChars)
    out.push('', `### Session prompts (${sessions.length})`, ...kept)
    if (left > 0) out.push(`…and ${left} more sessions.`)
  }

  const attributed = new Set(sessions.flatMap(s => s.memoryWrites ?? []))
  const unattributed = (inputs.changedMemories ?? []).filter(p => !attributed.has(p))
  if (unattributed.length > 0) {
    const { kept, left } = takeUnderCap(
      unattributed.map(p => `- ${relativeIfInside(p, inputs.cwd)}`),
      caps.changedChars,
    )
    out.push('', `### Memories also changed in this period (${unattributed.length}) — by a background pass or by hand, no session to show for it`, ...kept)
    if (left > 0) out.push(`…and ${left} more.`)
  }

  const commits = inputs.commitSubjects.filter(isImpactfulCommitSubject)
  if (commits.length > 0) {
    const { kept, left } = takeUnderCap(
      commits.map(c => `- ${clip(c, 120)}`),
      caps.commitsChars,
    )
    out.push('', `### Commits — feat / refactor / breaking (${commits.length})`, ...kept)
    if (left > 0) out.push(`…and ${left} more.`)
  }

  if (plans.length === 0 && sessions.length === 0 && commits.length === 0 && unattributed.length === 0) {
    out.push('', 'Nothing was modified in this period beyond the current session.')
  }

  const expired = inputs.expired ?? []
  // With hygiene on, a snapshot is folded and deleted (the prompt's Phase 3)
  const snapshot = inputs.hygiene === undefined ? '' : ' A dated measurement or status (a census, a bench, a PR): fold it and delete it, as Phase 3 says.'
  if (expired.length > 0) {
    const { kept, left } = takeUnderCap(
      expired.map(e => `- \`${e.path}\` — expired ${e.expires}`),
      caps.expiredChars,
    )
    out.push(
      '',
      `## Memories past their \`expires:\` date (${expired.length})`,
      '',
      `Re-verify each against what you see now.${snapshot} ${snapshot ? 'Anything else still true' : 'Still true'}: move its \`expires:\` forward, or drop the key if it no longer has an end. Contradicted: fix or delete it like any drifted fact (outside the global dir). Unsure: leave it as it is and name it in your summary. An expired date alone${snapshot ? ', on a memory that is not a snapshot,' : ''} is never a reason to delete.`,
      ...kept,
    )
    if (left > 0) out.push(`…and ${left} more.`)
  }

  const codeChanges: Array<CodeChange & { kind: 'code-changed' }> = inputs.hygiene
    ? (inputs.codeChanges ?? []).map(change => ({ kind: 'code-changed' as const, ...change }))
    : []
  const findings = [...(inputs.hygiene ?? []), ...(inputs.hygiene ? (inputs.links ?? []) : []), ...codeChanges]
  const drift = findings.filter(f => f.kind === 'code-drift').sort((a, b) => a.path.localeCompare(b.path))
  const driftShown = new Set(drift.slice(0, CODE_DRIFT_PER_RUN))
  const driftLeft = drift.length - driftShown.size
  const hygiene = [
    ...findings
      .filter(f => f.kind !== 'near-duplicate' && (f.kind !== 'code-drift' || driftShown.has(f)))
      .sort((a, b) => HYGIENE_ORDER.indexOf(a.kind) - HYGIENE_ORDER.indexOf(b.kind)),
    ...(driftLeft > 0 ? [{ kind: 'code-drift-left' as const, count: driftLeft }] : []),
    ...nearDuplicateGroups(findings.filter((f): f is Extract<HygieneFinding, { kind: 'near-duplicate' }> => f.kind === 'near-duplicate')),
  ]
  if (hygiene.length > 0) {
    const rel = (path: string) => `\`${relativeIfInside(path, inputs.cwd)}\``
    const paths = (list: readonly string[]) => list.map(p => `\`${p}\``).join(', ')
    const lines = hygiene.map(f => {
      switch (f.kind) {
        case 'near-duplicate':
          return `- near-duplicate: ${rel(f.path)} (${f.scope}) reads like ${rel(f.other.path)} (${f.other.scope}, ${f.score})`
        case 'near-duplicate-group': {
          const shown = f.members.slice(0, MAX_GROUP_SHOWN).map(m => `${rel(m.path)} (${m.scope})`)
          const more = f.members.length > MAX_GROUP_SHOWN ? ` and ${f.members.length - MAX_GROUP_SHOWN} more` : ''
          return `- near-duplicates, ${f.members.length} memories that read alike: ${shown.join(', ')}${more}`
        }
        case 'misplaced':
          return f.reason === 'user-type'
            ? `- user memory outside the global dir: ${rel(f.path)} (${f.scope})`
            : `- may hold in any repository: ${rel(f.path)} (${f.scope} feedback citing nothing of this project)`
        case 'open-contradiction':
          return `- contradiction: ${rel(f.path)} (${f.scope}) contradicts ${f.targets.map(t => `\`${t}\``).join(', ')}`
        case 'index-over-cap':
          return `- index ${f.near ? 'near' : 'over'} its cap: ${rel(f.path)}, ${f.lines} lines and ${f.bytes} bytes${f.shortened ? `, ${f.shortened} entries load without their hook` : ''}`
        case 'oversize':
          return `- oversized: ${rel(f.path)} (${f.scope}), ${Math.round(f.bytes / 1024)} KB read whole on every recall`
        case 'broken-link':
          return `- broken link: ${rel(f.path)} (${f.scope}) links \`${f.target}\`, which no reader of it has`
        case 'duplicate-name':
          return `- duplicate name: ${rel(f.path)} (${f.scope}) shares \`name: ${f.name}\` with another memory of its directory`
        case 'code-drift':
          return `- code gone: ${rel(f.path)} (${f.scope}) cites ${paths(f.missing)}, which the repository no longer has`
        case 'code-drift-left':
          return `- code gone in ${f.count} more memories: the next runs list them`
        case 'obsolete':
          return `- obsolete: ${rel(f.path)} (${f.scope}) — ${f.reason}`
        case 'fixed-bug':
          return `- fixed bug: ${rel(f.path)} (${f.scope}) says it is fixed`
        case 'code-changed':
          return `- code changed: ${rel(f.path)} (team) cites ${paths(f.changed)}, changed after the memory was last committed`
      }
    })
    const { kept, left } = takeUnderCap(lines, caps.hygieneChars)
    out.push(
      '',
      `## Memory hygiene (${hygiene.length})`,
      '',
      'What the audit found without judging it. Decide each from the files and the code, as Phases 3 and 4 say; a contradiction you settle loses its `contradicts:` key.',
      ...kept,
    )
    if (left > 0) out.push(`…and ${left} more.`)
  }

  const layout = inputs.layout
  if (layout && layout.subjects.length > 0 && layout.unsorted.length > 0) {
    const { kept, left } = takeUnderCap(layout.unsorted.map(rel => `- \`${rel}\``), caps.layoutChars)
    out.push(
      '',
      `## Team memory outside a subject (${layout.unsorted.length})`,
      '',
      `The team files its knowledge by subject: ${layout.subjects.map(s => `\`${s}/\``).join(', ')}. These sit at the team root or in a root category (\`${relativeIfInside(layout.teamRoot, inputs.cwd)}\`). Move the ones that belong to a subject into it, as Phase 4 says; a convention, or a decision that spans subjects, stays where it is.`,
      ...kept,
    )
    if (left > 0) out.push(`…and ${left} more.`)
  }

  return out.join('\n')
}

/**
 * The order the hygiene section lists findings in: what one edit settles
 * first — a retirement, a link, a move — then what needs a look at the code,
 * near-duplicates last. Whatever comes first survives the cap: a cluster of
 * same-looking memories, and then 53 drifted ones, each cut what followed.
 */
const HYGIENE_ORDER: readonly string[] = [
  'obsolete',
  'broken-link',
  'duplicate-name',
  'misplaced',
  'index-over-cap',
  'fixed-bug',
  'open-contradiction',
  'code-changed',
  'code-drift',
  'oversize',
]

const MAX_GROUP_SHOWN = 6

type NearDuplicateGroup = { kind: 'near-duplicate-group'; members: Array<{ path: string; scope: string }> }

/**
 * Near-duplicate pairs joined into groups: memories linked by any chain of
 * pairs. A pair stays a pair line, with its score; three or more memories are
 * one line, not one per pair — 50 alike component notes made 1,225 pairs, and
 * the cap cut the broken link after them (hygiene eval, 2026-12-06).
 */
function nearDuplicateGroups(
  pairs: ReadonlyArray<Extract<HygieneFinding, { kind: 'near-duplicate' }>>,
): Array<Extract<HygieneFinding, { kind: 'near-duplicate' }> | NearDuplicateGroup> {
  const parent = new Map<string, string>()
  const find = (path: string): string => {
    let root = path
    while (parent.get(root) !== root) root = parent.get(root)!
    parent.set(path, root)
    return root
  }
  const scopes = new Map<string, string>()
  for (const pair of pairs) {
    for (const { path, scope } of [pair, pair.other]) {
      if (!parent.has(path)) parent.set(path, path)
      scopes.set(path, scope)
    }
    parent.set(find(pair.path), find(pair.other.path))
  }
  const groups = new Map<string, string[]>()
  for (const path of parent.keys()) groups.set(find(path), [...(groups.get(find(path)) ?? []), path])
  return [...groups.values()].map(members =>
    members.length === 2
      ? pairs.find(p => members.includes(p.path) && members.includes(p.other.path))!
      : { kind: 'near-duplicate-group' as const, members: members.map(path => ({ path, scope: scopes.get(path)! })) },
  )
}

export type DreamDigestDeps = {
  listPlans(sinceMs: number): Promise<DigestPlan[]>
  listSessions(sessionIds: readonly string[]): Promise<DigestSession[]>
  commitSubjectsSince(sinceMs: number): Promise<string[]>
  /** Every memory file's header, across the memory dirs. */
  listMemoryHeaders(): Promise<MemoryHeader[]>
  /** What the hygiene pass finds across the memory dirs; absent, none. */
  listHygieneFindings?(): Promise<HygieneFinding[]>
  /** What the structural pass finds (memoryLinks.ts); absent, none. */
  listLinkFindings?(): Promise<LinkFinding[]>
  /** The team memories whose cited code changed after them (codeChangedSince); absent, none. */
  listCodeChanges?(): Promise<CodeChange[]>
  /** The team's subjects and what is still filed outside them; absent or null, none. */
  listTeamLayout?(): Promise<TeamLayout | null>
}

async function listPlansOnDisk(sinceMs: number): Promise<DigestPlan[]> {
  const dir = getPlansDirectory()
  const names = await readdir(dir)
  const plans: DigestPlan[] = []
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const path = join(dir, name)
    const info = await stat(path)
    if (!info.isFile() || info.mtimeMs <= sinceMs) continue
    plans.push({
      path,
      mtimeMs: info.mtimeMs,
      content: await readFile(path, 'utf8'),
    })
  }
  return plans
}

async function listSessionsFromIndex(
  sessionIds: readonly string[],
): Promise<DigestSession[]> {
  if (sessionIds.length === 0) return []
  const wanted = new Set(sessionIds)
  const lite = (await getSessionFilesLite(getProjectDir(getOriginalCwd()))).filter(
    log => log.sessionId !== undefined && wanted.has(log.sessionId),
  )
  const { logs } = await enrichLogs(lite, 0, lite.length)
  const dirs = getMemoryDirs()
  return Promise.all(
    logs.map(async log => ({
      sessionId: log.sessionId ?? '',
      mtimeMs: log.modified.getTime(),
      firstPrompt: log.firstPrompt,
      customTitle: log.customTitle,
      summary: log.summary,
      memoryWrites: log.fullPath
        ? await readMemoryWrites(log.fullPath, getOriginalCwd(), dirs).catch(error => {
            logError(error)
            return []
          })
        : [],
    })),
  )
}

async function commitSubjectsFromGit(sinceMs: number): Promise<string[]> {
  const args = ['log', '--format=%s', '--no-merges']
  if (sinceMs > 0) args.push(`--since=${new Date(sinceMs).toISOString()}`)
  const { stdout, code } = await execFileNoThrow('git', args)
  if (code !== 0) return []
  return stdout.split('\n').filter(line => line.trim().length > 0)
}

const COMMIT_MARK = '\u0000'

/** `git log --format=%x00%ct --name-only` as commits, newest first: when, and which files. */
export function parseNameLog(stdout: string): Array<{ ts: number; files: string[] }> {
  return stdout
    .split(COMMIT_MARK)
    .map(chunk => chunk.split('\n').map(line => line.trim()).filter(Boolean))
    .filter(lines => lines.length > 0)
    .map(([ts, ...files]) => ({ ts: Number(ts), files }))
}

/**
 * The team memories whose cited code changed after the memory itself was
 * last committed, or verified (`verified:`, in seconds), from commits newest
 * first. A cited directory changes with any file under it. A memory with no
 * commit in the log is older than the log, so any change to its code counts
 * — unless it is `pending`, written or edited since the last commit, which is
 * newer than any change. The oldest memories first, `cap` of them. Pure.
 */
export function codeChangedSince(
  commits: ReadonlyArray<{ ts: number; files: readonly string[] }>,
  memories: ReadonlyArray<{ path: string; rel: string; cited: readonly string[]; pending?: boolean; verified?: number }>,
  cap: number,
): CodeChange[] {
  const latest = new Map<string, number>()
  for (const commit of commits) for (const file of commit.files) if (!latest.has(file)) latest.set(file, commit.ts)
  const lastChange = (cited: string): number => {
    const dir = cited.endsWith('/') ? cited : `${cited}/`
    let ts = latest.get(cited) ?? -Infinity
    for (const [file, when] of latest) if (when > ts && file.startsWith(dir)) ts = when
    return ts
  }
  return memories
    .filter(memory => !memory.pending)
    .map(memory => {
      const written = Math.max(latest.get(memory.rel) ?? -Infinity, memory.verified ?? -Infinity)
      return { path: memory.path, written, changed: memory.cited.filter(cited => lastChange(cited) > written) }
    })
    .filter(memory => memory.changed.length > 0)
    .sort((a, b) => a.written - b.written)
    .slice(0, cap)
    .map(({ path, changed }) => ({ path, changed }))
}

/**
 * The team memories whose cited code changed after them, from one `git log`
 * of the last 180 days. A memory cites code that still exists — what is gone
 * is code drift's to report — except a verified one, whose drift is silent:
 * a path deleted after its `verified:` day is a change like any other.
 */
async function codeChangesFromGit(): Promise<CodeChange[]> {
  const team = getMemoryDirs().find(dir => dir.scope === 'team')
  if (!team) return []
  const code = codeContextOf()
  const { stdout: status, code: statusExit } = await execFileNoThrow('git', ['-C', code.repoRoot, 'status', '--porcelain', '--untracked-files=all', '--', team.root])
  const pending = new Set(statusExit === 0 ? status.split('\n').map(line => line.slice(3).split(' -> ').pop()!.trim()).filter(Boolean) : [])
  const memories = (await readMemoryFiles([team]))
    .filter(file => !file.path.endsWith('/MEMORY.md'))
    .map(file => {
      const rel = relative(code.repoRoot, file.path)
      const verified = verifiedOf(file.content)
      const cited = codePaths(memoryFacts(file.content).spans, code.topDirs)
      return {
        path: file.path,
        rel,
        cited: verified === null ? cited.filter(path => code.exists(join(code.repoRoot, path))) : cited,
        pending: pending.has(rel),
        ...(verified === null ? {} : { verified: verifiedAt(verified) }),
      }
    })
    .filter(memory => memory.cited.length > 0)
  if (memories.length === 0) return []
  const { stdout, code: exit } = await execFileNoThrow('git', ['-C', code.repoRoot, 'log', '--since=180.days', '--format=%x00%ct', '--name-only'])
  if (exit !== 0) return []
  return codeChangedSince(parseNameLog(stdout), memories, CODE_CHANGES_PER_RUN)
}

async function memoryHeadersOnDisk(): Promise<MemoryHeader[]> {
  const signal = new AbortController().signal
  const headers: MemoryHeader[] = []
  for (const dir of getMemoryDirs()) {
    headers.push(
      ...(await scanMemoryFiles(dir.root, signal, { recursive: dir.scope === 'team', limit: Infinity })),
    )
  }
  return headers
}

/**
 * The team's subjects, declared by its index or holding a memory, and the
 * memories outside them that its index does not place: a convention or a
 * cross-cutting decision the preface links sits at the root on purpose, and
 * listing it every run invited the dream to move it.
 */
export function teamLayoutOf(team: MemoryDir): TeamLayout {
  let preface = ''
  try {
    preface = readFileSync(team.index, 'utf8')
  } catch {
    // no index yet: nothing is placed
  }
  const subjects = [...new Set([...declaredSubjects(preface), ...teamSubjects(team.root).map(s => s.name)])].sort()
  const placed = prefaceLinks(preface)
  const unsorted = indexedMemoriesOnDisk(team.root, 'team', '')
    .map(memory => memory.rel)
    .filter(rel => !rel.endsWith('/MEMORY.md') && !placed.has(rel))
  return { teamRoot: team.root, subjects, unsorted }
}

async function teamLayoutOnDisk(): Promise<TeamLayout | null> {
  const team = getMemoryDirs().find(dir => dir.scope === 'team')
  return team ? teamLayoutOf(team) : null
}

const defaultDreamDigestDeps: DreamDigestDeps = {
  listPlans: listPlansOnDisk,
  listSessions: listSessionsFromIndex,
  commitSubjectsSince: commitSubjectsFromGit,
  listMemoryHeaders: memoryHeadersOnDisk,
  listHygieneFindings: () => auditHygiene(getMemoryDirs()),
  listLinkFindings: () => auditLinks(getMemoryDirs()),
  listCodeChanges: codeChangesFromGit,
  listTeamLayout: teamLayoutOnDisk,
}

/**
 * A source that fails to read is left out — the dream runs without it, and
 * the failure goes to the debug log rather than blocking a consolidation.
 */
async function orEmpty<T>(source: Promise<T[]>): Promise<T[]> {
  try {
    return await source
  } catch (error) {
    logError(error)
    return []
  }
}

export async function collectDreamDigest(
  sinceMs: number,
  sessionIds: readonly string[],
  deps: DreamDigestDeps = defaultDreamDigestDeps,
): Promise<string> {
  const hygieneOn = isMemoryHygieneEnabled()
  const [plans, sessions, commitSubjects, headers, hygiene, links, codeChanges, layouts] = await Promise.all([
    orEmpty(deps.listPlans(sinceMs)),
    orEmpty(deps.listSessions(sessionIds)),
    orEmpty(deps.commitSubjectsSince(sinceMs)),
    orEmpty(deps.listMemoryHeaders()),
    hygieneOn && deps.listHygieneFindings ? orEmpty(deps.listHygieneFindings()) : Promise.resolve([]),
    hygieneOn && deps.listLinkFindings ? orEmpty(deps.listLinkFindings()) : Promise.resolve([]),
    hygieneOn && deps.listCodeChanges ? orEmpty(deps.listCodeChanges()) : Promise.resolve([]),
    // Moving a memory is a prune Patch: only a dream with hygiene on can do it
    hygieneOn && deps.listTeamLayout ? orEmpty(deps.listTeamLayout().then(layout => (layout ? [layout] : []))) : Promise.resolve([]),
  ])
  const today = localDay()
  const expired = headers.flatMap(h =>
    h.expires !== null && isExpired(h.expires, today) ? [{ path: h.filePath, expires: h.expires }] : [],
  )
  const changedMemories = headers.filter(h => h.mtimeMs > sinceMs).map(h => h.filePath)
  return buildDreamDigest({
    sinceMs,
    plans,
    sessions,
    commitSubjects,
    expired,
    changedMemories,
    ...(hygieneOn ? { hygiene, links, codeChanges } : {}),
    ...(layouts[0] ? { layout: layouts[0] } : {}),
    cwd: getOriginalCwd(),
  })
}
