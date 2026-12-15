// One imageProcessor.ts scenario, run in a `bun test` process of its own by
// imageProcessor.cover.test.ts.
//
// Why a separate process: imageProcessor.ts memoizes what it loaded in
// module-level variables and exposes no reset, so in a shared run only the
// first caller ever reaches the loader — every later call takes the cache. And
// the branches worth pinning (the image-processor-napi stub, sharp stubbed or
// missing, the vendored sharp beside process.execPath) need `sharp` itself to
// fail, which in-process means a `mock.module('sharp')` that would hand every
// other image suite a stub. Here the mocks are installed before anything loads
// sharp and die with the process.
//
// NOT a `*.test.ts` file, so the suite never collects it; it only runs when a
// test passes its path to `bun test` explicitly. The scenario comes in as JSON
// in IMAGE_PROCESSOR_SCENARIO and the outcome goes out as JSON to the file
// named by IMAGE_PROCESSOR_SCENARIO_OUT.

import { mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import * as bundledMode from 'src/platform/install/bundledMode.js'
import * as log from 'src/shared/log.js'

export type NapiKind = 'absent' | 'stub' | 'sharp-export' | 'default-export'
export type SharpKind = 'real' | 'stub' | 'throws'
/** Where process.execPath points: a symlink into the dir holding vendor/, that dir itself, or a path that does not exist inside it. */
export type ExecPathKind = 'symlink' | 'direct' | 'missing'
export type VendorKind = 'none' | 'cjs-function' | 'cjs-default' | 'no-main' | 'bad-json'
/**
 * `leaveBundle` flips the bundled-mode answer mid-run: a getImageProcessor that
 * re-ran instead of answering from its memo would come back with sharp rather
 * than the native module.
 */
export type Step = 'processor' | 'creator' | 'removeVendor' | 'installVendor' | 'leaveBundle'

export type Scenario = {
  bundled: boolean
  napi: NapiKind
  sharp: SharpKind
  execPath: ExecPathKind
  vendor: VendorKind
  steps: Step[]
}

export type StepOutcome =
  | { step: 'processor' | 'creator'; ok: true; tag: string; sameAsLast: boolean }
  | { step: 'processor' | 'creator'; ok: false; errorName: string; message: string }
  | { step: 'removeVendor' | 'installVendor' | 'leaveBundle' }

/**
 * `bundledChecks` counts the calls to isInBundledMode: getImageProcessor asks
 * it on every call that misses its memo, so it is how the memo shows when a
 * re-run would return the same function anyway.
 */
export type ScenarioResult = { outcomes: StepOutcome[]; logErrorCalls: number; bundledChecks: number }

export const SCENARIO_ENV = 'IMAGE_PROCESSOR_SCENARIO'
export const SCENARIO_OUT_ENV = 'IMAGE_PROCESSOR_SCENARIO_OUT'

type Tagged = { tag?: string }

const scenarioJson = process.env[SCENARIO_ENV]
const outPath = process.env[SCENARIO_OUT_ENV]

if (scenarioJson && outPath) {
  const scenario = JSON.parse(scenarioJson) as Scenario

  // Installed before anything imports these packages, so they are the only
  // versions this process ever sees.
  if (scenario.napi === 'stub') {
    mock.module('image-processor-napi', () => ({ __stub: true }))
  } else if (scenario.napi === 'sharp-export') {
    const napiSharp = Object.assign(() => undefined, { tag: 'napi-sharp' })
    mock.module('image-processor-napi', () => ({ sharp: napiSharp }))
  } else if (scenario.napi === 'default-export') {
    const napiDefault = Object.assign(() => undefined, { tag: 'napi-default' })
    mock.module('image-processor-napi', () => ({ default: napiDefault }))
  }
  if (scenario.sharp === 'stub') {
    mock.module('sharp', () => ({ __stub: true }))
  } else if (scenario.sharp === 'throws') {
    // Only the first import of a throwing mock throws: Bun then hands out an
    // empty module, so a scenario that should see the failure loads sharp once.
    mock.module('sharp', () => {
      throw new Error('sharp: native binding failed to load')
    })
  }

  test(`imageProcessor scenario ${scenarioJson}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'image-processor-scenario-'))
    const realDir = join(root, 'real')
    const linkDir = join(root, 'link')
    mkdirSync(realDir, { recursive: true })
    mkdirSync(linkDir, { recursive: true })
    writeFileSync(join(realDir, 'claudin'), '')
    symlinkSync(join(realDir, 'claudin'), join(linkDir, 'claudin'))
    const execPath =
      scenario.execPath === 'symlink'
        ? join(linkDir, 'claudin')
        : scenario.execPath === 'direct'
          ? join(realDir, 'claudin')
          : join(realDir, 'not-installed-here')
    const vendorRoot = join(realDir, 'vendor')
    const sharpDir = join(vendorRoot, 'sharp', 'node_modules', 'sharp')

    const installVendor = (): void => {
      if (scenario.vendor === 'none') return
      mkdirSync(join(sharpDir, 'lib'), { recursive: true })
      if (scenario.vendor === 'bad-json') {
        writeFileSync(join(sharpDir, 'package.json'), '{ "main": ')
        return
      }
      if (scenario.vendor === 'no-main') {
        writeFileSync(join(sharpDir, 'package.json'), JSON.stringify({ name: 'sharp' }))
        writeFileSync(
          join(sharpDir, 'index.js'),
          "module.exports = function vendoredSharp() {}\nmodule.exports.tag = 'vendored-index'\n",
        )
        return
      }
      writeFileSync(
        join(sharpDir, 'package.json'),
        JSON.stringify({ name: 'sharp', main: 'lib/sharp.cjs' }),
      )
      writeFileSync(
        join(sharpDir, 'lib', 'sharp.cjs'),
        scenario.vendor === 'cjs-function'
          ? "module.exports = function vendoredSharp() {}\nmodule.exports.tag = 'vendored-main'\n"
          : "function vendoredSharp() {}\nvendoredSharp.tag = 'vendored-default'\nexports.default = vendoredSharp\n",
      )
    }

    const realExecPath = process.execPath
    const bundledSpy = spyOn(bundledMode, 'isInBundledMode').mockReturnValue(scenario.bundled)
    const logSpy = spyOn(log, 'logError').mockImplementation(() => {})
    const outcomes: StepOutcome[] = []
    let bundledChecks = 0
    try {
      installVendor()
      process.execPath = execPath
      const realSharp =
        scenario.sharp === 'real' ? ((await import('sharp')).default as unknown) : undefined
      const { getImageCreator, getImageProcessor } = await import(
        'src/tools/FileReadTool/imageProcessor.js'
      )
      const last: Partial<Record<'processor' | 'creator', unknown>> = {}
      for (const step of scenario.steps) {
        if (step === 'removeVendor') {
          rmSync(vendorRoot, { recursive: true, force: true })
          outcomes.push({ step })
          continue
        }
        if (step === 'installVendor') {
          installVendor()
          outcomes.push({ step })
          continue
        }
        if (step === 'leaveBundle') {
          bundledSpy.mockReturnValue(false)
          outcomes.push({ step })
          continue
        }
        try {
          const fn: unknown =
            step === 'processor' ? await getImageProcessor() : await getImageCreator()
          const tag =
            fn === undefined
              ? 'undefined'
              : realSharp !== undefined && fn === realSharp
                ? 'real-sharp'
                : ((fn as Tagged).tag ?? 'untagged')
          outcomes.push({ step, ok: true, tag, sameAsLast: step in last && last[step] === fn })
          last[step] = fn
        } catch (e) {
          const err = e as Error
          outcomes.push({ step, ok: false, errorName: err.name, message: err.message })
        }
      }
    } finally {
      bundledChecks = bundledSpy.mock.calls.length
      process.execPath = realExecPath
      bundledSpy.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
    const result: ScenarioResult = {
      outcomes,
      logErrorCalls: logSpy.mock.calls.length,
      bundledChecks,
    }
    logSpy.mockRestore()
    writeFileSync(outPath, JSON.stringify(result))
  })
}
