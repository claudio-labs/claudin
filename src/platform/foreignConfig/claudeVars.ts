/**
 * The Claude Code variable names, for Claude Code's own files read in place.
 *
 * Every `CLAUDE_*` variable became `CLAUDIN_*` with no dual read
 * (`scripts/migrations/env-rename-map.json`), and `envNaming.test.ts` keeps
 * the old spellings out of `src/`. A skill or hook written for Claude Code
 * still names them, so a file read from `.claude/` (or openclaude's
 * `.openclaude/`) gets them back: its skill body is rewritten to our names,
 * and its hooks run with `CLAUDE_PROJECT_DIR` beside `CLAUDIN_PROJECT_DIR`.
 * Nothing else sees them. This file is the test's one exemption, bucket E.
 */
import type { Origin } from 'src/platform/foreignConfig/inPlace.js'
import type { HookCommand, HooksSettings } from 'src/platform/settings/types.js'

/** Callers and tests name them through this, so the spellings stay here. */
export const claudeCodeVars = {
  skillDir: 'CLAUDE_SKILL_DIR',
  sessionId: 'CLAUDE_SESSION_ID',
  projectDir: 'CLAUDE_PROJECT_DIR',
} as const

/** Whether files from this origin were written against Claude Code's names. */
export function speaksClaudeVars(origin: Origin): boolean {
  return origin === 'claude' || origin === 'openclaude'
}

/**
 * Rewrites `${CLAUDE_SKILL_DIR}` and `${CLAUDE_SESSION_ID}` to our names, which
 * the skill loader substitutes when the skill runs.
 */
export function translateClaudeSkillVars(markdown: string): string {
  return markdown
    .replaceAll(`\${${claudeCodeVars.skillDir}}`, '${CLAUDIN_SKILL_DIR}')
    .replaceAll(`\${${claudeCodeVars.sessionId}}`, '${CLAUDIN_SESSION_ID}')
}

const claudeHooks = new WeakSet<object>()

/** Marks every hook in `hooks` as written for Claude Code, and returns it. */
export function markClaudeHooks<T extends HooksSettings>(hooks: T): T {
  for (const matchers of Object.values(hooks)) {
    for (const matcher of matchers ?? []) {
      for (const hook of matcher.hooks) claudeHooks.add(hook)
    }
  }
  return hooks
}

export function isClaudeHook(hook: HookCommand): boolean {
  return claudeHooks.has(hook)
}

/** The extra environment a hook written for Claude Code runs with. */
export function claudeHookEnv(projectDir: string): Record<string, string> {
  return { [claudeCodeVars.projectDir]: projectDir }
}
