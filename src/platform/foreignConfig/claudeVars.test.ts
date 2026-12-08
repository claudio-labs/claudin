import { describe, expect, test } from 'bun:test'

import {
  claudeHookEnv,
  claudeCodeVars,
  isClaudeHook,
  markClaudeHooks,
  translateClaudeSkillVars,
} from 'src/platform/foreignConfig/claudeVars.js'
import { speaksClaudeVars } from 'src/platform/foreignConfig/inPlace.js'
import type { HookCommand, HooksSettings } from 'src/platform/settings/types.js'

const { skillDir, sessionId, projectDir } = claudeCodeVars

describe('speaksClaudeVars', () => {
  test('is true for Claude Code and openclaude files only', () => {
    expect(speaksClaudeVars('claude')).toBe(true)
    expect(speaksClaudeVars('openclaude')).toBe(true)
    expect(speaksClaudeVars('opencode')).toBe(false)
    expect(speaksClaudeVars(undefined)).toBe(false)
  })
})

describe('translateClaudeSkillVars', () => {
  test('rewrites every skill-dir and session-id reference to our names', () => {
    const body = `run \${${skillDir}}/a.sh \${${skillDir}}/b.sh for \${${sessionId}}`
    expect(translateClaudeSkillVars(body)).toBe(
      'run ${CLAUDIN_SKILL_DIR}/a.sh ${CLAUDIN_SKILL_DIR}/b.sh for ${CLAUDIN_SESSION_ID}',
    )
  })

  test('leaves our own names and bare words alone', () => {
    const body = `\${CLAUDIN_SKILL_DIR} and ${skillDir} without braces`
    expect(translateClaudeSkillVars(body)).toBe(body)
  })
})

describe('Claude Code hooks', () => {
  test('marks every hook of every event, and nothing else', () => {
    const a: HookCommand = { type: 'command', command: 'a' }
    const b: HookCommand = { type: 'command', command: 'b' }
    const other: HookCommand = { type: 'command', command: 'other' }
    const hooks: HooksSettings = {
      PreToolUse: [{ matcher: 'Bash', hooks: [a] }],
      PostToolUse: [{ hooks: [b] }],
    }

    expect(markClaudeHooks(hooks)).toBe(hooks)
    expect(isClaudeHook(a)).toBe(true)
    expect(isClaudeHook(b)).toBe(true)
    expect(isClaudeHook(other)).toBe(false)
  })

  test('run with the project directory under its Claude Code name', () => {
    expect(claudeHookEnv('/repo')).toEqual({ [projectDir]: '/repo' })
  })
})
