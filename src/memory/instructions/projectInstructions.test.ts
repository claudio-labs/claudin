import { describe, expect, test } from 'bun:test'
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

  test('without other agents\u2019 files, the candidates are AGENTS.md and CLAUDE.md', () => {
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
  const foreign = (at: string) => [
    join(at, '.claude', 'CLAUDE.md'),
    join(at, 'GEMINI.md'),
    join(at, 'QWEN.md'),
  ]

  test('follow AGENTS.md and CLAUDE.md, in the order given', () => {
    expect(getProjectInstructionFilePaths(dir, foreign)).toEqual([
      join(dir, 'AGENTS.md'),
      join(dir, 'CLAUDE.md'),
      join(dir, '.claude', 'CLAUDE.md'),
      join(dir, 'GEMINI.md'),
      join(dir, 'QWEN.md'),
    ])
  })

  test('AGENTS.md wins over every one of them', () => {
    const existing = new Set([
      join(dir, 'AGENTS.md'),
      join(dir, '.claude', 'CLAUDE.md'),
      join(dir, 'GEMINI.md'),
      join(dir, 'QWEN.md'),
    ])
    expect(getProjectInstructionFilePath(dir, path => existing.has(path), foreign)).toBe(
      join(dir, 'AGENTS.md'),
    )
  })

  test('the first that exists loads when AGENTS.md and CLAUDE.md are absent', () => {
    const existing = new Set([join(dir, 'GEMINI.md'), join(dir, 'QWEN.md')])
    expect(getProjectInstructionFilePath(dir, path => existing.has(path), foreign)).toBe(
      join(dir, 'GEMINI.md'),
    )
    expect(hasProjectInstructionFile(dir, path => existing.has(path), foreign)).toBe(true)
    expect(
      findProjectInstructionFilePathInAncestors(join(dir, 'src'), path => existing.has(path), foreign),
    ).toBe(join(dir, 'GEMINI.md'))
  })

  test('a caller that passes none sees only ours', () => {
    const existing = new Set([join(dir, 'GEMINI.md')])
    expect(hasProjectInstructionFile(dir, path => existing.has(path))).toBe(false)
  })

  test('with nothing on disk, the path to create is still CLAUDE.md', () => {
    expect(getProjectInstructionFilePath(dir, () => false, foreign)).toBe(
      join(dir, 'CLAUDE.md'),
    )
  })

  test('only our own names are recognised by name', () => {
    expect(isProjectInstructionFileName('GEMINI.md')).toBe(false)
    expect(isProjectInstructionFileName('QWEN.md')).toBe(false)
  })
})
