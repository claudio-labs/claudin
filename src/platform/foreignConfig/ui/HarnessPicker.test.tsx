/**
 * The harness picker on a real Ink root over throwaway streams, with real
 * keypresses: what each row says, at several widths, and what Enter and Esc
 * report.
 */
import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import stripAnsi from 'strip-ansi'

import type { ProjectHarness } from 'src/platform/foreignConfig/harnesses.js'
import {
  HarnessPicker,
  type HarnessPickerProps,
  harnessOptions,
} from 'src/platform/foreignConfig/ui/HarnessPicker.js'
import type { Harness } from 'src/platform/import/types.js'
import {
  lastFrame,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const cwd = '/repo'
const counts = { rules: 0, skills: 0, commands: 0, agents: 0, hooks: 0, instructions: 0 }

const claude: ProjectHarness = {
  id: 'claude',
  label: 'Claude Code',
  instructionFile: '/repo/CLAUDE.md',
  counts: { ...counts, rules: 6, skills: 4, agents: 3 },
  tokens: 5800,
  instructionTokens: 900,
}
const gemini: ProjectHarness = {
  id: 'gemini',
  label: 'Gemini CLI',
  instructionFile: '/repo/GEMINI.md',
  counts: { ...counts, commands: 5 },
  tokens: 1200,
  instructionTokens: 300,
}

const base = { cwd, harnesses: [claude, gemini], allTokens: 7000 }

function flatten(out: string): string {
  return stripAnsi(out).replace(/\s+/g, ' ').trim()
}

async function mount(
  props: Partial<HarnessPickerProps> & { onChoose?: (h: Harness) => void; onCancel?: () => void },
  columns = 120,
) {
  const mounted = await mountHook(
    <AppStateProvider>
      <KeybindingSetup>
        <HarnessPicker
          {...base}
          onChoose={() => {}}
          onCancel={() => {}}
          {...props}
        />
      </KeybindingSetup>
    </AppStateProvider>,
    { columns },
  )
  await waitForCondition(
    () => lastFrame(mounted.streams.getOutput()).includes('Gemini CLI'),
    { label: 'the harness picker frame' },
  )
  return mounted
}

describe('harnessOptions', () => {
  test('one row per agent, then All and None, each with what it costs', () => {
    expect(harnessOptions(base)).toEqual([
      {
        label: 'Claude Code',
        value: 'claude',
        description: 'CLAUDE.md · 6 rules · 4 skills · 3 agents · ~5.8k tokens',
      },
      { label: 'Gemini CLI', value: 'gemini', description: 'GEMINI.md · 5 commands · ~1.2k tokens' },
      { label: 'All', value: 'all', description: 'every agent, as now · ~7k tokens' },
      {
        label: 'None',
        value: 'none',
        description: "only Claudin's own: .claudin/, AGENTS.md or CLAUDE.md, .agents/skills",
      },
    ])
  })

  test('marks the current choice, and All is no longer "as now"', () => {
    const options = harnessOptions({ ...base, current: 'gemini' })
    expect(options.map(option => option.label)).toEqual([
      'Claude Code',
      'Gemini CLI (current)',
      'All',
      'None',
    ])
    expect(options[2]!.description).toBe('every agent · ~7k tokens')
    expect(harnessOptions({ ...base, current: 'none' })[3]!.label).toBe('None (current)')
  })
})

describe('HarnessPicker', () => {
  test.each([120, 80, 60])('each row reads whole at %i columns', async columns => {
    const mounted = await mount({}, columns)
    try {
      const frame = flatten(lastFrame(mounted.streams.getOutput()))
      expect(frame).toContain('This project has config for 2 agents')
      expect(frame).toContain('Claude Code')
      expect(frame).toContain('~5.8k tokens')
      expect(frame).toContain('Gemini CLI')
      expect(frame).toContain('All')
      expect(frame).toContain('None')
      expect(frame).toContain('/harness changes it')
      expect(frame).toContain('Enter to choose · Esc to cancel')
    } finally {
      await mounted.cleanup()
    }
  })

  test('the footer says what Esc does', async () => {
    const mounted = await mount({ cancelLabel: 'decide later' })
    try {
      expect(flatten(lastFrame(mounted.streams.getOutput()))).toContain(
        'Enter to choose · Esc to decide later',
      )
    } finally {
      await mounted.cleanup()
    }
  })

  test('names the agent when there is only one', async () => {
    const mounted = await mountHook(
      <AppStateProvider>
        <KeybindingSetup>
          <HarnessPicker {...base} harnesses={[claude]} onChoose={() => {}} onCancel={() => {}} />
        </KeybindingSetup>
      </AppStateProvider>,
    )
    try {
      await waitForCondition(() =>
        lastFrame(mounted.streams.getOutput()).includes('config for Claude Code'),
      )
    } finally {
      await mounted.cleanup()
    }
  })

  test('with four agents, every row is shown, None included', async () => {
    const more = (id: 'opencode' | 'cursor', label: string): ProjectHarness => ({
      ...gemini,
      id,
      label,
      instructionFile: null,
    })
    const mounted = await mount({
      harnesses: [claude, gemini, more('opencode', 'opencode'), more('cursor', 'Cursor')],
    })
    try {
      const frame = flatten(lastFrame(mounted.streams.getOutput()))
      expect(frame).toContain('This project has config for 4 agents')
      expect(frame).toContain('6. None')
    } finally {
      await mounted.cleanup()
    }
  })

  test('Enter picks the focused row: the first agent', async () => {
    const chosen: Harness[] = []
    const mounted = await mount({ onChoose: h => chosen.push(h) })
    try {
      mounted.streams.stdin.write('\r')
      await waitForCondition(() => chosen.length > 0)
      expect(chosen).toEqual(['claude'])
    } finally {
      await mounted.cleanup()
    }
  })

  test('moving down picks the next one', async () => {
    const chosen: Harness[] = []
    const mounted = await mount({ onChoose: h => chosen.push(h) })
    try {
      mounted.streams.stdin.write('j')
      await waitForCondition(() =>
        /❯\s*2\. Gemini CLI/.test(stripAnsi(lastFrame(mounted.streams.getOutput()))),
      )
      mounted.streams.stdin.write('\r')
      await waitForCondition(() => chosen.length > 0)
      expect(chosen).toEqual(['gemini'])
    } finally {
      await mounted.cleanup()
    }
  })

  test('opens on the current choice', async () => {
    const chosen: Harness[] = []
    const mounted = await mount({ current: 'none', onChoose: h => chosen.push(h) })
    try {
      mounted.streams.stdin.write('\r')
      await waitForCondition(() => chosen.length > 0)
      expect(chosen).toEqual(['none'])
    } finally {
      await mounted.cleanup()
    }
  })

  test('Esc cancels without a choice', async () => {
    let cancelled = 0
    const chosen: Harness[] = []
    const mounted = await mount({ onChoose: h => chosen.push(h), onCancel: () => (cancelled += 1) })
    try {
      mounted.streams.stdin.write('\x1b')
      await waitForCondition(() => cancelled > 0)
      expect(chosen).toEqual([])
    } finally {
      await mounted.cleanup()
    }
  })
})
