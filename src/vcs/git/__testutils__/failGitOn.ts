import { writeFileSync } from 'fs'
import { join } from 'path'
import { gitExe } from 'src/vcs/git/git.js'

/**
 * Makes every git command with `word` in its arguments fail, and leaves the
 * others alone, until the returned function runs. `dir` holds the stand-in: a
 * repo's `.git`, where it is not a new file.
 */
export function failGitOn(word: string, dir: string): () => void {
  const real = gitExe()
  const standIn = join(dir, 'git-that-fails')
  writeFileSync(standIn, `#!/bin/sh\ncase "$*" in *${word}*) exit 128;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 })
  gitExe.cache.set(undefined, standIn)
  return () => void gitExe.cache.set(undefined, real)
}
