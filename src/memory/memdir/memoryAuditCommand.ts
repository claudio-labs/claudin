/**
 * `claudin memory audit` — memoryAudit.ts for a CI step or a pre-commit hook,
 * in any repo that carries a team memory dir. Exit 1 when the team dir holds
 * secret-shaped content or hidden characters, 0 otherwise — memories past
 * their `expires:` date are listed for review and never fail it — and 2 when
 * the audit itself fails, so a CI step goes red rather than hanging.
 * Imported only when the subcommand runs (src/platform/main/commands/memory.ts).
 */
import { existsSync } from 'fs'
import { join } from 'path'
import { auditFails, auditMemoryDirs, codeContextOf, type MemoryAudit } from 'src/memory/memdir/memoryAudit.js'
import { getMemoryDirs, type MemoryDir } from 'src/memory/memdir/memoryDirs.js'
import { ENTRYPOINT_NAME } from 'src/memory/memdir/memoryScopes.js'
import { committedTeamMemPath } from 'src/memory/memdir/teamMemPaths.js'
import { errorMessage } from 'src/shared/errors.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { relativeIfInside } from 'src/shared/fs/path.js'
import { findCanonicalGitRoot } from 'src/vcs/git/git.js'

export type MemoryAuditOptions = { json?: boolean }

/**
 * What the audit covers: the session's memory dirs, and the repository's
 * committed team dir whatever they are. A CI gate that a setting could
 * switch off — `autoMemoryEnabled: false` in the repo's own
 * `.claudin/settings.json` — or move — `autoMemoryDirectory` — guards
 * nothing. Pure over its inputs.
 */
export function auditDirsFor(
  sessionDirs: readonly MemoryDir[],
  committedTeamDir: string | null,
): MemoryDir[] {
  if (committedTeamDir === null || sessionDirs.some(dir => dir.root === committedTeamDir)) return [...sessionDirs]
  return [...sessionDirs, { scope: 'team', root: committedTeamDir, index: join(committedTeamDir, ENTRYPOINT_NAME) }]
}

function findingLine(finding: MemoryAudit['findings'][number], cwd: string): string {
  const path = relativeIfInside(finding.path, cwd)
  switch (finding.kind) {
    case 'secret':
      return `${path}: secret-shaped content (${finding.labels.join(', ')})`
    case 'hidden-text':
      return `${path}: hidden characters (${finding.labels.join(', ')})`
    case 'expired':
      return `${path}: expired ${finding.expires} — re-verify it, then move the date or remove the memory`
    case 'broken-link':
      return `${path}: link ${finding.target} reaches no memory its readers have`
    case 'duplicate-name':
      return `${path}: name "${finding.name}" is shared with another memory in its directory`
    case 'near-duplicate':
      return `${path}: reads like ${relativeIfInside(finding.other.path, cwd)} (${finding.other.scope}, score ${finding.score}) — one fact twice? merge them`
    case 'misplaced':
      return finding.reason === 'user-type'
        ? `${path}: a user memory outside the global dir — /memory sort moves it`
        : `${path}: a private feedback citing nothing of this project — the dream moves it to the global dir if it holds in any repository`
    case 'open-contradiction':
      return `${path}: contradicts ${finding.targets.join(', ')} — reconcile them, then remove the key`
    case 'index-over-cap':
      return `${path}: ${finding.lines} lines, ${finding.bytes} bytes as it loads — ${finding.near ? 'near' : 'over'} the index cap${finding.shortened ? `, ${finding.shortened} entries load without their hook` : ''}`
    case 'code-drift':
      return `${path}: cites ${finding.missing.map(p => `\`${p}\``).join(', ')}, which the repository no longer has — re-verify it, then fix it or retire it`
    case 'obsolete':
      return `${path}: marked obsolete (${finding.reason}) — ${finding.scope === 'global' ? 'delete it when you agree: no dream prunes the global dir' : 'the next dream deletes it'}`
    case 'fixed-bug':
      return `${path}: a bug that says it is fixed — the next dream folds its lesson into what it supports and deletes it`
    case 'oversize':
      return `${path}: ${Math.round(finding.bytes / 1024)} KB, read whole on every recall — keep the rule short, link the history`
  }
}

/** What the subcommand prints and the code it exits with. Pure. */
export function formatMemoryAudit(
  audit: MemoryAudit | null,
  cwd: string,
  options: MemoryAuditOptions = {},
): { output: string; exitCode: number } {
  if (audit === null) {
    return {
      output: options.json
        ? JSON.stringify({ memory: 'off', files: 0, findings: [] }, null, 2)
        : 'Memory is off (autoMemoryEnabled is false, or CLAUDIN_DISABLE_AUTO_MEMORY is set): nothing to audit.',
      exitCode: 0,
    }
  }
  const exitCode = auditFails(audit) ? 1 : 0
  if (options.json) {
    const findings = audit.findings.map(f => ({ ...f, path: relativeIfInside(f.path, cwd) }))
    return { output: JSON.stringify({ files: audit.files, findings }, null, 2), exitCode }
  }
  if (audit.findings.length === 0) {
    return { output: `Memory audit: ${audit.files} files, no findings.`, exitCode }
  }
  const found = (kind: MemoryAudit['findings'][number]['kind']) => audit.findings.some(f => f.kind === kind)
  return {
    output: [
      `Memory audit: ${audit.files} files, ${audit.findings.length} with findings.`,
      ...audit.findings.map(f => findingLine(f, cwd)),
      ...(found('secret') ? ['Team memory is git-tracked: remove the secret, and rotate it if it was ever committed.'] : []),
      ...(found('hidden-text') ? ['Hidden characters change what a reviewer of the commit sees, not what the model reads: remove them.'] : []),
    ].join('\n'),
    exitCode,
  }
}

export async function memoryAuditHandler(options: MemoryAuditOptions): Promise<number> {
  try {
    const gitRoot = findCanonicalGitRoot(getCwd())
    const committed = gitRoot === null ? null : committedTeamMemPath(gitRoot)
    const dirs = auditDirsFor(getMemoryDirs(), committed !== null && existsSync(committed) ? committed : null)
    // The code a memory cites is looked for in the repository the audit runs in
    const audit = dirs.length === 0 ? null : await auditMemoryDirs(dirs, undefined, undefined, gitRoot === null ? undefined : codeContextOf(gitRoot))
    const { output, exitCode } = formatMemoryAudit(audit, getCwd(), options)
    // biome-ignore lint/suspicious/noConsole:: intentional console output
    console.log(output)
    return exitCode
  } catch (e) {
    // biome-ignore lint/suspicious/noConsole:: intentional console output
    console.error(`Memory audit failed: ${errorMessage(e)}`)
    return 2
  }
}
