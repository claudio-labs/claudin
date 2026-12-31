import { useCallback, useEffect } from 'react'
import type { Command } from 'src/commands/commands.js'
import { clearCommandsCache, getCommands } from 'src/commands/commands.js'
import { getOriginalCwd, getProjectRoot } from 'src/platform/bootstrap/state.js'
import { logError } from 'src/shared/log.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'

/**
 * Keep the commands list fresh when skill files change on disk (watcher), or
 * when the session moves to another directory: full cache clear + disk
 * re-scan, since skill content changed.
 */
export function useSkillsChange(
  onCommandsChange: (commands: Command[]) => void,
): void {
  const handleChange = useCallback(async () => {
    try {
      // Clear all command caches to ensure fresh load
      clearCommandsCache()
      const cwd = getOriginalCwd()
      const commands = await getCommands(cwd)
      // Moved meanwhile, the session has another load on the way.
      if (cwd === getOriginalCwd()) onCommandsChange(commands)
    } catch (error) {
      // Errors during reload are non-fatal - log and continue
      if (error instanceof Error) {
        logError(error)
      }
    }
  }, [onCommandsChange])

  useEffect(() => {
    // Resumed in its worktree, the session starts with the commands of the
    // directory claudin was started in.
    if (getOriginalCwd() !== getProjectRoot()) void handleChange()
    return skillChangeDetector.subscribe(handleChange)
  }, [handleChange])
}
