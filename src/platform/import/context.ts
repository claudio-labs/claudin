/**
 * The context every adapter reads through: the real home, cwd and config
 * home, unless a caller (a test, or the in-place reader at another directory)
 * overrides them.
 */
import { homedir } from 'os'

import type { CollectContext } from 'src/platform/import/types.js'
import { getClaudinConfigHomeDir } from 'src/shared/envUtils.js'
import { getCwd } from 'src/shared/fs/cwd.js'

export function createCollectContext(
  overrides: Partial<CollectContext> = {},
): CollectContext {
  return {
    homeDir: homedir(),
    cwd: getCwd(),
    claudinHomeDir: getClaudinConfigHomeDir(),
    env: process.env,
    ...overrides,
  }
}
