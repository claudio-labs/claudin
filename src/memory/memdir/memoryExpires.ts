/**
 * The frontmatter keys that date or retire a memory, all optional:
 *
 * - `expires: YYYY-MM-DD`, the last day it is known to hold, for a fact with a
 *   natural end (a freeze, a deadline, a temporary workaround, a rotation).
 *   Past it, the memory is surfaced for review and never deleted by code:
 *   whether it still holds is a judgment.
 * - `obsolete: <why>` (obsoleteReason), and `verified: YYYY-MM-DD`
 *   (verifiedOf), below.
 *
 * `expires:` has two readers, both through validExpires: a whole file's
 * content (expiresOf — the Read note in memoryAge.ts, and the audit behind
 * `claudin memory audit` and /memory tidy), and the scan header (memoryScan.ts
 * — the dream digest and the /memory browser).
 */
import { parseFrontmatter } from 'src/shared/frontmatterParser.js'

const EXPIRES_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export type Expires =
  | { kind: 'none' }
  | { kind: 'date'; date: string }
  | { kind: 'invalid'; raw: string }

const pad = (n: number): string => String(n).padStart(2, '0')

/**
 * What a frontmatter `expires` value says. A YAML backend may hand an
 * unquoted date over as a Date rather than a string, so both are read; a
 * string must be a real calendar day (`2026-02-30` is not).
 */
export function parseExpires(value: unknown): Expires {
  if (value === undefined || value === null || String(value).trim() === '') return { kind: 'none' }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? { kind: 'invalid', raw: String(value) }
      : { kind: 'date', date: value.toISOString().slice(0, 10) }
  }
  const raw = String(value).trim()
  const match = EXPIRES_DATE_RE.exec(raw)
  if (!match) return { kind: 'invalid', raw }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const parsed = new Date(Date.UTC(year, month - 1, day))
  const real = parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
  return real ? { kind: 'date', date: raw } : { kind: 'invalid', raw }
}

/** A frontmatter `expires` value as its date when it is a valid one, else null. */
export function validExpires(value: unknown): string | null {
  const expires = parseExpires(value)
  return expires.kind === 'date' ? expires.date : null
}

/** The valid `expires` date of a memory file's content, or null. */
export function expiresOf(content: string): string | null {
  return validExpires(parseFrontmatter(content).frontmatter.expires)
}

/** Today as the calendar day an `expires:` date is compared with, in local time. */
export function localDay(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** Whether `date` (YYYY-MM-DD) is past: the memory held through that day, not after it. */
export function isExpired(date: string, today: string): boolean {
  return date < today
}

/**
 * `obsolete: <why>` — an optional frontmatter key of any memory: it no
 * longer holds, and why. Anyone marks it — the user, a session that read it,
 * a dream. A dream deletes a marked team or private memory (forkToolGate.ts
 * lets a private one go with no survivor once the mark is on disk); a global
 * one stays for the user, since one project's run never prunes the global
 * dir. The reason, trimmed, or null when the key is absent or says nothing.
 */
export function obsoleteReason(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** The `obsolete:` reason of a memory file's content, or null. */
export function obsoleteOf(content: string): string | null {
  return obsoleteReason(parseFrontmatter(content).frontmatter.obsolete)
}

/**
 * `verified: YYYY-MM-DD` — the day someone, usually a dream, checked the
 * memory against the code and kept it as it is. The checks that need a
 * judgment skip it until what it cites changes after that day: the drift
 * note and finding, a cross-project candidate, code changed since the
 * memory (memoryHygiene.ts, dreamDigest.ts). Without it they came back every
 * run, and a memory that records a removal on purpose was flagged for good.
 * Written as `expires:` is.
 */
export function verifiedOf(content: string): string | null {
  return validExpires(parseFrontmatter(content).frontmatter.verified)
}

/** The end of a `verified:` day, in seconds, as git timestamps are: what changed after it is new. */
export function verifiedAt(date: string): number {
  return new Date(`${date}T23:59:59`).getTime() / 1000
}
