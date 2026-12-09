import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'

/**
 * A throwaway git repository at `dir`. Git makes the project walk stop at it,
 * as it stops at a real checkout. Its `.gitignore` already covers
 * `.claudin/settings.local.json`, so a test that saves a harness never makes
 * `updateSettingsForSource` append to the developer's global gitignore.
 */
export function makeGitProject(dir: string): string {
  mkdirSync(dir, { recursive: true })
  Bun.spawnSync(['git', 'init', '-q', dir])
  writeFileSync(join(dir, '.gitignore'), '.claudin/settings.local.json\n')
  return dir
}
