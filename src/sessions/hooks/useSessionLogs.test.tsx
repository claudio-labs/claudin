import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { type SessionLogs, useSessionLogs } from 'src/sessions/hooks/useSessionLogs.js'
import { getProjectDir, INITIAL_ENRICH_COUNT } from 'src/sessions/sessionStorage.js'

const TOTAL = INITIAL_ENRICH_COUNT + 20
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const savedCwd = getOriginalCwd()
const forgetProjectDirs = (): void => {
  ;(getProjectDir as unknown as { cache: { clear: () => void } }).cache.clear()
}

let dir: string
let paths: string[]

function addSession(index: number, title: string): void {
  const sessionId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const path = join(getProjectDir(dir), `${sessionId}.jsonl`)
  writeFileSync(path, `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId })}\n`)
  const when = new Date(Date.UTC(2026, 0, 1) - index * 60_000)
  utimesSync(path, when, when)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-logs-'))
  paths = [dir]
  process.env.CLAUDIN_CONFIG_DIR = dir
  forgetProjectDirs()
  setOriginalCwd(dir)
  mkdirSync(getProjectDir(dir), { recursive: true })
  for (let i = 0; i < TOTAL; i++) addSession(i, `session ${i}`)
})

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  forgetProjectDirs()
  setOriginalCwd(savedCwd)
  rmSync(dir, { recursive: true, force: true })
})

async function mount() {
  let latest!: SessionLogs
  function Probe(): null {
    latest = useSessionLogs(paths)
    return null
  }
  const { cleanup } = await mountHook(<Probe />)
  await waitForCondition(() => !latest.loading, { label: 'the first load' })
  return { get: () => latest, cleanup }
}

const titles = (logs: SessionLogs): (string | undefined)[] => logs.logs.map(log => log.customTitle)

test('lists the newest sessions first, and the rest when asked', async () => {
  const { get, cleanup } = await mount()
  try {
    expect(get().logs).toHaveLength(INITIAL_ENRICH_COUNT)
    // Two at once: the second starts where the first stopped.
    get().loadMore(5)
    get().loadMore(Number.POSITIVE_INFINITY)
    await waitForCondition(() => get().logs.length >= TOTAL, { label: 'every session' })
    expect(titles(get())).toEqual(Array.from({ length: TOTAL }, (_, i) => `session ${i}`))
  } finally {
    await cleanup()
  }
})

test('a reload keeps as many sessions listed as there were', async () => {
  const { get, cleanup } = await mount()
  try {
    get().loadMore(Number.POSITIVE_INFINITY)
    await waitForCondition(() => get().logs.length === TOTAL, { label: 'every session' })
    addSession(TOTAL - 1, 'renamed')
    get().reload()
    await waitForCondition(() => titles(get()).includes('renamed'), { label: 'the renamed session' })
    expect(get().logs).toHaveLength(TOTAL)
  } finally {
    await cleanup()
  }
})
