#!/usr/bin/env bun
/**
 * Copy chosen sessions out of a transcript corpus into a config dir of their
 * own, so a census or a replay runs on exactly those sessions and nothing the
 * machine wrote since:
 *
 *   bun scripts/bench/tokens/corpus-slice.ts --from=~/.claudin --sessions=dbda1102,64b47fe7 --out=/tmp/x/corpus
 *   CLAUDIN_CONFIG_DIR=/tmp/x/corpus bun scripts/bench/tokens/session-census.ts --since=2026-12-07 --project=<slug>
 *
 * `--from` is a config dir (holding `projects/`) or an extracted archive of
 * one; a session is its id or an id prefix, unique across every project. Each
 * session goes with its directory (sub-agents, saved tool results), and every
 * file keeps its mtime: the census scripts choose files by mtime, so a plain
 * copy dated today would put every session in every window. The 12-19 round
 * built its corpus by hand this way; this is that step, made repeatable.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export type SliceArgs = { from: string; sessions: string[]; out: string }

export function parseSliceArgs(argv: readonly string[]): SliceArgs {
  const value = (name: string): string | undefined =>
    argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3)
  const from = value('from')
  const sessions = value('sessions')
  const out = value('out')
  if (!from || !sessions || !out) {
    throw new Error('usage: corpus-slice.ts --from=<config dir> --sessions=<id,id,…> --out=<dir>')
  }
  const home = (p: string) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)
  return {
    from: home(from),
    sessions: sessions.split(',').map(s => s.trim()).filter(Boolean),
    out: home(out),
  }
}

export type SlicedSession = { slug: string; session: string; withDir: boolean }

/** The sessions under `from/projects` that `wanted` names — each prefix must name exactly one. */
export function findSessions(from: string, wanted: readonly string[]): SlicedSession[] {
  const projects = join(from, 'projects')
  if (!existsSync(projects)) throw new Error(`no projects/ under ${from}`)
  const all: SlicedSession[] = []
  for (const slug of readdirSync(projects)) {
    const dir = join(projects, slug)
    if (!statSync(dir).isDirectory()) continue
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.jsonl') || entry.startsWith('._')) continue
      const session = entry.slice(0, -'.jsonl'.length)
      all.push({ slug, session, withDir: existsSync(join(dir, session)) })
    }
  }
  return wanted.map(prefix => {
    const matches = all.filter(s => s.session.startsWith(prefix))
    if (matches.length === 0) throw new Error(`no session starts with ${prefix}`)
    if (matches.length > 1) {
      throw new Error(`${prefix} names ${matches.length} sessions: ${matches.map(m => m.session).join(', ')}`)
    }
    return matches[0]!
  })
}

/** Copy each session, and its directory, keeping every mtime. */
export function slice({ from, sessions, out }: SliceArgs): SlicedSession[] {
  const found = findSessions(from, sessions)
  for (const { slug, session, withDir } of found) {
    const source = join(from, 'projects', slug)
    const target = join(out, 'projects', slug)
    mkdirSync(target, { recursive: true })
    cpSync(join(source, `${session}.jsonl`), join(target, `${session}.jsonl`), { preserveTimestamps: true })
    if (withDir) {
      cpSync(join(source, session), join(target, session), { recursive: true, preserveTimestamps: true })
    }
  }
  return found
}

if (import.meta.main) {
  const args = parseSliceArgs(process.argv.slice(2))
  for (const { slug, session, withDir } of slice(args)) {
    console.log(`${slug}/${session}${withDir ? ' (+ dir)' : ''}`)
  }
  console.log(`\nCLAUDIN_CONFIG_DIR=${args.out}`)
}
