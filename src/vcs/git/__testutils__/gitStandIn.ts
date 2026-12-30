import { writeFileSync } from 'fs'
import { join } from 'path'
import { gitExe } from 'src/vcs/git/git.js'

/**
 * Runs `action`, a line of shell, before every git command that has `word` in
 * its arguments, until the returned function runs. `dir` holds the stand-in: a
 * repo's `.git`, where it is not a new file.
 */
function beforeGit(action: string, word: string, dir: string): () => void {
  const real = gitExe()
  const standIn = join(dir, 'git-stand-in')
  writeFileSync(standIn, `#!/bin/sh\ncase "$*" in *${word}*) ${action};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 })
  gitExe.cache.set(undefined, standIn)
  return () => void gitExe.cache.set(undefined, real)
}

export const failGitOn = (word: string, dir: string): (() => void) => beforeGit('exit 128', word, dir)

export const slowGitOn = (word: string, dir: string): (() => void) => beforeGit('sleep 1', word, dir)
