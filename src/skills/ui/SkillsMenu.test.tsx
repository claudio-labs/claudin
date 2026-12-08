/**
 * Text pin of the /skills dialog: the group header that names where each
 * source's skills live, and the empty-state hint. A later change makes skills
 * load from other harnesses' dirs too, and both strings are what it edits.
 *
 * Mounted on a real Ink root over throwaway streams (`mountHook`): the
 * Dialog's keybinding takes stdin into raw mode, which `renderToString` would
 * do to the process stdin. `CLAUDIN_CONFIG_DIR` is cleared for the run so the user group resolves to
 * the default `~/.claudin`, and restored after.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import * as React from 'react'

import type { Command } from 'src/commands/commands.js'
import { SkillsMenu } from 'src/skills/ui/SkillsMenu.js'
import {
  lastFrame,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'

let savedConfigDir: string | undefined
beforeAll(() => {
  savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
  delete process.env.CLAUDIN_CONFIG_DIR
})
afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
})

function skill(
  name: string,
  source: string,
  loadedFrom: string = 'skills',
): Command {
  return {
    type: 'prompt',
    name,
    description: `${name} description`,
    source,
    loadedFrom,
    progressMessage: 'running',
    contentLength: 10,
    getPromptForCommand: async () => [],
  } as unknown as Command
}

async function render(commands: Command[]): Promise<string> {
  const mounted = await mountHook(
    <SkillsMenu onExit={() => {}} commands={commands} />,
    { columns: 120 },
  )
  try {
    await waitForCondition(
      () => lastFrame(mounted.streams.getOutput()).includes('Skills'),
      { label: 'the Skills dialog frame' },
    )
    return lastFrame(mounted.streams.getOutput())
  } finally {
    await mounted.cleanup()
  }
}

function flatten(out: string): string {
  return out.replace(/\s+/g, ' ').trim()
}

describe('SkillsMenu text', () => {
  test('empty state tells where to create skills', async () => {
    const out = flatten(await render([]))

    expect(out).toContain('No skills found')
    expect(out).toContain('Create skills in .claudin/skills/ or ~/.claudin/skills/')
  })

  test('each group header names the source and its skills dir', async () => {
    const out = flatten(
      await render([
        skill('beta', 'projectSettings'),
        skill('alpha', 'projectSettings'),
        skill('mine', 'userSettings'),
      ]),
    )

    expect(out).toContain('3 skills')
    expect(out).toContain('Project skills (.claudin/skills)')
    expect(out).toContain('User skills (~/.claudin/skills)')
    // Project before user, names sorted inside a group.
    const project = out.indexOf('Project skills')
    const alpha = out.indexOf('alpha')
    const beta = out.indexOf('beta')
    const user = out.indexOf('User skills')
    expect(project).toBeLessThan(alpha)
    expect(alpha).toBeLessThan(beta)
    expect(beta).toBeLessThan(user)
    expect(out).toContain('description tokens')
  })

  test('a group holding a legacy command also names the commands dir', async () => {
    const out = flatten(
      await render([
        skill('s', 'projectSettings'),
        skill('c', 'projectSettings', 'commands_DEPRECATED'),
      ]),
    )

    expect(out).toContain('Project skills (.claudin/skills, .claudin/commands)')
  })

  test('a skill read from another agent names that agent, and its group says so', async () => {
    const foreign = { ...skill('hello', 'projectSettings'), foreignAgent: 'claude' } as Command
    const out = flatten(await render([skill('mine', 'projectSettings'), foreign]))

    expect(out).toContain("Project skills (.claudin/skills, other agents' folders)")
    expect(out).toMatch(/hello · Claude Code · ~?\d+ description tokens/)
    expect(out).not.toMatch(/mine · Claude Code/)
  })

  test('the empty state says other agents\' skill folders are read too', async () => {
    const out = flatten(await render([]))

    expect(out).toContain(
      "other agents' project skill folders (.claude/skills/, .agents/skills/…) are read too",
    )
  })
})
