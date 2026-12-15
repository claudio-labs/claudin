// Cover for imageProcessor.ts (the sharp loader), written before it moved here
// from tools/FileReadTool/. Pins which image function each runtime gets: the native
// image-processor-napi in a bundled binary (and the fallback when that package
// is the build's stub or absent), the bare `sharp` import everywhere else, and
// — when that import fails or resolves to the build stub — the sharp vendored
// beside process.execPath (realpath-resolved first, so the npm bin symlink
// finds it). Also that each loader memoizes what it found, that the vendored
// probe runs once per process even when it found nothing, and the error a
// runtime with no processor gets.
//
// The module keeps all of that in module-level variables with no reset, and
// the interesting branches need `sharp` itself to fail. Both rule out testing
// them in this process: only the run's first caller reaches the loader, and a
// `mock.module('sharp')` would hand every other image suite the stub. So each
// scenario runs in a `bun test` process of its own
// (`__testutils__/imageProcessorScenario.ts`) and reports back as JSON. Bun's
// coverage does not count the lines a child runs: the scenarios are the proof
// for those branches, not the percentage. A `?t=` cache-busting import is no
// substitute either — the coverage report keeps only the last instance it
// loaded of a file, so it would overwrite what the rest of the run measured.
//
// In this process: the error class, and the loaders on the real sharp, written
// to pass whichever earlier caller filled the cache.
//
// Not observable, so not pinned: getImageCreator's memo. A re-run returns the
// very function the memo holds (the module cache keeps `sharp`, the vendored
// probe keeps its own), and the creator asks nothing else on the way — unlike
// getImageProcessor, whose memo shows in the isInBundledMode calls it skips.
// A mock of `sharp` that throws is also only ever imported once per scenario:
// Bun hands out an empty module on the second import, which this loader would
// take for a sharp with no default export.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import sharp from 'sharp'

import {
  getImageCreator,
  getImageProcessor,
  ImageProcessorUnavailableError,
} from 'src/terminal/image/imageProcessor.js'
import {
  SCENARIO_ENV,
  SCENARIO_OUT_ENV,
  type Scenario,
  type ScenarioResult,
  type StepOutcome,
} from 'src/terminal/image/__testutils__/imageProcessorScenario.js'

// Both derived from this file's place, so a move that takes the suite and its
// __testutils__ along needs no edit here. The child runs from the directory
// holding bunfig.toml, which is what loads the test preload.
const DRIVER = join(import.meta.dir, '__testutils__', 'imageProcessorScenario.ts')

function bunfigRoot(from: string): string {
  let dir = from
  while (!existsSync(join(dir, 'bunfig.toml'))) {
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`no bunfig.toml above ${from}`)
    dir = parent
  }
  return dir
}

const REPO_ROOT = bunfigRoot(import.meta.dir)
const UNAVAILABLE = 'No image processor available (sharp is not installed)'

const BASE: Scenario = {
  bundled: false,
  napi: 'absent',
  sharp: 'real',
  execPath: 'direct',
  vendor: 'none',
  steps: ['processor'],
}

let scratch: string
let runs = 0

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'image-processor-cover-'))
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/** Run one scenario in a fresh `bun test` process and return what it observed. */
function run(overrides: Partial<Scenario>): ScenarioResult {
  const scenario: Scenario = { ...BASE, ...overrides }
  const out = join(scratch, `result-${++runs}.json`)
  const configDir = join(scratch, `config-${runs}`)
  const child = Bun.spawnSync([process.execPath, 'test', DRIVER], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      [SCENARIO_ENV]: JSON.stringify(scenario),
      [SCENARIO_OUT_ENV]: out,
      CLAUDIN_CONFIG_DIR: configDir,
    },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  })
  const output = `${child.stdout.toString()}\n${child.stderr.toString()}`
  if (child.exitCode !== 0) {
    throw new Error(`scenario process exited ${child.exitCode}:\n${output}`)
  }
  try {
    return JSON.parse(readFileSync(out, 'utf8')) as ScenarioResult
  } catch {
    throw new Error(`scenario process wrote no result:\n${output}`)
  }
}

function got(tag: string, sameAsLast = false): StepOutcome {
  return expect.objectContaining({ ok: true, tag, sameAsLast }) as unknown as StepOutcome
}

function failed(): StepOutcome {
  return expect.objectContaining({
    ok: false,
    errorName: 'ImageProcessorUnavailableError',
    message: UNAVAILABLE,
  }) as unknown as StepOutcome
}

describe('ImageProcessorUnavailableError', () => {
  test('is an Error with its own name and a fixed message', () => {
    const err = new ImageProcessorUnavailableError()
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ImageProcessorUnavailableError')
    expect(err.message).toBe(UNAVAILABLE)
  })
})

describe('in this process, on the real sharp', () => {
  test('getImageProcessor returns sharp, and the same function every time', async () => {
    const first = await getImageProcessor()
    expect(first as unknown).toBe(sharp)
    expect(await getImageProcessor()).toBe(first)
  })

  test('getImageCreator returns a sharp that can create an image', async () => {
    const create = await getImageCreator()
    expect(create as unknown).toBe(sharp)
    expect(await getImageCreator()).toBe(create)
    const png = await create({
      create: { width: 2, height: 3, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer()
    const meta = await sharp(png).metadata()
    expect([meta.width, meta.height, meta.format]).toEqual([2, 3, 'png'])
  })
})

describe('getImageProcessor, one process per scenario', () => {
  test('outside a bundle it imports sharp and memoizes it', () => {
    const r = run({ steps: ['processor', 'processor'] })
    expect(r.outcomes).toEqual([got('real-sharp'), got('real-sharp', true)])
    // The second call answers from the memo before it asks about the bundle.
    expect(r.bundledChecks).toBe(1)
    expect(r.logErrorCalls).toBe(0)
  })

  test('outside a bundle it never asks for the native module', () => {
    const r = run({ napi: 'sharp-export' })
    expect(r.outcomes).toEqual([got('real-sharp')])
  })

  test('in a bundle the native module wins, through its sharp export, and is memoized', () => {
    const r = run({ bundled: true, napi: 'sharp-export', steps: ['processor', 'processor'] })
    expect(r.outcomes).toEqual([got('napi-sharp'), got('napi-sharp', true)])
    expect(r.bundledChecks).toBe(1)
  })

  test('the memo outlives the answer that produced it', () => {
    const r = run({
      bundled: true,
      napi: 'sharp-export',
      steps: ['processor', 'leaveBundle', 'processor'],
    })
    expect(r.outcomes).toEqual([got('napi-sharp'), { step: 'leaveBundle' }, got('napi-sharp', true)])
  })

  test('a native module with only a default export is used through it', () => {
    const r = run({ bundled: true, napi: 'default-export' })
    expect(r.outcomes).toEqual([got('napi-default')])
  })

  test('in a bundle, a stubbed native module falls back to sharp', () => {
    const r = run({ bundled: true, napi: 'stub', steps: ['processor', 'processor'] })
    expect(r.outcomes).toEqual([got('real-sharp'), got('real-sharp', true)])
  })

  test('in a bundle, a missing native module falls back to sharp', () => {
    const r = run({ bundled: true, napi: 'absent' })
    expect(r.outcomes).toEqual([got('real-sharp')])
  })

  test('sharp resolving to the build stub loads the vendored sharp beside the real binary', () => {
    const r = run({
      sharp: 'stub',
      execPath: 'symlink',
      vendor: 'cjs-function',
      steps: ['processor', 'processor'],
    })
    expect(r.outcomes).toEqual([got('vendored-main'), got('vendored-main', true)])
    expect(r.bundledChecks).toBe(1)
    expect(r.logErrorCalls).toBe(0)
  })

  test('sharp failing to load falls back to the vendored sharp too', () => {
    const r = run({ sharp: 'throws', vendor: 'cjs-function' })
    expect(r.outcomes).toEqual([got('vendored-main')])
  })

  test('a binary path that does not exist is used as is', () => {
    const r = run({ sharp: 'stub', execPath: 'missing', vendor: 'cjs-function' })
    expect(r.outcomes).toEqual([got('vendored-main')])
  })

  test("a package.json without main loads index.js, and a module's default export is unwrapped", () => {
    expect(run({ sharp: 'stub', vendor: 'no-main' }).outcomes).toEqual([got('vendored-index')])
    expect(run({ sharp: 'stub', vendor: 'cjs-default' }).outcomes).toEqual([
      got('vendored-default'),
    ])
  })

  test('a stubbed sharp with nothing vendored is unavailable', () => {
    const r = run({ sharp: 'stub', vendor: 'none' })
    expect(r.outcomes).toEqual([failed()])
    expect(r.logErrorCalls).toBe(0)
  })

  test('a sharp that fails to load with nothing vendored is unavailable too', () => {
    const r = run({ sharp: 'throws', vendor: 'none' })
    expect(r.outcomes).toEqual([failed()])
  })

  test('a failed load is not memoized', () => {
    const r = run({ sharp: 'stub', steps: ['processor', 'processor'] })
    expect(r.outcomes).toEqual([failed(), failed()])
    expect(r.bundledChecks).toBe(2)
  })

  test('the vendored probe is remembered even when it found nothing', () => {
    // A failed load is not memoized, so the second call re-imports sharp and
    // fails again, then gets the remembered "nothing vendored" even though a
    // vendored sharp exists by then.
    const r = run({
      sharp: 'stub',
      vendor: 'cjs-function',
      steps: ['removeVendor', 'processor', 'installVendor', 'processor'],
    })
    expect(r.outcomes).toEqual([
      { step: 'removeVendor' },
      failed(),
      { step: 'installVendor' },
      failed(),
    ])
  })

  test('an unreadable vendored package.json is logged once and treated as absent', () => {
    const r = run({ sharp: 'stub', vendor: 'bad-json', steps: ['processor', 'creator'] })
    expect(r.outcomes).toEqual([failed(), failed()])
    expect(r.logErrorCalls).toBe(1)
  })
})

describe('getImageCreator, one process per scenario', () => {
  test('imports sharp and memoizes it', () => {
    const r = run({ steps: ['creator', 'creator'] })
    expect(r.outcomes).toEqual([got('real-sharp'), got('real-sharp', true)])
  })

  test('never uses the native module, even in a bundle', () => {
    const r = run({ bundled: true, napi: 'sharp-export', steps: ['processor', 'creator'] })
    expect(r.outcomes).toEqual([got('napi-sharp'), got('real-sharp')])
  })

  test('falls back to the vendored sharp when sharp is the stub', () => {
    const r = run({ sharp: 'stub', vendor: 'cjs-function', steps: ['creator', 'creator'] })
    expect(r.outcomes).toEqual([got('vendored-main'), got('vendored-main', true)])
  })

  test('shares the vendored probe with getImageProcessor', () => {
    // The vendor tree is gone before the creator asks: only the remembered
    // probe can still hand it the vendored sharp.
    const r = run({
      sharp: 'stub',
      execPath: 'symlink',
      vendor: 'cjs-function',
      steps: ['processor', 'removeVendor', 'creator'],
    })
    expect(r.outcomes).toEqual([
      got('vendored-main'),
      { step: 'removeVendor' },
      got('vendored-main'),
    ])
  })

  test('is unavailable when sharp is the stub or fails, and nothing is vendored', () => {
    expect(run({ sharp: 'stub', steps: ['creator'] }).outcomes).toEqual([failed()])
    expect(run({ sharp: 'throws', steps: ['creator'] }).outcomes).toEqual([failed()])
  })
})
