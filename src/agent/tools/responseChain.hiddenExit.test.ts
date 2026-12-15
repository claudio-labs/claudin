// Found by the 12-01 review round (fix/census-2026-12-01): the E1 change made
// some non-zero exits answers instead of errors, and the response-chain guard
// only stops the calls after an `is_error` (or a stripped `| tail` exit). So
// `find … -delete && echo cleaned` exiting 1 — work left undone — no longer
// stopped the write behind it. A query's non-zero exit (`printenv NOPE`, also
// behind a write) is an answer and must still not stop anything.
//
// BashTool.call runs for real in a child (the tool entry reaches ink, and the
// guard decides on the data call() returns), and its result goes through the
// chain the way runTools feeds it.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')

const PROBE = `
const src = path => ${JSON.stringify(join(REPO_ROOT, 'src'))} + '/' + path
const { setOriginalCwd } = await import(src('platform/bootstrap/state.js'))
const { setCwd } = await import(src('platform/shell/Shell.js'))
const { getDefaultAppState } = await import(src('terminal/state/AppStateStore.js'))
const { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } = await import(src('shared/fs/fileStateCache.js'))
const { SandboxManager } = await import(src('platform/sandbox/sandbox-adapter.js'))
const { BashTool } = await import(src('tools/BashTool/BashTool.js'))
const { createResponseChain, describeCall } = await import(src('agent/tools/responseChain.js'))
SandboxManager.annotateStderrWithSandboxFailures = (_command, output) => output
setOriginalCwd(process.env.PROBE_DIR)
setCwd(process.env.PROBE_DIR)
let appState = getDefaultAppState()
const context = {
  abortController: new AbortController(),
  getAppState: () => appState,
  setAppState: update => { appState = update(appState) },
  readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
  toolUseId: 'toolu_check',
}
const sibling = { id: 'toolu_write', name: 'Bash', readOnly: false, description: 'Bash(touch after)' }
const out = {}
for (const command of JSON.parse(process.env.PROBE_COMMANDS)) {
  const input = { command }
  let data
  let isError = false
  try {
    ({ data } = await BashTool.call(input, context))
  } catch {
    isError = true
  }
  const message = {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_check', content: 'out', ...(isError ? { is_error: true } : {}) }],
    },
    toolUseResult: data,
  }
  const check = { id: 'toolu_check', name: 'Bash', readOnly: Boolean(BashTool.isReadOnly(input)), description: describeCall('Bash', input) }
  const chain = createResponseChain()
  chain.observe(check, message)
  out[command] = { readOnly: check.readOnly, isError, skipped: chain.skipText(sibling) !== null }
}
process.stdout.write(JSON.stringify(out))
process.exit(0)
`

type Outcome = { readOnly: boolean; isError: boolean; skipped: boolean }

const FIND_DELETE = "find ./no-such-dir-review-1201 -name '*.tmp' -delete && echo cleaned"
const PRINTENV = 'printenv NO_SUCH_VAR_REVIEW_1201'
const WRITE_THEN_PRINTENV = 'touch marker && printenv NO_SUCH_VAR_REVIEW_1201'
const COMMANDS = [FIND_DELETE, PRINTENV, WRITE_THEN_PRINTENV]

describe('the sibling guard judges a Bash call by its real exit', () => {
  let probed: Record<string, Outcome>

  test('runs the probe', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chain-hidden-exit-')))
    const configDir = mkdtempSync(join(tmpdir(), 'chain-hidden-exit-config-'))
    try {
      const child = spawnSync(process.execPath, ['--preload', './src/stubs/test-preload.ts', '-e', PROBE], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_ENV: 'test',
          NODE_NO_WARNINGS: '1',
          CLAUDIN_CONFIG_DIR: configDir,
          PROBE_DIR: dir,
          PROBE_COMMANDS: JSON.stringify(COMMANDS),
        },
        timeout: 60_000,
      })
      if (child.status !== 0) throw new Error(`probe failed (exit ${child.status})\n${child.stdout}\n${child.stderr}`)
      probed = JSON.parse(child.stdout) as Record<string, Outcome>
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(configDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('`find … -delete && echo cleaned` exiting 1 is not an error to the model, but stops the write after it', () => {
    expect(probed[FIND_DELETE]).toEqual({ readOnly: false, isError: false, skipped: true })
  })

  // printenv is not on Bash's read-only list, so the guard reads `answer` here too.
  test('`printenv NOPE` exiting 1 is an answer and stops nothing', () => {
    expect(probed[PRINTENV]).toEqual({ readOnly: false, isError: false, skipped: false })
  })

  test('a write ending in `printenv NOPE` exiting 1 is judged by printenv: an answer, so nothing is skipped', () => {
    expect(probed[WRITE_THEN_PRINTENV]).toEqual({ readOnly: false, isError: false, skipped: false })
  })
})
