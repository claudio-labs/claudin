/**
 * Characterization of execCommandHook (runners.ts) driven with real, tiny
 * shell commands: the environment a command hook sees, the plugin/skill
 * substitutions, the cwd it runs in, exit codes and output capture, the
 * async/backgrounding paths and the interactive prompt protocol.
 *
 * Process-global state this file moves, and puts back in afterEach/afterAll:
 * the bootstrap project root, cwd and original cwd; CLAUDIN_CONFIG_DIR (so the
 * session-env and plugin-data dirs land in a temp dir), CLAUDIN_SHELL_PREFIX,
 * CLAUDIN_PLUGIN_CACHE_DIR and a marker env var; the settings cache; the
 * plugin-options memo and the secure-storage override; the async-hook
 * registry; and any notification an asyncRewake hook queued.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, spyOn } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getCwdState,
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
  setCwdState,
  setOriginalCwd,
  setProjectRoot,
} from 'src/platform/bootstrap/state.js'
import type { HookEvent } from 'src/platform/entrypoints/agentSdkTypes.js'
import type { HookCommand } from 'src/platform/settings/types.js'
import {
  resetSettingsCache,
  setSessionSettingsCache,
} from 'src/platform/settings/settingsCache.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import { clearPluginOptionsCache } from 'src/plugins/pluginOptionsStorage.js'
import { pluginDataDirPath } from 'src/plugins/pluginDirectories.js'
import { finalizePendingAsyncHooks } from 'src/platform/lifecycleHooks/AsyncHookRegistry.js'
import { getCommandQueueSnapshot, remove } from 'src/agent/messageQueueManager.js'
import { getCachedPowerShellPath } from 'src/platform/shell/powershellDetection.js'
import type { PromptRequest, PromptResponse } from 'src/shared/types/hooks.js'
import { execCommandHook } from 'src/platform/lifecycleHooks/runners.js'

type CommandHook = HookCommand & { type: 'command' }

let root: string
let proj: string
let cfg: string

const ENV_KEYS = [
  'CLAUDIN_CONFIG_DIR',
  'CLAUDIN_SHELL_PREFIX',
  'CLAUDIN_PLUGIN_CACHE_DIR',
  'RUNNERS_COVER_MARKER',
  'CLAUDIN_PROJECT_DIR',
] as const
const savedEnv: Record<string, string | undefined> = {}
const savedProjectRoot = getProjectRoot()
const savedOriginalCwd = getOriginalCwd()
const savedCwd = getCwdState()
const queuedBefore = new Set(getCommandQueueSnapshot())

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'runners-cover-'))
  proj = join(root, 'proj')
  cfg = join(root, 'cfg')
  mkdirSync(proj, { recursive: true })
  mkdirSync(cfg, { recursive: true })
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
})

beforeEach(() => {
  setProjectRoot(proj)
  setOriginalCwd(proj)
  setCwdState(proj)
  process.env.CLAUDIN_CONFIG_DIR = cfg
  delete process.env.CLAUDIN_SHELL_PREFIX
  delete process.env.CLAUDIN_PLUGIN_CACHE_DIR
  delete process.env.RUNNERS_COVER_MARKER
  delete process.env.CLAUDIN_PROJECT_DIR
})

afterEach(async () => {
  await finalizePendingAsyncHooks()
  const added = getCommandQueueSnapshot().filter(c => !queuedBefore.has(c))
  if (added.length > 0) remove([...added])
  setProjectRoot(savedProjectRoot)
  setOriginalCwd(savedOriginalCwd)
  setCwdState(savedCwd)
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  clearPluginOptionsCache()
  _setSecureStorageForTesting(null)
  resetSettingsCache()
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function run(
  hook: Partial<CommandHook> & { command: string },
  opts: {
    event?: HookEvent | 'StatusLine' | 'FileSuggestion'
    input?: string
    signal?: AbortSignal
    hookIndex?: number
    pluginRoot?: string
    pluginId?: string
    skillRoot?: string
    forceSync?: boolean
    requestPrompt?: (r: PromptRequest) => Promise<PromptResponse>
  } = {},
) {
  return execCommandHook(
    { type: 'command', timeout: 10, ...hook } as CommandHook,
    opts.event ?? 'PostToolUse',
    'cover-hook',
    opts.input ?? '{"hook_event_name":"PostToolUse"}',
    opts.signal ?? new AbortController().signal,
    'cover-hook-id',
    opts.hookIndex,
    opts.pluginRoot,
    opts.pluginId,
    opts.skillRoot,
    opts.forceSync,
    opts.requestPrompt,
  )
}

describe('the environment of a command hook', () => {
  test('CLAUDIN_PROJECT_DIR is the project root; the parent env is inherited; no plugin vars', async () => {
    process.env.RUNNERS_COVER_MARKER = 'inherited'
    const result = await run({
      command:
        'printf "%s|%s|%s|%s|%s|%s" "$CLAUDIN_PROJECT_DIR" "$RUNNERS_COVER_MARKER" ' +
        '"${CLAUDIN_PLUGIN_ROOT-unset}" "${CLAUDIN_PLUGIN_DATA-unset}" "${CLAUDIN_ENV_FILE-unset}" "$(pwd)"',
    })
    expect(result).toEqual({
      stdout: `${proj}|inherited|unset|unset|unset|${proj}`,
      stderr: '',
      output: `${proj}|inherited|unset|unset|unset|${proj}`,
      status: 0,
      aborted: false,
    })
  })

  test('the hook env is the parent env plus CLAUDIN_PROJECT_DIR, nothing else', async () => {
    const result = await run({ command: "awk 'BEGIN { for (k in ENVIRON) print k }'" })
    // Names the shell itself adds are not the runner's doing.
    const SHELL_ADDED = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'AWKPATH', 'AWKLIBPATH'])
    const parent = new Set(Object.keys(process.env))
    const added = result.stdout
      .split('\n')
      .filter(k => k && !parent.has(k) && !SHELL_ADDED.has(k))
      .sort()
    expect(added).toEqual(['CLAUDIN_PROJECT_DIR'])
  })

  test('the project dir stays at the project root when the cwd moves (worktree)', async () => {
    const other = join(root, 'worktree')
    mkdirSync(other, { recursive: true })
    setCwdState(other)
    const result = await run({ command: 'printf "%s|%s" "$CLAUDIN_PROJECT_DIR" "$(pwd)"' })
    expect(result.stdout).toBe(`${proj}|${other}`)
  })

  test('a cwd that no longer exists falls back to the original cwd', async () => {
    const orig = join(root, 'orig')
    mkdirSync(orig, { recursive: true })
    setOriginalCwd(orig)
    setCwdState(join(root, 'deleted-worktree'))
    const result = await run({ command: 'pwd' })
    expect(result.stdout.trim()).toBe(orig)
    expect(result.status).toBe(0)
  })

  test('CLAUDIN_ENV_FILE is set for SessionStart/Setup/CwdChanged/FileChanged with a hook index', async () => {
    const dir = join(cfg, 'session-env', getSessionId())
    for (const [event, prefix] of [
      ['SessionStart', 'sessionstart'],
      ['Setup', 'setup'],
      ['CwdChanged', 'cwdchanged'],
      ['FileChanged', 'filechanged'],
    ] as const) {
      const result = await run(
        { command: 'printf %s "${CLAUDIN_ENV_FILE-unset}"' },
        { event, hookIndex: 3 },
      )
      expect(result.stdout).toBe(join(dir, `${prefix}-hook-3.sh`))
    }
    // The dir is created; the file is left for the hook to write.
    expect(existsSync(dir)).toBe(true)
    expect(existsSync(join(dir, 'sessionstart-hook-3.sh'))).toBe(false)
  })

  test('CLAUDIN_ENV_FILE is not set without a hook index, nor for other events', async () => {
    const cmd = { command: 'printf %s "${CLAUDIN_ENV_FILE-unset}"' }
    expect((await run(cmd, { event: 'SessionStart' })).stdout).toBe('unset')
    expect((await run(cmd, { event: 'PreToolUse', hookIndex: 0 })).stdout).toBe('unset')
  })

  test('CLAUDIN_SHELL_PREFIX wraps the command, shell-quoted', async () => {
    const prefix = join(root, 'prefix.sh')
    writeFileSync(prefix, '#!/bin/sh\nprintf "prefixed:%s" "$1"\n')
    chmodSync(prefix, 0o755)
    process.env.CLAUDIN_SHELL_PREFIX = prefix
    const result = await run({ command: 'echo hi' })
    expect(result.stdout).toBe('prefixed:echo hi')
  })
})

describe('plugin and skill hooks', () => {
  test('a missing plugin dir throws before spawning, naming the plugin when known', async () => {
    const gone = join(root, 'no-such-plugin')
    await expect(run({ command: 'true' }, { pluginRoot: gone })).rejects.toThrow(
      `Plugin directory does not exist: ${gone}`,
    )
    await expect(
      run({ command: 'true' }, { pluginRoot: gone, pluginId: 'demo@market' }),
    ).rejects.toThrow(
      `Plugin directory does not exist: ${gone} (demo@market — run /plugin to reinstall)`,
    )
  })

  test('without a plugin id: ${CLAUDIN_PLUGIN_ROOT} is substituted and exported, DATA is not', async () => {
    const pluginRoot = join(root, 'plugin-a')
    mkdirSync(pluginRoot, { recursive: true })
    const result = await run(
      {
        command:
          "printf '%s|%s|%s|%s' '${CLAUDIN_PLUGIN_ROOT}' \"$CLAUDIN_PLUGIN_ROOT\" '${CLAUDIN_PLUGIN_DATA}' \"${CLAUDIN_PLUGIN_DATA-unset}\"",
      },
      { pluginRoot },
    )
    expect(result.stdout).toBe(`${pluginRoot}|${pluginRoot}|\${CLAUDIN_PLUGIN_DATA}|unset`)
  })

  test('with a plugin id: DATA dir, user_config substitution and CLAUDIN_PLUGIN_OPTION_* env', async () => {
    const pluginRoot = join(root, 'plugin-b')
    mkdirSync(pluginRoot, { recursive: true })
    const pluginId = 'demo@market'
    setSessionSettingsCache({
      settings: { pluginConfigs: { [pluginId]: { options: { region: 'eu', 'max-items': 3 } } } },
      errors: [],
    })
    _setSecureStorageForTesting({
      name: 'cover',
      read: () => ({ pluginSecrets: { [pluginId]: { region: 'secret-wins', token: 's3' } } }),
      readAsync: async () => null,
      update: () => ({ success: true }),
      delete: () => true,
    })
    const result = await run(
      {
        command:
          "printf '%s|%s|%s|%s|%s|%s' '${CLAUDIN_PLUGIN_DATA}' \"$CLAUDIN_PLUGIN_DATA\" '${user_config.region}' " +
          '"$CLAUDIN_PLUGIN_OPTION_REGION" "$CLAUDIN_PLUGIN_OPTION_MAX_ITEMS" "$CLAUDIN_PLUGIN_OPTION_TOKEN"',
      },
      { pluginRoot, pluginId },
    )
    const dataDir = pluginDataDirPath(pluginId)
    expect(dataDir.startsWith(cfg)).toBe(true)
    expect(existsSync(dataDir)).toBe(true)
    // Secure storage wins over settings on a key collision.
    expect(result.stdout).toBe(`${dataDir}|${dataDir}|secret-wins|secret-wins|3|s3`)
  })

  test('a user_config key nobody configured throws', async () => {
    const pluginRoot = join(root, 'plugin-c')
    mkdirSync(pluginRoot, { recursive: true })
    setSessionSettingsCache({ settings: {}, errors: [] })
    _setSecureStorageForTesting({
      name: 'cover',
      read: () => null,
      readAsync: async () => null,
      update: () => ({ success: true }),
      delete: () => true,
    })
    await expect(
      run({ command: 'echo ${user_config.missing}' }, { pluginRoot, pluginId: 'other@market' }),
    ).rejects.toThrow('Missing required user configuration value: missing.')
  })

  test('a skill hook exports its skill dir as CLAUDIN_PLUGIN_ROOT, over a plugin root', async () => {
    const skillRoot = join(root, 'skills', 'demo')
    const pluginRoot = join(root, 'plugin-d')
    mkdirSync(skillRoot, { recursive: true })
    mkdirSync(pluginRoot, { recursive: true })
    expect((await run({ command: 'printf %s "$CLAUDIN_PLUGIN_ROOT"' }, { skillRoot })).stdout).toBe(
      skillRoot,
    )
    // The command-string substitution still uses the plugin root.
    const both = await run(
      { command: "printf '%s|%s' '${CLAUDIN_PLUGIN_ROOT}' \"$CLAUDIN_PLUGIN_ROOT\"" },
      { skillRoot, pluginRoot },
    )
    expect(both.stdout).toBe(`${pluginRoot}|${skillRoot}`)
  })
})

describe('synchronous execution', () => {
  test('separates stdout and stderr, interleaves them in output, returns the exit code', async () => {
    const result = await run({ command: 'echo out; echo err >&2; exit 3' })
    expect(result.status).toBe(3)
    expect(result.stdout).toBe('out\n')
    expect(result.stderr).toBe('err\n')
    expect(result.output).toContain('out\n')
    expect(result.output).toContain('err\n')
    expect(result.aborted).toBe(false)
  })

  test('the hook input arrives on stdin, newline-terminated', async () => {
    const result = await run({ command: 'read -r line && printf "[%s]" "$line"' }, { input: '{"a":1}' })
    expect(result.stdout).toBe('[{"a":1}]')
  })

  test('a once-per-session event runs the same way (diag markers only)', async () => {
    const result = await run({ command: 'echo started' }, { event: 'SessionEnd' })
    expect(result).toMatchObject({ stdout: 'started\n', status: 0 })
  })

  test('aborting the signal kills the hook and reports aborted', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 150)
    const startedAt = Date.now()
    const result = await run({ command: 'sleep 5' }, { signal: controller.signal })
    clearTimeout(timer)
    expect(result.aborted).toBe(true)
    expect(result.status).not.toBe(0)
    expect(Date.now() - startedAt).toBeLessThan(4_000)
  })

  test('the per-hook timeout (seconds) kills a slow hook', async () => {
    const startedAt = Date.now()
    const result = await run({ command: 'sleep 5', timeout: 1 })
    expect(result.status).not.toBe(0)
    expect(Date.now() - startedAt).toBeLessThan(4_000)
  })

  test('a first line that is not JSON, or JSON that is not async, is plain output', async () => {
    expect((await run({ command: 'echo "x}"; echo more' })).stdout).toBe('x}\nmore\n')
    expect((await run({ command: 'echo \'{"continue":true}\'' })).stdout).toBe('{"continue":true}\n')
  })
})

describe('asynchronous hooks', () => {
  test('config async: true backgrounds right away with an empty result', async () => {
    const result = await run({ command: 'sleep 0.2; echo late', async: true })
    expect(result).toEqual({ stdout: '', stderr: '', output: '', status: 0, backgrounded: true })
  })

  test('config async with forceSyncExecution runs to completion', async () => {
    const result = await run({ command: 'echo done', async: true }, { forceSync: true })
    expect(result).toMatchObject({ stdout: 'done\n', status: 0 })
    expect(result.backgrounded).toBeUndefined()
  })

  test('asyncRewake: a blocking exit (2) queues a task notification', async () => {
    const result = await run(
      { command: 'echo blocked-reason >&2; exit 2', asyncRewake: true },
      { event: 'Stop' },
    )
    expect(result.backgrounded).toBe(true)
    const deadline = Date.now() + 3_000
    let note: unknown
    while (Date.now() < deadline) {
      note = getCommandQueueSnapshot().find(c => !queuedBefore.has(c))
      if (note) break
      await new Promise(r => setTimeout(r, 20))
    }
    expect(note).toMatchObject({ mode: 'task-notification' })
    expect(String((note as { value: unknown }).value)).toContain(
      'Stop hook blocking error from command "cover-hook": blocked-reason',
    )
  })

  test('a hook that ends without reading its input is no error', async () => {
    const { signal } = new AbortController()
    // Called right after the spawn: the hook is gone by the time its input is written.
    spyOn(signal, 'addEventListener').mockImplementation(() => Bun.sleepSync(50))
    expect((await run({ command: 'exit 0', async: true }, { signal })).backgrounded).toBe(true)
    await Bun.sleep(10) // an EPIPE nobody hears would fail this test
  })

  test('asyncRewake: a successful exit queues nothing', async () => {
    const result = await run({ command: 'exit 0', asyncRewake: true }, { event: 'Stop' })
    expect(result.backgrounded).toBe(true)
    await new Promise(r => setTimeout(r, 200))
    expect(getCommandQueueSnapshot().filter(c => !queuedBefore.has(c))).toEqual([])
  })

  test('a first output line {"async":true} hands the process to the registry', async () => {
    const startedAt = Date.now()
    const result = await run({ command: 'echo \'{"async":true}\'; sleep 2' })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('{"async":true}\n')
    expect(result.backgrounded).toBeUndefined()
    expect(Date.now() - startedAt).toBeLessThan(1_500)
  })

  test('{"async":true} under forceSyncExecution waits for the process', async () => {
    const result = await run(
      { command: 'echo \'{"async":true}\'; echo finished' },
      { forceSync: true },
    )
    expect(result.stdout).toBe('{"async":true}\nfinished\n')
    expect(result.status).toBe(0)
  })
})

describe('interactive prompt protocol', () => {
  const PROMPT_LINE = '{"prompt":"p1","message":"Pick","options":[{"key":"y","label":"Yes"}]}'

  test('a prompt request is answered on stdin and stripped from stdout', async () => {
    const seen: PromptRequest[] = []
    const result = await run(
      {
        command: `read -r input; echo ''; echo 'not json'; echo '${PROMPT_LINE}'; read -r answer; echo "got:$answer"`,
        interactive: true,
      },
      {
        requestPrompt: async r => {
          seen.push(r)
          return { prompt_response: r.prompt, selected: 'y' }
        },
      },
    )
    expect(seen).toEqual([{ prompt: 'p1', message: 'Pick', options: [{ key: 'y', label: 'Yes' }] }])
    expect(result.stdout).toBe('\nnot json\ngot:{"prompt_response":"p1","selected":"y"}\n')
    expect(result.output).toContain(PROMPT_LINE)
    expect(result.status).toBe(0)
  })

  test('a failed prompt closes stdin so the hook is not left waiting', async () => {
    const result = await run(
      {
        command: `read -r input; echo '${PROMPT_LINE}'; if read -r answer; then echo "got:$answer"; else echo eof; fi`,
        interactive: true,
      },
      {
        requestPrompt: async () => {
          throw new Error('user cancelled')
        },
      },
    )
    expect(result.stdout).toBe('eof\n')
    expect(result.status).toBe(0)
  })

  test('without interactive: true the prompt line is ordinary output and stdin is closed', async () => {
    let asked = false
    const result = await run(
      { command: `read -r input; echo '${PROMPT_LINE}'; read -r answer || echo eof` },
      {
        requestPrompt: async r => {
          asked = true
          return { prompt_response: r.prompt, selected: 'y' }
        },
      },
    )
    expect(asked).toBe(false)
    expect(result.stdout).toBe(`${PROMPT_LINE}\neof\n`)
  })
})

describe('powershell hooks', () => {
  // Where pwsh is installed (GitHub's ubuntu runners), this spawns it for
  // real, and a cold start took 3.9 s on one CI run and over 5 s on the next.
  // Under the parallel suite it passed the helper's 10 s hook timeout, which
  // killed it with no output (2026-12-18), so the hook gets 25 s of the 30.
  test('shell: powershell needs pwsh on PATH', async () => {
    const pwsh = await getCachedPowerShellPath()
    if (pwsh) {
      const result = await run({ command: 'Write-Output hi', shell: 'powershell', timeout: 25 })
      expect(result.stdout.trim()).toBe('hi')
      return
    }
    await expect(run({ command: 'Write-Output hi', shell: 'powershell' })).rejects.toThrow(
      `Hook "Write-Output hi" has shell: 'powershell' but no PowerShell executable (pwsh or powershell) was found on PATH.`,
    )
  }, 30_000)
})
