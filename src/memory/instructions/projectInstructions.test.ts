import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'

import {
  findProjectInstructionFilePathInAncestors,
  FALLBACK_PROJECT_INSTRUCTION_FILE,
  getProjectInstructionFilePath,
  getProjectInstructionFilePaths,
  hasProjectInstructionFile,
  isProjectInstructionFileName,
  PRIMARY_PROJECT_INSTRUCTION_FILE,
} from 'src/memory/instructions/projectInstructions.js'
import * as settingsModule from 'src/platform/settings/settings.js'

let settingsSpy: ReturnType<typeof spyOn> | null = null

function readForeignAgents(foreignAgents: string[] | undefined): void {
  settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue(
    (foreignAgents === undefined ? {} : { foreignAgents }) as never,
  )
}

afterEach(() => {
  settingsSpy?.mockRestore()
  settingsSpy = null
})

describe('projectInstructions', () => {
  test('prefers AGENTS.md over CLAUDE.md for root project instructions', () => {
    const dir = '/repo'
    const existingPaths = new Set([
      join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE),
      join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE),
    ])

    const filePath = getProjectInstructionFilePath(
      dir,
      path => existingPaths.has(path),
    )

    expect(filePath).toBe(join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE))
  })

  test('falls back to CLAUDE.md when AGENTS.md is absent', () => {
    const dir = '/repo'
    const existingPaths = new Set([join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE)])

    const filePath = getProjectInstructionFilePath(
      dir,
      path => existingPaths.has(path),
    )

    expect(filePath).toBe(join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE))
  })

  test('with no agent read in place, the candidates are AGENTS.md and CLAUDE.md', () => {
    readForeignAgents([])
    const dir = '/repo'

    expect(getProjectInstructionFilePaths(dir)).toEqual([
      join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE),
      join(dir, FALLBACK_PROJECT_INSTRUCTION_FILE),
    ])
  })

  test('detects whether a repo instruction file exists', () => {
    const dir = '/repo'
    const existingPaths = new Set([join(dir, PRIMARY_PROJECT_INSTRUCTION_FILE)])

    expect(hasProjectInstructionFile(dir, path => existingPaths.has(path))).toBe(
      true,
    )
    expect(hasProjectInstructionFile(dir, () => false)).toBe(false)
  })

  test('recognizes AGENTS.md as a root instruction filename', () => {
    expect(isProjectInstructionFileName(PRIMARY_PROJECT_INSTRUCTION_FILE)).toBe(
      true,
    )
    expect(isProjectInstructionFileName(FALLBACK_PROJECT_INSTRUCTION_FILE)).toBe(
      true,
    )
    expect(isProjectInstructionFileName('README.md')).toBe(false)
  })

  test('finds repo instructions in ancestor directories', () => {
    const repoDir = '/repo'
    const nestedDir = join(repoDir, 'packages', 'app')
    const existingPaths = new Set([join(repoDir, PRIMARY_PROJECT_INSTRUCTION_FILE)])

    expect(
      findProjectInstructionFilePathInAncestors(
        nestedDir,
        path => existingPaths.has(path),
      ),
    ).toBe(join(repoDir, PRIMARY_PROJECT_INSTRUCTION_FILE))
  })

  test('prefers the closest ancestor project instruction file', () => {
    const repoDir = '/repo'
    const nestedProjectDir = join(repoDir, 'packages', 'app')
    const existingPaths = new Set([
      join(repoDir, PRIMARY_PROJECT_INSTRUCTION_FILE),
      join(nestedProjectDir, FALLBACK_PROJECT_INSTRUCTION_FILE),
    ])

    expect(
      findProjectInstructionFilePathInAncestors(
        join(nestedProjectDir, 'src'),
        path => existingPaths.has(path),
      ),
    ).toBe(join(nestedProjectDir, FALLBACK_PROJECT_INSTRUCTION_FILE))
  })

  test('returns null when no ancestor repo instruction file exists', () => {
    expect(
      findProjectInstructionFilePathInAncestors('/repo/packages/app', () => false),
    ).toBeNull()
  })
})

describe('projectInstructions — other agents\u2019 instruction files', () => {
  const dir = '/repo'

  test('follow AGENTS.md and CLAUDE.md, in registry order', () => {
    readForeignAgents(undefined)
    expect(getProjectInstructionFilePaths(dir)).toEqual([
      join(dir, 'AGENTS.md'),
      join(dir, 'CLAUDE.md'),
      join(dir, '.claude', 'CLAUDE.md'),
      join(dir, '.openclaude', 'CLAUDE.md'),
      join(dir, 'GEMINI.md'),
      join(dir, 'QWEN.md'),
    ])
  })

  test('AGENTS.md wins over every one of them', () => {
    readForeignAgents(undefined)
    const existing = new Set([
      join(dir, 'AGENTS.md'),
      join(dir, '.claude', 'CLAUDE.md'),
      join(dir, 'GEMINI.md'),
      join(dir, 'QWEN.md'),
    ])
    expect(getProjectInstructionFilePath(dir, path => existing.has(path))).toBe(
      join(dir, 'AGENTS.md'),
    )
  })

  test('the first that exists loads when AGENTS.md and CLAUDE.md are absent', () => {
    readForeignAgents(undefined)
    const existing = new Set([join(dir, 'GEMINI.md'), join(dir, 'QWEN.md')])
    expect(getProjectInstructionFilePath(dir, path => existing.has(path))).toBe(
      join(dir, 'GEMINI.md'),
    )
    expect(hasProjectInstructionFile(dir, path => existing.has(path))).toBe(true)
  })

  test('a disabled agent\u2019s file is not a candidate', () => {
    readForeignAgents(['qwen'])
    const existing = new Set([join(dir, 'GEMINI.md')])
    expect(hasProjectInstructionFile(dir, path => existing.has(path))).toBe(false)
  })

  test('with nothing on disk, the path to create is still CLAUDE.md', () => {
    readForeignAgents(undefined)
    expect(getProjectInstructionFilePath(dir, () => false)).toBe(
      join(dir, 'CLAUDE.md'),
    )
  })

  test('GEMINI.md and QWEN.md are recognised by name', () => {
    expect(isProjectInstructionFileName('GEMINI.md')).toBe(true)
    expect(isProjectInstructionFileName('QWEN.md')).toBe(true)
  })
})
