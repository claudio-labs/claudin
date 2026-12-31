/**
 * Random commands, the same ones at every run, and the real shells to run them
 * in: for the suites that hold what the code reads in a command against what
 * zsh and bash do with it.
 */
import { spawnSync } from 'child_process'

/** Each shell, without the user's own startup files. */
export const SHELLS = [['zsh', '-f'], ['bash', '--norc']] as const

export function hasShell(name: string): boolean {
  return spawnSync(name, ['-c', 'true']).status === 0
}

/** `command` in a subshell of its own, where a syntax error or an `exit` ends. */
export function inSubshell(command: string): string {
  return `(eval '${command.replaceAll("'", `'"'"'`)}')`
}

/** mulberry32 from a seed, and the draws a suite builds its commands with. */
export function seededDraws(seed: number) {
  const random = (): number => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
  /** One to `most` of what `make` makes. */
  const times = <T,>(most: number, make: () => T): T[] =>
    Array.from({ length: 1 + Math.floor(random() * most) }, make)
  return { random, pick, times }
}
