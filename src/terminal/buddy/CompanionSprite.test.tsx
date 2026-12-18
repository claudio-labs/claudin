// Characterization of the buddy companion as it renders today: the sprite's
// idle/excited frame sequence on its 500 ms tick, the speech bubble and its
// fade, the pet hearts, the one-line face on narrow terminals, the fullscreen
// floating bubble, and the columns the sprite reserves beside the prompt.
//
// Determinism:
// - The companion is stored in the in-memory test config and its bones are
//   derived from `userID`, pinned here to a seed that rolls an uncommon rabbit
//   (three distinct frames, a color other than the fade color). Every config
//   key touched is put back in `afterAll`.
// - Only the `setInterval` calls with the 500 ms tick and the `setTimeout`
//   with the 10 s bubble timeout are intercepted, so a test fires them itself;
//   every other timer (Ink's own) goes to the real scheduler. An intercepted
//   timer never reaches the real scheduler, so nothing it armed fires after the
//   file ends.
// - Fullscreen is decided by `getIsInteractive()` and CLAUDIN_NO_FLICKER;
//   both are pinned off and put back.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import figures from 'figures'
import * as React from 'react'

import { getIsInteractive, setIsInteractive } from 'src/platform/bootstrap/state.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import type { GlobalConfig } from 'src/platform/config/config.js'
import {
  lastFrame,
  type MountedHook,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { getCompanion } from 'src/terminal/buddy/companion.js'
import {
  CompanionFloatingBubble,
  CompanionSprite,
  companionReservedColumns,
  MIN_COLS_FOR_FULL_SPRITE,
} from 'src/terminal/buddy/CompanionSprite.js'
import { renderFace, renderSprite } from 'src/terminal/buddy/sprites.js'
import type { Companion } from 'src/terminal/buddy/types.js'
import { type AppState, AppStateProvider, getDefaultAppState, useSetAppState } from 'src/terminal/state/AppState.js'
import { getTheme, type Theme } from 'src/terminal/theme/theme.js'

const SEED = 'buddy-test-1'
const WIDE = 120
const NARROW = 80
const H = figures.heart
const PET_HEARTS = [`   ${H}    ${H}   `, `  ${H}  ${H}   ${H}  `, ` ${H}   ${H}  ${H}   `, `${H}  ${H}      ${H} `, '·    ·   ·  ']

// ── process-global state ────────────────────────────────────────────────────

type Touched = Pick<GlobalConfig, 'userID' | 'oauthAccount' | 'companion' | 'companionMuted'>
const TOUCHED = ['userID', 'oauthAccount', 'companion', 'companionMuted'] as const
let savedConfig: Partial<Touched> = {}
let savedFlicker: string | undefined
let savedInteractive = false
let savedLevel: typeof chalk.level

function setConfig(values: Partial<Touched>): void {
  const config = getGlobalConfig() as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete config[key]
    else config[key] = value
  }
}

beforeAll(() => {
  const config = getGlobalConfig() as unknown as Record<string, unknown>
  savedConfig = Object.fromEntries(TOUCHED.filter(k => k in config).map(k => [k, config[k]]))
  savedFlicker = process.env.CLAUDIN_NO_FLICKER
  savedInteractive = getIsInteractive()
  savedLevel = chalk.level
  chalk.level = 3
})

afterAll(() => {
  const config = getGlobalConfig() as unknown as Record<string, unknown>
  for (const key of TOUCHED) {
    if (key in savedConfig) config[key] = savedConfig[key]
    else delete config[key]
  }
  if (savedFlicker === undefined) delete process.env.CLAUDIN_NO_FLICKER
  else process.env.CLAUDIN_NO_FLICKER = savedFlicker
  setIsInteractive(savedInteractive)
  chalk.level = savedLevel
})

// ── timers ──────────────────────────────────────────────────────────────────

type FakeTimer = { kind: 'interval' | 'timeout'; fn: (...args: unknown[]) => void; args: unknown[]; ms: number; cleared: boolean }

const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
let fakes: FakeTimer[] = []

function fakeOr<T extends typeof setInterval | typeof setTimeout>(
  kind: FakeTimer['kind'],
  ms: number,
  real: T,
): T {
  return ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== ms) return (real as (...a: unknown[]) => unknown)(fn, delay, ...args)
    const fake: FakeTimer = { kind, fn, args, ms, cleared: false }
    fakes.push(fake)
    return fake
  }) as unknown as T
}

function clearOr<T extends typeof clearInterval | typeof clearTimeout>(real: T): T {
  return ((id: unknown) => {
    const fake = fakes.find(f => f === id)
    if (fake) fake.cleared = true
    else (real as (id: unknown) => void)(id)
  }) as unknown as T
}

const mounted: MountedHook[] = []

beforeEach(() => {
  fakes = []
  globalThis.setInterval = fakeOr('interval', 500, realSetInterval)
  globalThis.setTimeout = fakeOr('timeout', 10_000, realSetTimeout)
  globalThis.clearInterval = clearOr(realClearInterval)
  globalThis.clearTimeout = clearOr(realClearTimeout)
  setConfig({ userID: SEED, oauthAccount: undefined, companion: { name: 'Pip', personality: 'curious', hatchedAt: 0 }, companionMuted: undefined })
  process.env.CLAUDIN_NO_FLICKER = '0'
  setIsInteractive(false)
})

afterEach(async () => {
  while (mounted.length > 0) await mounted.pop()!.cleanup()
  for (const fake of fakes) fake.cleared = true
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
  globalThis.clearInterval = realClearInterval
  globalThis.clearTimeout = realClearTimeout
})

function live(kind: FakeTimer['kind'] = 'interval'): FakeTimer[] {
  return fakes.filter(f => f.kind === kind && !f.cleared)
}

/** Fire the one live 500 ms tick `n` times. */
function tick(n = 1): void {
  for (let i = 0; i < n; i++) {
    const running = live()
    expect(running.length).toBe(1)
    running[0]!.fn(...running[0]!.args)
  }
}

// ── rendering ───────────────────────────────────────────────────────────────

let setAppState: (updater: (prev: AppState) => AppState) => void = () => {}
function Setter() {
  setAppState = useSetAppState()
  return null
}

function state(overrides: Partial<AppState> = {}): AppState {
  return { ...getDefaultAppState(), ...overrides } as AppState
}

async function mount(node: React.ReactNode, overrides: Partial<AppState> = {}, columns = WIDE): Promise<MountedHook> {
  const m = await mountHook(
    <AppStateProvider initialState={state(overrides)}>
      <Setter />
      {node}
    </AppStateProvider>,
    { columns },
  )
  mounted.push(m)
  // Let the first commit's effects arm their timers.
  await Bun.sleep(20)
  return m
}

function rawFrame(m: MountedHook): string {
  const out = m.streams.getOutput()
  const end = out.lastIndexOf('\u001b[?2026l')
  const start = out.lastIndexOf('\u001b[?2026h', end)
  return start === -1 || end === -1 ? out : out.slice(start, end)
}

function rows(frame: string): string[] {
  return frame.split('\n').map(l => l.trim()).filter(l => l.length > 0)
}

async function frameWhere(m: MountedHook, predicate: (rows: string[]) => boolean, label: string): Promise<string[]> {
  await waitForCondition(() => predicate(rows(lastFrame(m.streams.getOutput()))), { timeoutMs: 3000, label })
  return rows(lastFrame(m.streams.getOutput()))
}

function companion(): Companion {
  const c = getCompanion()
  expect(c).toBeDefined()
  return c!
}

function spriteRows(frame: number, blink = false): string[] {
  const c = companion()
  return renderSprite(c, frame).map(l => (blink ? l.replaceAll(c.eye, '-') : l).trim())
}

const theme = getTheme('dark')
const sgr = (key: keyof Theme) => `\u001b[38;2;${(theme[key] as string).match(/\d+/g)!.join(';')}m`

// ── tests ───────────────────────────────────────────────────────────────────

describe('the seeded companion', () => {
  test('is an uncommon rabbit whose three frames differ', () => {
    const c = companion()
    expect(c.name).toBe('Pip')
    expect(c.species).toBe('rabbit')
    expect(c.rarity).toBe('uncommon')
    expect(new Set([0, 1, 2].map(f => spriteRows(f).join('\n'))).size).toBe(3)
  })
})

describe('companionReservedColumns', () => {
  test('a wide terminal reserves the sprite column plus its padding', () => {
    // max(12, width('Pip') + 2) + 2
    expect(companionReservedColumns(WIDE, false)).toBe(14)
  })

  test('speaking outside fullscreen adds the 36-column bubble', () => {
    expect(companionReservedColumns(WIDE, true)).toBe(50)
  })

  test('a long name widens the column', () => {
    setConfig({ companion: { name: 'Bartholomew Jr', personality: '', hatchedAt: 0 } })
    expect(companionReservedColumns(WIDE, false)).toBe(14 + 2 + 2)
  })

  test('below 100 columns nothing is reserved', () => {
    expect(MIN_COLS_FOR_FULL_SPRITE).toBe(100)
    expect(companionReservedColumns(99, true)).toBe(0)
    expect(companionReservedColumns(100, false)).toBe(14)
  })

  test('no companion or a muted one reserves nothing', () => {
    setConfig({ companionMuted: true })
    expect(companionReservedColumns(WIDE, true)).toBe(0)
    setConfig({ companionMuted: undefined, companion: undefined })
    expect(companionReservedColumns(WIDE, true)).toBe(0)
  })

  test('in fullscreen the bubble floats and reserves nothing extra', () => {
    process.env.CLAUDIN_NO_FLICKER = '1'
    setIsInteractive(true)
    expect(companionReservedColumns(WIDE, true)).toBe(14)
  })
})

describe('CompanionSprite — wide terminal, idle', () => {
  test('renders the rest frame with the name under it', async () => {
    const m = await mount(<CompanionSprite />)
    const out = await frameWhere(m, r => r.includes('Pip'), 'name row')
    expect(out).toEqual([...spriteRows(0), 'Pip'])
  })

  test('ticks every 500 ms', async () => {
    await mount(<CompanionSprite />)
    expect(live().map(f => f.ms)).toEqual([500])
  })

  test('the idle sequence: rest, fidget at tick 4, blink at tick 8, second fidget at tick 11', async () => {
    const m = await mount(<CompanionSprite />)
    await frameWhere(m, r => r.includes('Pip'), 'first frame')
    tick(4)
    expect(await frameWhere(m, r => r[0] === spriteRows(1)[0] && r.join() === [...spriteRows(1), 'Pip'].join(), 'fidget frame 1')).toEqual([...spriteRows(1), 'Pip'])
    tick(1)
    expect(await frameWhere(m, r => r.join() === [...spriteRows(0), 'Pip'].join(), 'back to rest')).toEqual([...spriteRows(0), 'Pip'])
    tick(3)
    expect(await frameWhere(m, r => r.join() === [...spriteRows(0, true), 'Pip'].join(), 'blink')).toEqual([...spriteRows(0, true), 'Pip'])
    tick(3)
    expect(await frameWhere(m, r => r.join() === [...spriteRows(2), 'Pip'].join(), 'fidget frame 2')).toEqual([...spriteRows(2), 'Pip'])
  })

  test('the sequence repeats every 15 ticks', async () => {
    const m = await mount(<CompanionSprite />)
    await frameWhere(m, r => r.includes('Pip'), 'first frame')
    tick(15 + 4)
    expect(await frameWhere(m, r => r.join() === [...spriteRows(1), 'Pip'].join(), 'fidget again')).toEqual([...spriteRows(1), 'Pip'])
  })

  test('focused, the name is drawn inverse; unfocused it is not', async () => {
    const plain = await mount(<CompanionSprite />)
    await frameWhere(plain, r => r.includes('Pip'), 'unfocused')
    expect(rawFrame(plain)).not.toContain('\u001b[7m')
    const focused = await mount(<CompanionSprite />, { footerSelection: 'companion' } as Partial<AppState>)
    await frameWhere(focused, r => r.includes('Pip'), 'focused')
    expect(rawFrame(focused)).toContain('\u001b[7m')
  })

  test('the sprite is drawn in its rarity color', async () => {
    const m = await mount(<CompanionSprite />)
    await frameWhere(m, r => r.includes('Pip'), 'first frame')
    expect(rawFrame(m)).toContain(sgr('success'))
  })

  test('no companion renders nothing', async () => {
    setConfig({ companion: undefined })
    const m = await mount(<CompanionSprite />)
    await Bun.sleep(20)
    expect(lastFrame(m.streams.getOutput()).trim()).toBe('')
  })

  test('a muted companion renders nothing', async () => {
    setConfig({ companionMuted: true })
    const m = await mount(<CompanionSprite />)
    await Bun.sleep(20)
    expect(lastFrame(m.streams.getOutput()).trim()).toBe('')
  })
})

describe('CompanionSprite — wide terminal, speaking', () => {
  test('the bubble sits left of the sprite with a ─ tail', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'hello there' })
    const out = await frameWhere(m, r => r.some(l => l.includes('hello there')), 'bubble')
    const textRow = out.find(l => l.includes('hello there'))!
    expect(textRow.startsWith('│ hello there')).toBe(true)
    // The bubble is bottom-aligned with the sprite column, the tail hangs off
    // its text row, and the sprite's upper rows stand alone above it.
    const sprite = spriteRows(0)
    expect(out.slice(0, 2)).toEqual(sprite.slice(0, 2))
    expect(out[2]).toBe(sprite[2])
    expect(out[3]).toBe(`╭${'─'.repeat(32)}╮  ${sprite[3]}`)
    expect(out[4]).toBe(`│ hello there${' '.repeat(20)}│─  ${sprite[4]}`)
    expect(out[5]).toBe(`╰${'─'.repeat(32)}╯     Pip`)
  })

  test('the bubble wraps its text at 30 columns', async () => {
    const reaction = 'the quick brown fox jumps over the lazy dog and keeps on running'
    const m = await mount(<CompanionSprite />, { companionReaction: reaction })
    const out = await frameWhere(m, r => r.some(l => l.includes('running')), 'wrapped bubble')
    const inside = out.filter(l => l.startsWith('│')).map(l => l.replace(/^│ /, '').replace(/ *│.*$/, ''))
    expect(inside).toEqual(['the quick brown fox jumps over', 'the lazy dog and keeps on', 'running'])
  })

  test('speaking, the sprite cycles every frame on each tick', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'hi' })
    await frameWhere(m, r => r.some(l => l.includes('hi')), 'bubble')
    tick(1)
    // frame 1's last body row is unique to it
    const marker = spriteRows(1).find(l => !spriteRows(0).includes(l) && !spriteRows(2).includes(l))!
    expect(marker).toBeDefined()
    await frameWhere(m, r => r.some(l => l.includes(marker)), 'excited frame 1')
  })

  test('the bubble border fades to the inactive color after 14 ticks', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'hi' })
    await frameWhere(m, r => r.some(l => l.includes('hi')), 'bubble')
    expect(rawFrame(m)).toContain(`${sgr('success')}╭`)
    tick(13)
    await Bun.sleep(30)
    expect(rawFrame(m)).not.toContain(`${sgr('inactive')}╭`)
    tick(1)
    await waitForCondition(() => rawFrame(m).includes(`${sgr('inactive')}╭`), { timeoutMs: 3000, label: 'faded border' })
  })

  test('the reaction is cleared from app state after 10 s', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'bye soon' })
    await frameWhere(m, r => r.some(l => l.includes('bye soon')), 'bubble')
    const timeouts = live('timeout')
    expect(timeouts.map(t => t.ms)).toEqual([10_000])
    timeouts[0]!.fn(...timeouts[0]!.args)
    const out = await frameWhere(m, r => !r.some(l => l.includes('bye soon')), 'bubble gone')
    expect(out[out.length - 1]).toBe('Pip')
  })

  test('the clear leaves app state alone when the reaction is already gone', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'bye soon' })
    await frameWhere(m, r => r.some(l => l.includes('bye soon')), 'bubble')
    const [timeout] = live('timeout')
    let seen: AppState | undefined
    const updater = timeout!.args[0] as (u: (prev: AppState) => AppState) => void
    expect(typeof updater).toBe('function')
    const cleared = state({ companionReaction: undefined })
    timeout!.fn((u: (prev: AppState) => AppState) => {
      seen = u(cleared)
    })
    expect(seen).toBe(cleared)
  })

  test('a new reaction re-arms the 10 s clear', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'one' })
    await frameWhere(m, r => r.some(l => l.includes('one')), 'first bubble')
    setAppState(prev => ({ ...prev, companionReaction: 'two' }))
    await frameWhere(m, r => r.some(l => l.includes('two')), 'second bubble')
    expect(fakes.filter(f => f.kind === 'timeout').map(f => f.cleared)).toEqual([true, false])
  })

  test('in fullscreen only the sprite renders; the bubble floats elsewhere', async () => {
    process.env.CLAUDIN_NO_FLICKER = '1'
    setIsInteractive(true)
    const m = await mount(<CompanionSprite />, { companionReaction: 'floating' })
    const out = await frameWhere(m, r => r.includes('Pip'), 'sprite')
    expect(out.some(l => l.includes('floating'))).toBe(false)
  })
})

describe('CompanionSprite — petting', () => {
  test('hearts float above the sprite, one row per tick, for 5 ticks', async () => {
    const m = await mount(<CompanionSprite />, { companionPetAt: 1 })
    let out = await frameWhere(m, r => r.includes('Pip'), 'petted sprite')
    expect(out[0]).toBe(PET_HEARTS[0]!.trim())
    for (let i = 1; i < 5; i++) {
      tick(1)
      out = await frameWhere(m, r => r[0] === PET_HEARTS[i]!.trim(), `heart row ${i}`)
    }
    tick(1)
    out = await frameWhere(m, r => !PET_HEARTS.some(h => r[0] === h.trim()), 'hearts gone')
    expect(out.length).toBe(spriteRows(0).length + 1)
  })

  test('a new pet restarts the hearts from the first row', async () => {
    const m = await mount(<CompanionSprite />, { companionPetAt: 1 })
    await frameWhere(m, r => r[0] === PET_HEARTS[0]!.trim(), 'first hearts')
    tick(6)
    await frameWhere(m, r => !PET_HEARTS.some(h => r[0] === h.trim()), 'hearts gone')
    setAppState(prev => ({ ...prev, companionPetAt: 2 }))
    await frameWhere(m, r => r[0] === PET_HEARTS[0]!.trim(), 'hearts again')
  })
})

describe('CompanionSprite — narrow terminal', () => {
  test('collapses to the face and the name on one row', async () => {
    const m = await mount(<CompanionSprite />, {}, NARROW)
    const out = await frameWhere(m, r => r.some(l => l.includes('Pip')), 'one-liner')
    expect(out).toEqual([`${renderFace(companion())} Pip`])
  })

  test('focused pads the name with a space each side', async () => {
    const m = await mount(<CompanionSprite />, { footerSelection: 'companion' } as Partial<AppState>, NARROW)
    const out = await frameWhere(m, r => r.some(l => l.includes('Pip')), 'one-liner')
    expect(out).toEqual([`${renderFace(companion())}  Pip`])
  })

  test('a reaction replaces the name, quoted', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'nice one' }, NARROW)
    const out = await frameWhere(m, r => r.some(l => l.includes('nice one')), 'quip')
    expect(out).toEqual([`${renderFace(companion())} "nice one"`])
  })

  test('a reaction past 24 characters is cut to 23 and an ellipsis', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'abcdefghijklmnopqrstuvwxyz' }, NARROW)
    const out = await frameWhere(m, r => r.some(l => l.includes('abc')), 'quip')
    expect(out).toEqual([`${renderFace(companion())} "abcdefghijklmnopqrstuvw…"`])
  })

  test('a reaction of exactly 24 characters is kept whole', async () => {
    const m = await mount(<CompanionSprite />, { companionReaction: 'abcdefghijklmnopqrstuvwx' }, NARROW)
    const out = await frameWhere(m, r => r.some(l => l.includes('abc')), 'quip')
    expect(out).toEqual([`${renderFace(companion())} "abcdefghijklmnopqrstuvwx"`])
  })

  test('petting puts a heart before the face', async () => {
    const m = await mount(<CompanionSprite />, { companionPetAt: 1 }, NARROW)
    const out = await frameWhere(m, r => r.some(l => l.includes('Pip')), 'one-liner')
    expect(out).toEqual([`${H} ${renderFace(companion())} Pip`])
  })
})

describe('CompanionFloatingBubble', () => {
  test('renders nothing without a reaction, and arms no tick', async () => {
    const m = await mount(<CompanionFloatingBubble />)
    await Bun.sleep(20)
    expect(lastFrame(m.streams.getOutput()).trim()).toBe('')
    expect(fakes.filter(f => f.kind === 'interval')).toEqual([])
  })

  test('renders the bubble with a ╲ tail under it', async () => {
    const m = await mount(<CompanionFloatingBubble />, { companionReaction: 'floating words' })
    const out = await frameWhere(m, r => r.some(l => l.includes('floating words')), 'bubble')
    expect(out[0]!.startsWith('╭')).toBe(true)
    expect(out.slice(-2)).toEqual(['╲', '╲'])
  })

  test('fades after 14 ticks of 500 ms', async () => {
    const m = await mount(<CompanionFloatingBubble />, { companionReaction: 'hi' })
    await frameWhere(m, r => r.some(l => l.includes('hi')), 'bubble')
    expect(live().map(f => f.ms)).toEqual([500])
    expect(rawFrame(m)).toContain(`${sgr('success')}╭`)
    tick(13)
    await Bun.sleep(30)
    expect(rawFrame(m)).not.toContain(`${sgr('inactive')}╭`)
    tick(1)
    await waitForCondition(() => rawFrame(m).includes(`${sgr('inactive')}╭`), { timeoutMs: 3000, label: 'faded border' })
  })

  test('a new reaction starts the fade count over', async () => {
    const m = await mount(<CompanionFloatingBubble />, { companionReaction: 'one' })
    await frameWhere(m, r => r.some(l => l.includes('one')), 'bubble')
    tick(14)
    await waitForCondition(() => rawFrame(m).includes(`${sgr('inactive')}╭`), { timeoutMs: 3000, label: 'faded' })
    setAppState(prev => ({ ...prev, companionReaction: 'two' }))
    await frameWhere(m, r => r.some(l => l.includes('two')), 'second bubble')
    await waitForCondition(() => rawFrame(m).includes(`${sgr('success')}╭`), { timeoutMs: 3000, label: 'fresh border' })
  })

  test('a muted companion renders nothing', async () => {
    setConfig({ companionMuted: true })
    const m = await mount(<CompanionFloatingBubble />, { companionReaction: 'hi' })
    await Bun.sleep(20)
    expect(lastFrame(m.streams.getOutput()).trim()).toBe('')
  })

  test('the tick stops when the bubble unmounts', async () => {
    const m = await mount(<CompanionFloatingBubble />, { companionReaction: 'hi' })
    expect(live().length).toBe(1)
    await mounted.pop()!.cleanup()
    expect(live()).toEqual([])
    void m
  })
})

// RED until the companion honors `prefersReducedMotion`. The controls are the
// idle-sequence test and the floating bubble's 'fades after 14 ticks' above.
// The 10 s bubble-clear timeout is not motion and is left alone here.
describe('with reduced motion', () => {
  function reducedState(overrides: Partial<AppState> = {}): Partial<AppState> {
    const base = getDefaultAppState()
    return { ...overrides, settings: { ...base.settings, prefersReducedMotion: true } } as Partial<AppState>
  }

  /** Fire whatever 500 ms tick is live, `n` times; none live is fine. */
  async function fireTicks(n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      for (const fake of live()) fake.fn(...fake.args)
      await Bun.sleep(5)
    }
    await Bun.sleep(40)
  }

  test('the sprite holds its rest frame through the fidget and the blink', async () => {
    const m = await mount(<CompanionSprite />, reducedState())
    const rest = [...spriteRows(0), 'Pip']
    expect(await frameWhere(m, r => r.includes('Pip'), 'first frame')).toEqual(rest)
    await fireTicks(4)
    expect(rows(lastFrame(m.streams.getOutput()))).toEqual(rest)
    await fireTicks(4)
    expect(rows(lastFrame(m.streams.getOutput()))).toEqual(rest)
  })

  test('the floating bubble does not fade with the ticks', async () => {
    const m = await mount(<CompanionFloatingBubble />, reducedState({ companionReaction: 'hi' }))
    await frameWhere(m, r => r.some(l => l.includes('hi')), 'bubble')
    await fireTicks(14)
    const faded = rawFrame(m).includes(`${sgr('inactive')}╭`)
    expect(faded).toBe(false)
  })
})
