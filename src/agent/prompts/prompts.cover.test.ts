import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { release as osRelease, type as osType, version as osVersion, tmpdir } from 'os'
import { join } from 'path'

// Characterization of prompts.ts before a fix touches it: getSystemPrompt's
// assembly, the sub-agent env block, the knowledge cutoffs and the scratchpad
// texts. Every resolver the subject reads is pinned in beforeAll (spies and
// env), so nothing here depends on the developer's ~/.claudin or provider.
//
// Deliberately NOT pinned: the exact length / element list that
// enhanceSystemPromptWithEnvDetails returns. A fix is about to append the
// session element to it, so the tests assert only what comes before.

import * as activeProvider from 'src/providers/presets/activeProvider.js'
import * as commands from 'src/commands/commands.js'
import * as outputStyles from 'src/agent/outputStyles/outputStyles.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import * as memdir from 'src/memory/memdir/memdir.js'
import * as git from 'src/vcs/git/git.js'
import * as agentPrompt from 'src/tools/AgentTool/prompt.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { getIsNonInteractiveSession, setIsInteractive } from 'src/platform/bootstrap/state.js'
import { getCurrentWorktreeSession, restoreWorktreeSession } from 'src/vcs/git/worktree.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { env } from 'src/shared/env.js'
import { describeShell } from 'src/platform/shell/runningShell.js'
import { getSessionStartDate } from 'src/shared/constants/common.js'
import { getScratchpadDir } from 'src/agent/scratchpad.js'
import { getMarketingNameForModel } from 'src/providers/model/model.js'
import { clearSystemPromptSections } from 'src/agent/prompts/systemPromptSections.js'
import { WORKTREE_STASH_WARNING } from 'src/shared/constants/worktreeSafety.js'
import {
  ANTIGRAVITY_PASTED_CONTENT_HARNESS_BULLET,
  ANTIGRAVITY_REMINDER_HARNESS_BULLET,
  BLOCKED_UPSTREAM_SENTENCES,
} from 'src/agent/prompts/antigravityWording.js'
import { CYBER_RISK_INSTRUCTION } from 'src/agent/prompts/cyberRiskInstruction.js'
import type { Tools } from 'src/tools/Tool.js'
import type { Command } from 'src/shared/types/command.js'
import type { OutputStyleConfig } from 'src/agent/outputStyles/outputStyles.js'
import {
  LEAN_TURN_DISCIPLINE_SECTION,
  PRIVACY_SECTION,
  PRONOUNS_SECTION,
  REMINDER_HARNESS_BULLET,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  SYSTEM_PROMPT_SESSION_MARKER,
  buildHarnessItems,
  buildSubagentNotes,
  computeEnvInfo,
  computeSimpleEnvInfo,
  enhanceSystemPromptWithEnvDetails,
  getHarnessSection,
  getKnowledgeCutoff,
  getScratchpadEnvItem,
  getScratchpadInstructions,
  getSessionSpecificGuidanceSection,
  getSystemPrompt,
  getUnameSR,
  prependBullets,
  withoutSystemPromptMarkers,
} from 'src/agent/prompts/prompts.js'

// MACRO is inlined by the build; getCodingStyleLine reads it at call time. An
// earlier file in the run may have left a MACRO without ISSUES_EXPLAINER
// (WaitForTool.test.ts sets only VERSION), so the field is added on its own.
const macroHost = globalThis as { MACRO?: Record<string, unknown> }
const definedMacro = macroHost.MACRO === undefined
macroHost.MACRO ??= {
  VERSION: '99.0.0',
  DISPLAY_VERSION: '0.0.0-test',
  BUILD_TIME: new Date().toISOString(),
  PACKAGE_URL: '@claudiolabs/claudin',
  NATIVE_PACKAGE_URL: undefined,
}
const addedExplainer = macroHost.MACRO.ISSUES_EXPLAINER === undefined
if (addedExplainer) {
  macroHost.MACRO.ISSUES_EXPLAINER = 'report the issue at https://github.com/claudio-labs/claudin/issues'
}
const ISSUES_EXPLAINER = macroHost.MACRO.ISSUES_EXPLAINER as string

const ENV_KEYS = [
  'CLAUDIN_CONFIG_DIR',
  'CLAUDIN_SIMPLE',
  'CLAUDIN_SCRATCHPAD',
  'CLAUDIN_DISABLE_GLOBAL_CACHE_SCOPE',
  'CLAUDIN_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDIN_RESPONSE_CHAINS',
  'CLAUDIN_ANTIGRAVITY_PROMPT',
  'CLAUDIN_SUBAGENT_NOTES',
  'CLAUDIN_SUBAGENT_BATCHING',
  'CLAUDIN_DISABLE_BACKGROUND_TASKS',
  'EMBEDDED_SEARCH_TOOLS',
  'CLAUDE_CODE_ENTRYPOINT',
  'SHELL',
] as const
const savedEnv = ENV_KEYS.map(key => [key, process.env[key]] as const)
const savedShell = process.env.SHELL
const savedPlatform = env.platform
const savedInteractive = !getIsNonInteractiveSession()
const savedWorktree = getCurrentWorktreeSession()

const MEMORY_SENTINEL = '# Memory\nMEMORY-SENTINEL'
const SKILL = {
  type: 'prompt',
  name: 'commit',
  description: 'commit it',
  source: 'bundled',
} as unknown as Command
const ALL_TOOLS = [
  { name: 'Agent' },
  { name: 'AskUserQuestion' },
  { name: 'Skill' },
] as unknown as Tools

let configDir = ''
let settingsSpy: ReturnType<typeof spyOn>
let outputStyleSpy: ReturnType<typeof spyOn>
let memorySpy: ReturnType<typeof spyOn>
let isGitSpy: ReturnType<typeof spyOn>
const spies: Array<{ mockRestore: () => void }> = []

function restoreEnv(): void {
  for (const [key, value] of savedEnv) {
    if (key === 'CLAUDIN_CONFIG_DIR') continue
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function pinEnv(): void {
  for (const key of ENV_KEYS) {
    if (key === 'CLAUDIN_CONFIG_DIR' || key === 'SHELL') continue
    delete process.env[key]
  }
  process.env.SHELL = '/bin/bash'
  // Pinned, not trusted: an earlier file in the full run leaves it 'win32',
  // which adds the Windows note to the shell line.
  env.platform = 'linux'
}

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'prompts-cover-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  resetSettingsCache()
  spies.push(spyOn(activeProvider, 'tryGetActiveProvider').mockReturnValue(null))
  spies.push(spyOn(commands, 'getSkillToolCommands').mockResolvedValue([SKILL]))
  outputStyleSpy = spyOn(outputStyles, 'getOutputStyleConfig').mockResolvedValue(null)
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({})
  memorySpy = spyOn(memdir, 'loadMemoryPrompt').mockResolvedValue(MEMORY_SENTINEL)
  isGitSpy = spyOn(git, 'getIsGit').mockResolvedValue(true)
  spies.push(outputStyleSpy, settingsSpy, memorySpy, isGitSpy)
})

beforeEach(() => {
  pinEnv()
  setIsInteractive(true)
  outputStyleSpy.mockResolvedValue(null)
  settingsSpy.mockReturnValue({})
  memorySpy.mockClear()
  isGitSpy.mockResolvedValue(true)
  clearSystemPromptSections()
})

afterEach(() => {
  restoreEnv()
  env.platform = savedPlatform
  setIsInteractive(savedInteractive)
  restoreWorktreeSession(savedWorktree)
  clearSystemPromptSections()
})

afterAll(() => {
  for (const spy of spies) spy.mockRestore()
  const savedConfig = savedEnv.find(([key]) => key === 'CLAUDIN_CONFIG_DIR')![1]
  if (savedConfig === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfig
  if (savedShell === undefined) delete process.env.SHELL
  else process.env.SHELL = savedShell
  resetSettingsCache()
  rmSync(configDir, { recursive: true, force: true })
  if (definedMacro) delete macroHost.MACRO
  else if (addedExplainer) delete macroHost.MACRO?.ISSUES_EXPLAINER
})

// gpt-4o on firstParty is the `default` family: the full prompt.
// claude-opus-5-5 is the anthropic family: the v2 (lean) prompt.
const FULL_MODEL = 'gpt-4o'
const LEAN_MODEL = 'claude-opus-5-5'

const STYLE: OutputStyleConfig = {
  name: 'Explainer',
  description: 'explains',
  prompt: 'STYLE-PROMPT-BODY',
  source: 'built-in',
} as OutputStyleConfig

function boundaryIndex(parts: string[]): number {
  return parts.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
}

describe('withoutSystemPromptMarkers', () => {
  test('drops both markers and keeps every other element in order', () => {
    expect(
      withoutSystemPromptMarkers([
        'a',
        SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
        'b',
        SYSTEM_PROMPT_SESSION_MARKER,
        'c',
      ]),
    ).toEqual(['a', 'b', 'c'])
  })
})

describe('getSystemPrompt — simple mode', () => {
  test('CLAUDIN_SIMPLE renders one element with the cwd and the session date', async () => {
    process.env.CLAUDIN_SIMPLE = '1'
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(parts).toHaveLength(1)
    expect(parts[0]).toContain(`CWD: ${getCwd()}`)
    expect(parts[0]).toContain(`Date: ${getSessionStartDate()}`)
    expect(memorySpy).not.toHaveBeenCalled()
  })
})

describe('getSystemPrompt — static prefix (full prompt)', () => {
  test('sections render in prompt order before the boundary', async () => {
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    const boundary = boundaryIndex(parts)
    expect(boundary).toBeGreaterThan(0)
    const statics = parts.slice(0, boundary)

    expect(statics[0]).toContain('You are an interactive agent that helps users with software engineering tasks.')
    expect(statics[1]).toBe(getHarnessSection())
    expect(statics[2]).toStartWith('Write code that reads like the surrounding code')
    expect(statics[2]).toContain(ISSUES_EXPLAINER)
    expect(statics[3]).toBe(PRONOUNS_SECTION)
    expect(statics[4]).toStartWith('For actions that are hard to reverse or outward-facing, confirm first')
    expect(statics[5]).toBe(PRIVACY_SECTION)
    expect(statics[6]).toStartWith('Before ending your turn, check your last paragraph.')
    expect(statics[6]).toContain('Before running a command that changes system state')
    expect(statics[7]).toStartWith('# Context management\n')
    expect(statics[7]).toContain("Don't wrap up early or hand off mid-task")
    expect(statics).toHaveLength(8)
  })

  test('the boundary is dropped when the global cache scope is off', async () => {
    process.env.CLAUDIN_DISABLE_GLOBAL_CACHE_SCOPE = '1'
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(parts).not.toContain(SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
    expect(parts.some(p => p.startsWith('# Context management'))).toBe(true)
  })

  test('no element is null', async () => {
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    for (const part of parts) expect(typeof part).toBe('string')
  })
})

describe('getSystemPrompt — v2 (lean) prompt', () => {
  // Under bun test TOOL_BATCHING_NUDGE folds to false, so the full harness
  // renders the same bytes as the v2 one here: only the turn discipline and
  // the response-chains wiring below tell the two shapes apart.
  test('the harness is buildHarnessItems(false) and the turn discipline is the lean one', async () => {
    const parts = await getSystemPrompt(ALL_TOOLS, LEAN_MODEL)
    const harness = ['# Harness', ...prependBullets(buildHarnessItems(false, false))].join('\n')
    expect(parts[1]).toBe(harness)
    expect(parts).toContain(LEAN_TURN_DISCIPLINE_SECTION)
    expect(parts.join('\n')).not.toContain('Before ending your turn, check your last paragraph.')
  })

  test('the lean harness reads the response-chains flag', async () => {
    process.env.CLAUDIN_RESPONSE_CHAINS = '1'
    const parts = await getSystemPrompt(ALL_TOOLS, LEAN_MODEL)
    expect(parts[1]).toBe(['# Harness', ...prependBullets(buildHarnessItems(false, true))].join('\n'))
  })

  test('the memory section is loaded with the lean flag', async () => {
    await getSystemPrompt(ALL_TOOLS, LEAN_MODEL)
    expect(memorySpy).toHaveBeenCalledWith(true)
    memorySpy.mockClear()
    clearSystemPromptSections()
    await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(memorySpy).toHaveBeenCalledWith(false)
  })
})

describe('getSystemPrompt — output style', () => {
  test('no style: the intro names software engineering and no style section renders', async () => {
    const text = (await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')
    expect(text).not.toContain('# Output Style:')
    expect(text).not.toContain('according to your "Output Style"')
  })

  test('a style rewrites the intro, adds its section and drops the coding line', async () => {
    outputStyleSpy.mockResolvedValue({ ...STYLE, keepCodingInstructions: false })
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(parts[0]).toContain(
      'You are an interactive agent that helps users according to your "Output Style" below',
    )
    expect(parts).toContain('# Output Style: Explainer\nSTYLE-PROMPT-BODY')
    expect(parts.indexOf('# Output Style: Explainer\nSTYLE-PROMPT-BODY')).toBeGreaterThan(boundaryIndex(parts))
    expect(parts.some(p => p.startsWith('Write code that reads like'))).toBe(false)
  })

  test('a style that keeps coding instructions keeps the coding line', async () => {
    outputStyleSpy.mockResolvedValue({ ...STYLE, keepCodingInstructions: true })
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(parts.some(p => p.startsWith('Write code that reads like'))).toBe(true)
  })
})

describe('getSystemPrompt — the Antigravity wording', () => {
  // The spy is the one beforeAll installed on tryGetActiveProvider; the
  // profile's base URL is all the gate reads. Read per call: at describe time
  // the export is still the real function.
  const tryGet = () => activeProvider.tryGetActiveProvider as unknown as ReturnType<typeof spyOn>
  const ANTIGRAVITY = { baseUrl: 'https://daily-cloudcode-pa.googleapis.com/v1internal' } as unknown as ReturnType<
    typeof activeProvider.tryGetActiveProvider
  >

  test('an Antigravity profile gets none of the four refused sentences, and the intro and harness in their place', async () => {
    tryGet().mockReturnValue(ANTIGRAVITY)
    try {
      const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
      const text = parts.join('\n')
      for (const blocked of BLOCKED_UPSTREAM_SENTENCES) expect(text).not.toContain(blocked)
      expect(text).not.toContain(CYBER_RISK_INSTRUCTION)
      expect(parts[0]).toContain('helps the user with software engineering work in this repository.')
      expect(parts[0]).toContain('Never defeat or bypass an access control')
      expect(parts[1]).toContain(ANTIGRAVITY_REMINDER_HARNESS_BULLET)
      expect(parts[1]).toContain(ANTIGRAVITY_PASTED_CONTENT_HARNESS_BULLET)
      // Everything else is the prompt any other provider gets.
      tryGet().mockReturnValue(null)
      const upstream = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
      expect(parts.slice(2)).toEqual(upstream.slice(2))
    } finally {
      tryGet().mockReturnValue(null)
    }
  })

  test('CLAUDIN_ANTIGRAVITY_PROMPT=0 restores the upstream sentences on Antigravity', async () => {
    process.env.CLAUDIN_ANTIGRAVITY_PROMPT = '0'
    tryGet().mockReturnValue(ANTIGRAVITY)
    try {
      const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
      expect(parts[0]).toContain('You are an interactive agent that helps users with software engineering tasks.')
      expect(parts[0]).toContain(CYBER_RISK_INSTRUCTION)
      expect(parts[1]).toContain(REMINDER_HARNESS_BULLET)
    } finally {
      tryGet().mockReturnValue(null)
    }
  })

  test('with an output style the Antigravity intro keeps the style sentence', async () => {
    outputStyleSpy.mockResolvedValue({ ...STYLE, keepCodingInstructions: false })
    tryGet().mockReturnValue(ANTIGRAVITY)
    try {
      const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
      expect(parts[0]).toContain('You are an interactive agent that helps the user according to your "Output Style" below')
      expect(parts[0]).not.toContain('software engineering tasks')
    } finally {
      tryGet().mockReturnValue(null)
    }
  })

  // The built-in Explanatory and Learning styles open with Claude Code's
  // earlier opener, sent in the output_style section, not the intro.
  const CLI_TOOL_OPENER = 'You are an interactive CLI tool that helps users with software engineering tasks.'
  const BUILT_IN_STYLES = [outputStyles.OUTPUT_STYLE_CONFIG.Explanatory!, outputStyles.OUTPUT_STYLE_CONFIG.Learning!]

  test("a built-in style loses Claude Code's opener on Antigravity and keeps the rest; other providers get it as is", async () => {
    for (const style of BUILT_IN_STYLES) {
      expect(style.prompt).toStartWith(CLI_TOOL_OPENER)
      outputStyleSpy.mockResolvedValue(style)
      clearSystemPromptSections()
      tryGet().mockReturnValue(ANTIGRAVITY)
      try {
        const text = (await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')
        expect(text).not.toContain(CLI_TOOL_OPENER)
        expect(text).toContain(style.prompt.slice(CLI_TOOL_OPENER.length))
      } finally {
        tryGet().mockReturnValue(null)
      }
      clearSystemPromptSections()
      expect((await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')).toContain(`# Output Style: ${style.name}\n${style.prompt}`)
    }
  })

  test('a /provider switch mid-session does not serve the style section rendered for the other host', async () => {
    const style = BUILT_IN_STYLES[0]!
    outputStyleSpy.mockResolvedValue(style)
    try {
      expect((await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')).toContain(style.prompt)
      tryGet().mockReturnValue(ANTIGRAVITY)
      expect((await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')).not.toContain(CLI_TOOL_OPENER)
      tryGet().mockReturnValue(null)
      expect((await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')).toContain(style.prompt)
    } finally {
      tryGet().mockReturnValue(null)
    }
  })
})

describe('getSystemPrompt — dynamic sections', () => {
  test('the language setting renders its section after the boundary', async () => {
    settingsSpy.mockReturnValue({ language: 'Klingon' })
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    const language = parts.findIndex(p => p.startsWith('# Language\n'))
    expect(language).toBeGreaterThan(boundaryIndex(parts))
    expect(parts[language]).toContain('Always respond in Klingon. Use Klingon for all explanations')
  })

  test('no language setting, no language section', async () => {
    const text = (await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')
    expect(text).not.toContain('# Language')
  })

  test('guidance, memory, env and the tool-results note follow the boundary in that order', async () => {
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL, ['/tmp/prompts-cover-extra'])
    const boundary = boundaryIndex(parts)
    const guidance = parts.findIndex(p => p.startsWith('# Session-specific guidance'))
    const memory = parts.indexOf(MEMORY_SENTINEL)
    const envSection = parts.findIndex(p => p.startsWith('# Environment'))
    const summarize = parts.findIndex(p => p.startsWith('When working with tool results, write down any important information'))
    expect(boundary).toBeGreaterThan(0)
    expect(guidance).toBe(boundary + 1)
    expect(memory).toBe(guidance + 1)
    expect(envSection).toBe(memory + 1)
    expect(summarize).toBeGreaterThan(envSection)
    expect(parts[envSection]).toContain('/tmp/prompts-cover-extra')
    expect(parts[guidance]).toBe(
      getSessionSpecificGuidanceSection(new Set(['Agent', 'AskUserQuestion', 'Skill']), [SKILL])!,
    )
  })

  test('the env section is computeSimpleEnvInfo for the model', async () => {
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(parts).toContain(await computeSimpleEnvInfo(FULL_MODEL))
  })

  test('the guidance section key carries the prompt shape: a switch to v2 is not served the full text', async () => {
    const full = (await getSystemPrompt(ALL_TOOLS, FULL_MODEL)).join('\n')
    // No section clear: only the cache key separates the two shapes.
    const lean = (await getSystemPrompt(ALL_TOOLS, LEAN_MODEL)).join('\n')
    expect(full).toContain('use the AskUserQuestion to ask them.')
    expect(lean).toContain("If you don't know why a tool call was denied, ask the user.")
    expect(lean).not.toContain('use the AskUserQuestion to ask them.')
  })

  test('the memory section key carries the prompt shape too', async () => {
    await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    memorySpy.mockClear()
    await getSystemPrompt(ALL_TOOLS, LEAN_MODEL)
    expect(memorySpy).toHaveBeenCalledWith(true)
  })
})

describe('getSystemPrompt — the per-session element', () => {
  test('full prompt: the scratchpad instructions come last, after the session marker', async () => {
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(parts.at(-2)).toBe(SYSTEM_PROMPT_SESSION_MARKER)
    expect(parts.at(-1)).toBe(getScratchpadInstructions()!)
  })

  test('v2 prompt: the scratchpad is the one-line env item', async () => {
    const parts = await getSystemPrompt(ALL_TOOLS, LEAN_MODEL)
    expect(parts.at(-2)).toBe(SYSTEM_PROMPT_SESSION_MARKER)
    expect(parts.at(-1)).toBe(getScratchpadEnvItem()!)
  })

  test('scratchpad off: no marker and no element', async () => {
    process.env.CLAUDIN_SCRATCHPAD = '0'
    const parts = await getSystemPrompt(ALL_TOOLS, FULL_MODEL)
    expect(parts).not.toContain(SYSTEM_PROMPT_SESSION_MARKER)
    expect(parts.join('\n')).not.toContain('Scratchpad')
  })
})

describe('scratchpad texts', () => {
  test('the instructions name the session directory and forbid /tmp', () => {
    const text = getScratchpadInstructions()!
    expect(text).toStartWith('# Scratchpad Directory\n')
    expect(text).toContain(`\`${getScratchpadDir()}\``)
    expect(text).toContain('Only use `/tmp` if the user explicitly requests it.')
  })

  test('the env item is one line naming the directory', () => {
    const item = getScratchpadEnvItem()!
    expect(item).toStartWith(`Scratchpad directory: ${getScratchpadDir()} — `)
    expect(item).not.toContain('\n')
  })

  test('both are null when the scratchpad is off', () => {
    process.env.CLAUDIN_SCRATCHPAD = '0'
    expect(getScratchpadInstructions()).toBeNull()
    expect(getScratchpadEnvItem()).toBeNull()
  })
})

describe('computeEnvInfo (sub-agent env block)', () => {
  test('renders the <env> block with cwd, git, platform, shell and OS version', async () => {
    const text = await computeEnvInfo(FULL_MODEL)
    expect(text).toStartWith('Here is useful information about the environment you are running in:\n<env>\n')
    expect(text).toContain(`Working directory: ${getCwd()}\n`)
    expect(text).toContain('Is directory a git repo: Yes\n')
    const shell = describeShell('/bin/bash', '/bin/bash', env.platform)
    expect(text).toContain(`Platform: ${env.platform}\nShell: ${shell}\nOS Version: ${getUnameSR()}\n</env>\n`)
    expect(text).not.toContain('Additional working directories')
  })

  test('a non-git directory says No', async () => {
    isGitSpy.mockResolvedValue(false)
    expect(await computeEnvInfo(FULL_MODEL)).toContain('Is directory a git repo: No\n')
  })

  test('additional directories get one comma-joined line before the platform', async () => {
    const text = await computeEnvInfo(FULL_MODEL, ['/a', '/b'])
    expect(text).toContain('Additional working directories: /a, /b\nPlatform: ')
  })

  test('an unknown model is named by id, with no cutoff line', async () => {
    const text = await computeEnvInfo('mystery-model-1')
    expect(text.endsWith('</env>\nYou are powered by the model mystery-model-1.')).toBe(true)
    expect(text).not.toContain('knowledge cutoff')
  })

  test('a Claude model gets its marketing name and its cutoff', async () => {
    const name = getMarketingNameForModel(LEAN_MODEL)
    expect(name).toBeTruthy()
    const text = await computeEnvInfo(LEAN_MODEL)
    expect(text).toContain(
      `</env>\nYou are powered by the model named ${name}. The exact model ID is ${LEAN_MODEL}.\n\nAssistant knowledge cutoff is June 2026.`,
    )
  })
})

describe('shell and OS lines', () => {
  test('the line names the shell commands run in, not a login shell they do not', async () => {
    env.platform = 'linux'
    expect(await computeEnvInfo(FULL_MODEL)).toContain('\nShell: bash\n')
    process.env.SHELL = '/usr/bin/fish'
    expect(await computeEnvInfo(FULL_MODEL)).toContain(
      "\nShell: bash (the user's login shell is /usr/bin/fish)\n",
    )
    expect(await computeSimpleEnvInfo(FULL_MODEL)).toContain(
      "\n - Shell: bash (the user's login shell is /usr/bin/fish)\n",
    )
    delete process.env.SHELL
    expect(await computeEnvInfo(FULL_MODEL)).toContain('\nShell: bash\n')
  })

  test('on Windows the shell line asks for Unix syntax', async () => {
    env.platform = 'win32'
    process.env.SHELL = '/bin/bash'
    expect(await computeEnvInfo(FULL_MODEL)).toContain(
      '\nShell: bash (use Unix shell syntax, not Windows — e.g., /dev/null not NUL, forward slashes in paths)\n',
    )
  })

  test('getUnameSR is uname -sr on POSIX and the friendly version on Windows', () => {
    env.platform = 'linux'
    expect(getUnameSR()).toBe(`${osType()} ${osRelease()}`)
    env.platform = 'win32'
    expect(getUnameSR()).toBe(`${osVersion()} ${osRelease()}`)
  })
})

describe('computeSimpleEnvInfo (main-thread env section)', () => {
  test('a worktree adds the stay-here line and the stash warning', async () => {
    const plain = await computeSimpleEnvInfo(FULL_MODEL)
    expect(plain).not.toContain('This is a git worktree')
    restoreWorktreeSession({
      originalCwd: '/repo',
      worktreePath: '/repo/.worktrees/x',
      worktreeName: 'x',
      sessionId: 'sess',
    } as never)
    const text = await computeSimpleEnvInfo(FULL_MODEL)
    expect(text).toContain(' - This is a git worktree — an isolated copy of the repository.')
    expect(text).toContain(` - ${WORKTREE_STASH_WARNING}`)
  })

  test('additional directories render as a heading and sub-bullets', async () => {
    const text = await computeSimpleEnvInfo(FULL_MODEL, ['/x', '/y'])
    expect(text).toContain(' - Additional working directories:\n  - /x\n  - /y\n')
  })

  test('the Claude list and fast mode ship only for an interactive firstParty Claude session', async () => {
    const claude = await computeSimpleEnvInfo(LEAN_MODEL)
    expect(claude).toContain('The most recent Claude models are the Claude 5 family.')
    expect(claude).toContain('Fast mode for Claudin uses Claude Opus')
    expect(claude).toContain('Assistant knowledge cutoff is June 2026.')

    const other = await computeSimpleEnvInfo(FULL_MODEL)
    expect(other).not.toContain('The most recent Claude models')
    expect(other).not.toContain('Fast mode for Claudin')
    expect(other).not.toContain('knowledge cutoff')

    setIsInteractive(false)
    const headless = await computeSimpleEnvInfo(LEAN_MODEL)
    expect(headless).toContain('The most recent Claude models')
    expect(headless).not.toContain('Fast mode for Claudin')
  })
})

describe('enhanceSystemPromptWithEnvDetails (fresh sub-agent)', () => {
  test('keeps the agent prompt first, then the Notes block, then the <env> block', async () => {
    const existing = ['AGENT-PROMPT-A', 'AGENT-PROMPT-B']
    const result = await enhanceSystemPromptWithEnvDetails(existing, FULL_MODEL, ['/extra'])
    expect(result.slice(0, 2)).toEqual(existing)
    expect(result[2]).toBe(buildSubagentNotes(true, null))
    expect(result[3]).toStartWith('Here is useful information about the environment you are running in:\n<env>\n')
    expect(result[3]).toContain('Additional working directories: /extra\n')
  })

  test('the Notes block follows the notes killswitch and the batching note', async () => {
    process.env.CLAUDIN_SUBAGENT_NOTES = '0'
    process.env.CLAUDIN_SUBAGENT_BATCHING = '1'
    const result = await enhanceSystemPromptWithEnvDetails([], FULL_MODEL, undefined, new Set(['Grep']))
    expect(result[0]).toBe(
      buildSubagentNotes(
        false,
        'Independent tool calls go in ONE response: they share a single request, while one call per response costs a request each.',
      ),
    )
  })

  test('the env block reflects the model', async () => {
    const result = await enhanceSystemPromptWithEnvDetails([], 'mystery-model-2')
    expect(result[1]).toContain('You are powered by the model mystery-model-2.')
  })
})

describe('getKnowledgeCutoff', () => {
  const CASES: Array<[string, string | null]> = [
    ['claude-fable-5-2', 'June 2026'],
    ['claude-fable-5-1', 'June 2026'],
    ['claude-fable-5', 'January 2026'],
    ['claude-opus-5-5', 'June 2026'],
    ['claude-opus-5', 'May 2026'],
    ['claude-sonnet-5-5', 'June 2026'],
    ['claude-sonnet-5', 'January 2026'],
    ['claude-sonnet-4-6', 'August 2025'],
    ['claude-opus-4-8', 'January 2026'],
    ['claude-opus-4-7', 'January 2026'],
    ['claude-opus-4-6', 'May 2025'],
    ['claude-opus-4-5', 'May 2025'],
    ['claude-haiku-5-5', 'June 2026'],
    ['claude-haiku-4-5', 'February 2025'],
    ['claude-opus-4-1', 'January 2025'],
    ['claude-sonnet-4-0', 'January 2025'],
    ['gpt-4o', null],
  ]
  for (const [model, cutoff] of CASES) {
    test(`${model} → ${cutoff}`, () => {
      expect(getKnowledgeCutoff(model)).toBe(cutoff)
    })
  }
})

describe('session guidance branches', () => {
  test('without the lean agent prompt, the multi-hop item delegates to a fresh agent', () => {
    const lean = spyOn(agentPrompt, 'isLeanAgentPromptEnabled').mockReturnValue(false)
    try {
      const text = getSessionSpecificGuidanceSection(new Set(['Agent']), [])!
      expect(text).toContain(
        'When the question needs more than 3 dependent searches — tracing a feature, mapping a subsystem, finding every call site — delegate instead (the Agent tool)',
      )
      // feature('FORK_SUBAGENT') is false under bun test: the fork-off arm.
      expect(text).toContain(' — it starts fresh, so give it a self-contained task description: the fan-out of Grep and Read stays there')
    } finally {
      lean.mockRestore()
    }
  })

  test('the ! <command> item is interactive-only', () => {
    expect(getSessionSpecificGuidanceSection(new Set(), [])).toContain('suggest they type `! <command>`')
    setIsInteractive(false)
    expect(getSessionSpecificGuidanceSection(new Set(), [])).toBeNull()
  })

  test('the skill item needs both a skill and the Skill tool', () => {
    const skillLine = '/<skill-name> (e.g., /commit) is shorthand'
    expect(getSessionSpecificGuidanceSection(new Set(['Skill']), [SKILL])).toContain(skillLine)
    expect(getSessionSpecificGuidanceSection(new Set(['Skill']), [])).not.toContain(skillLine)
    expect(getSessionSpecificGuidanceSection(new Set(), [SKILL])).not.toContain(skillLine)
  })

  test('embedded search tools are named as find/grep via Bash', () => {
    process.env.EMBEDDED_SEARCH_TOOLS = '1'
    const text = getSessionSpecificGuidanceSection(new Set(['Agent']), [])!
    expect(text).toContain('`find` or `grep` via the Bash tool')
  })
})
