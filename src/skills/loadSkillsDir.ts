import { realpath } from 'fs/promises'
import ignore from 'ignore'
import memoize from 'lodash-es/memoize.js'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  sep as pathSep,
  relative,
} from 'path'
import {
  getAdditionalDirectoriesForClaudeMd,
  getOriginalCwd,
  getSessionId,
} from 'src/platform/bootstrap/state.js'
import { roughTokenCountEstimation } from 'src/agent/context/tokenEstimation.js'
import type { Command, PromptCommand } from 'src/shared/types/command.js'
import {
  parseArgumentNames,
  substituteArguments,
} from 'src/commands/argumentSubstitution.js'
import { logForDebugging } from 'src/shared/debug.js'
import {
  EFFORT_LEVELS,
  type EffortValue,
  parseEffortValue,
} from 'src/providers/effort/effort.js'
import {
  getClaudinConfigHomeDir,
  isBareMode,
  isEnvTruthy,
} from 'src/shared/envUtils.js'
import { isENOENT, isFsInaccessible } from 'src/shared/errors.js'
import {
  coerceDescriptionToString,
  type FrontmatterData,
  type FrontmatterShell,
  parseBooleanFrontmatter,
  parseFrontmatter,
  parseShellFrontmatter,
  splitPathInFrontmatter,
} from 'src/shared/frontmatterParser.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { isPathGitignored } from 'src/vcs/git/gitignore.js'
import { logError } from 'src/shared/log.js'
import {
  extractDescriptionFromMarkdown,
  getProjectDirEntriesUpToHome,
  getProjectLevelsUpToHome,
  loadMarkdownFilesForSubdir,
  markdownHash,
  type MarkdownFile,
  parseSlashCommandToolsFromFrontmatter,
  withoutShadowed,
} from 'src/memory/instructions/markdownConfigLoader.js'
import { parseUserSpecifiedModel } from 'src/providers/model/model.js'
import { executeShellCommandsInPrompt } from 'src/shared/proc/promptShellExecution.js'
import type { SettingSource } from 'src/platform/settings/constants.js'
import { isSettingSourceEnabled } from 'src/platform/settings/constants.js'
import { getManagedFilePath } from 'src/platform/settings/managedPath.js'
import { isRestrictedToPluginOnly } from 'src/platform/settings/pluginOnlyPolicy.js'
import { HooksSchema, type HooksSettings } from 'src/platform/settings/types.js'
import { createSignal } from 'src/shared/signal.js'
import { registerMCPSkillBuilders } from 'src/skills/mcpSkillBuilders.js'
import { nameScopedSkills, scopedSkillKey, type ScopedSkill } from 'src/skills/scopedSkills.js'
import {
  markClaudeHooks,
  translateClaudeSkillVars,
} from 'src/platform/foreignConfig/claudeVars.js'
import {
  contentHash,
  dedupeForeign,
  dropShadowed,
} from 'src/platform/foreignConfig/dedupe.js'
import {
  clearForeignConfigCaches,
  speaksClaudeVars,
  translatedAt,
  verbatimDirsAt,
  type Origin,
} from 'src/platform/foreignConfig/inPlace.js'

export type LoadedFrom =
  | 'commands_DEPRECATED'
  | 'skills'
  | 'plugin'
  | 'managed'
  | 'bundled'
  | 'mcp'

/**
 * Returns a claudin config directory path for a given source.
 */
export function getSkillsPath(
  source: SettingSource | 'plugin',
  dir: 'skills' | 'commands',
): string {
  switch (source) {
    case 'policySettings':
      return join(getManagedFilePath(), '.claudin', dir)
    case 'userSettings':
      return join(getClaudinConfigHomeDir(), dir)
    case 'projectSettings':
      return `.claudin/${dir}`
    case 'plugin':
      return 'plugin'
    default:
      return ''
  }
}

/**
 * Estimates token count for a skill based on frontmatter only
 * (name, description, whenToUse) since full content is only loaded on invocation.
 */
export function estimateSkillFrontmatterTokens(skill: Command): number {
  const frontmatterText = [skill.name, skill.description, skill.whenToUse]
    .filter(Boolean)
    .join(' ')
  return roughTokenCountEstimation(frontmatterText)
}

/**
 * Gets a unique identifier for a file by resolving symlinks to a canonical path.
 * This allows detection of duplicate files accessed through different paths
 * (e.g., via symlinks or overlapping parent directories).
 * Returns null if the file doesn't exist or can't be resolved.
 *
 * Uses realpath to resolve symlinks, which is filesystem-agnostic and avoids
 * issues with filesystems that report unreliable inode values (e.g., inode 0 on
 * some virtual/container/NFS filesystems, or precision loss on ExFAT).
 * See: https://github.com/anthropics/claude-code/issues/13893
 */
async function getFileIdentity(filePath: string): Promise<string | null> {
  try {
    return await realpath(filePath)
  } catch {
    return null
  }
}

// Internal type to track skill with its file path for deduplication
type SkillWithPath = {
  skill: Command
  filePath: string
  /** The agent whose directory it was read from in place; absent for ours. */
  origin?: Origin
  /** The project directory it belongs to; absent outside the project walk. */
  level?: string
  /** A digest of what it was read from, for the copy check. */
  hash?: string
}

/**
 * What reading a skill or command from another agent's directory changes:
 * it is tagged with the agent, and a Claude Code file gets its variable names
 * translated and its hooks run with Claude Code's project-dir variable
 * (`claudeVars.ts`).
 */
function inPlaceAdjustments(
  origin: Origin,
  markdownContent: string,
  hooks: HooksSettings | undefined,
): {
  markdownContent: string
  hooks: HooksSettings | undefined
  foreignAgent?: string
} {
  if (!origin) return { markdownContent, hooks }
  if (!speaksClaudeVars(origin)) {
    return { markdownContent, hooks, foreignAgent: origin }
  }
  return {
    markdownContent: translateClaudeSkillVars(markdownContent),
    hooks: hooks && markClaudeHooks(hooks),
    foreignAgent: origin,
  }
}

/**
 * Parse and validate hooks from frontmatter.
 * Returns undefined if hooks are not defined or invalid.
 */
function parseHooksFromFrontmatter(
  frontmatter: FrontmatterData,
  skillName: string,
): HooksSettings | undefined {
  if (!frontmatter.hooks) {
    return undefined
  }

  const result = HooksSchema().safeParse(frontmatter.hooks)
  if (!result.success) {
    logForDebugging(
      `Invalid hooks in skill '${skillName}': ${result.error.message}`,
    )
    return undefined
  }

  return result.data
}

/**
 * Parse paths frontmatter from a skill, using the same format as CLAUDE.md rules.
 * Returns undefined if no paths are specified or if all patterns are match-all.
 */
function parseSkillPaths(frontmatter: FrontmatterData): string[] | undefined {
  if (!frontmatter.paths) {
    return undefined
  }

  const patterns = splitPathInFrontmatter(frontmatter.paths)
    .map(pattern => {
      // Remove /** suffix - ignore library treats 'path' as matching both
      // the path itself and everything inside it
      return pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern
    })
    .filter((p: string) => p.length > 0)

  // If all patterns are ** (match-all), treat as no paths (undefined)
  if (patterns.length === 0 || patterns.every((p: string) => p === '**')) {
    return undefined
  }

  return patterns
}

/**
 * Parses all skill frontmatter fields that are shared between file-based and
 * MCP skill loading. Caller supplies the resolved skill name and the
 * source/loadedFrom/baseDir/paths fields separately.
 */
export function parseSkillFrontmatterFields(
  frontmatter: FrontmatterData,
  markdownContent: string,
  resolvedName: string,
  descriptionFallbackLabel: 'Skill' | 'Custom command' = 'Skill',
): {
  displayName: string | undefined
  description: string
  hasUserSpecifiedDescription: boolean
  allowedTools: string[]
  argumentHint: string | undefined
  argumentNames: string[]
  whenToUse: string | undefined
  version: string | undefined
  model: ReturnType<typeof parseUserSpecifiedModel> | undefined
  disableModelInvocation: boolean
  userInvocable: boolean
  hooks: HooksSettings | undefined
  executionContext: 'fork' | undefined
  agent: string | undefined
  background: boolean | undefined
  effort: EffortValue | undefined
  shell: FrontmatterShell | undefined
} {
  const validatedDescription = coerceDescriptionToString(
    frontmatter.description,
    resolvedName,
  )
  const description =
    validatedDescription ??
    extractDescriptionFromMarkdown(markdownContent, descriptionFallbackLabel)

  const userInvocable =
    frontmatter['user-invocable'] === undefined
      ? true
      : parseBooleanFrontmatter(frontmatter['user-invocable'])

  const model =
    frontmatter.model === 'inherit'
      ? undefined
      : frontmatter.model
        ? parseUserSpecifiedModel(frontmatter.model as string)
        : undefined

  const effortRaw = frontmatter['effort']
  const effort =
    effortRaw !== undefined ? parseEffortValue(effortRaw) : undefined
  if (effortRaw !== undefined && effort === undefined) {
    logForDebugging(
      `Skill ${resolvedName} has invalid effort '${effortRaw}'. Valid options: ${EFFORT_LEVELS.join(', ')} or an integer`,
    )
  }

  return {
    displayName:
      frontmatter.name != null ? String(frontmatter.name) : undefined,
    description,
    hasUserSpecifiedDescription: validatedDescription !== null,
    allowedTools: parseSlashCommandToolsFromFrontmatter(
      frontmatter['allowed-tools'],
    ),
    argumentHint:
      frontmatter['argument-hint'] != null
        ? String(frontmatter['argument-hint'])
        : undefined,
    argumentNames: parseArgumentNames(
      frontmatter.arguments as string | string[] | undefined,
    ),
    whenToUse: frontmatter.when_to_use as string | undefined,
    version: frontmatter.version as string | undefined,
    model,
    disableModelInvocation: parseBooleanFrontmatter(
      frontmatter['disable-model-invocation'],
    ),
    userInvocable,
    hooks: parseHooksFromFrontmatter(frontmatter, resolvedName),
    executionContext: frontmatter.context === 'fork' ? 'fork' : undefined,
    agent: frontmatter.agent as string | undefined,
    background:
      frontmatter.background === undefined
        ? undefined
        : parseBooleanFrontmatter(frontmatter.background),
    effort,
    shell: parseShellFrontmatter(frontmatter.shell, resolvedName),
  }
}

/**
 * Creates a skill command from parsed data
 */
export function createSkillCommand({
  skillName,
  displayName,
  description,
  hasUserSpecifiedDescription,
  markdownContent,
  allowedTools,
  argumentHint,
  argumentNames,
  whenToUse,
  version,
  model,
  disableModelInvocation,
  userInvocable,
  source,
  baseDir,
  loadedFrom,
  hooks,
  executionContext,
  agent,
  background,
  paths,
  effort,
  shell,
  foreignAgent,
}: {
  skillName: string
  displayName: string | undefined
  description: string
  hasUserSpecifiedDescription: boolean
  markdownContent: string
  allowedTools: string[]
  argumentHint: string | undefined
  argumentNames: string[]
  whenToUse: string | undefined
  version: string | undefined
  model: string | undefined
  disableModelInvocation: boolean
  userInvocable: boolean
  source: PromptCommand['source']
  baseDir: string | undefined
  loadedFrom: LoadedFrom
  hooks: HooksSettings | undefined
  executionContext: 'inline' | 'fork' | undefined
  agent: string | undefined
  background?: boolean
  paths: string[] | undefined
  effort: EffortValue | undefined
  shell: FrontmatterShell | undefined
  foreignAgent?: string
}): Command {
  // Security: an MCP skill is written by a remote server. Its `allowed-tools`
  // would be granted without a prompt for the rest of the turn, and its
  // `hooks` would run shell commands on this machine, so neither is honored.
  const isRemote = loadedFrom === 'mcp'
  return {
    type: 'prompt',
    name: skillName,
    description,
    hasUserSpecifiedDescription,
    allowedTools: isRemote ? [] : allowedTools,
    argumentHint,
    argNames: argumentNames.length > 0 ? argumentNames : undefined,
    whenToUse,
    version,
    model,
    disableModelInvocation,
    userInvocable,
    context: executionContext,
    agent,
    background,
    effort,
    paths,
    contentLength: markdownContent.length,
    isHidden: !userInvocable,
    progressMessage: 'running',
    userFacingName(): string {
      return displayName || skillName
    },
    source,
    loadedFrom,
    hooks: isRemote ? undefined : hooks,
    skillRoot: baseDir,
    ...(foreignAgent ? { foreignAgent } : {}),
    async getPromptForCommand(args, toolUseContext) {
      let finalContent = baseDir
        ? `Base directory for this skill: ${baseDir}\n\n${markdownContent}`
        : markdownContent

      finalContent = substituteArguments(
        finalContent,
        args,
        true,
        argumentNames,
      )

      // Replace ${CLAUDIN_SKILL_DIR} with the skill's own directory so bash
      // injection (!`...`) can reference bundled scripts. Normalize backslashes
      // to forward slashes on Windows so shell commands don't treat them as escapes.
      if (baseDir) {
        const skillDir =
          process.platform === 'win32' ? baseDir.replace(/\\/g, '/') : baseDir
        finalContent = finalContent.replace(/\$\{CLAUDIN_SKILL_DIR\}/g, skillDir)
      }

      // Replace ${CLAUDIN_SESSION_ID} with the current session ID
      finalContent = finalContent.replace(
        /\$\{CLAUDIN_SESSION_ID\}/g,
        getSessionId(),
      )

      // Security: MCP skills are remote and untrusted — never execute inline
      // shell commands (!`…` / ```! … ```) from their markdown body.
      // ${CLAUDIN_SKILL_DIR} is meaningless for MCP skills anyway.
      if (!isRemote) {
        finalContent = await executeShellCommandsInPrompt(
          finalContent,
          {
            ...toolUseContext,
            getAppState() {
              const appState = toolUseContext.getAppState()
              return {
                ...appState,
                toolPermissionContext: {
                  ...appState.toolPermissionContext,
                  alwaysAllowRules: {
                    ...appState.toolPermissionContext.alwaysAllowRules,
                    command: allowedTools,
                  },
                },
              }
            },
          },
          `/${skillName}`,
          shell,
        )
      }

      return [{ type: 'text', text: finalContent }]
    },
  } satisfies Command
}

/**
 * Recursively finds nested SKILL.md files under a /skills/ directory.
 * Ignores markdown files placed directly in the root /skills/ directory.
 */
export async function findSkillMarkdownFiles(basePath: string): Promise<string[]> {
  const fs = getFsImplementation()
  const visitedDirs = new Set<string>()
  const skillFiles: string[] = []

  async function walk(skillDirPath: string): Promise<void> {
    const dirId = await getFileIdentity(skillDirPath)
    if (dirId && visitedDirs.has(dirId)) {
      return
    }
    if (dirId) {
      visitedDirs.add(dirId)
    }

    let entries
    try {
      entries = await fs.readdir(skillDirPath)
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) {
        logForDebugging(`[skills] failed to read directory ${skillDirPath}: ${e}`, {
          level: 'warn',
        })
      }
      return
    }

    const childDirs: string[] = []
    for (const entry of entries) {
      const entryPath = join(skillDirPath, entry.name)

      if (isSkillFile(entryPath)) {
        skillFiles.push(entryPath)
        continue
      }

      if (entry.isDirectory()) {
        childDirs.push(entryPath)
        continue
      }

      if (entry.isSymbolicLink()) {
        try {
          if ((await fs.stat(entryPath)).isDirectory()) {
            childDirs.push(entryPath)
          }
        } catch (e: unknown) {
          if (!isENOENT(e) && !isFsInaccessible(e)) {
            logForDebugging(`[skills] failed to stat ${entryPath}: ${e}`, {
              level: 'warn',
            })
          }
        }
      }
    }

    await Promise.all(childDirs.map(walk))
  }

  let entries
  try {
    entries = await fs.readdir(basePath)
  } catch (e: unknown) {
    if (!isFsInaccessible(e)) logError(e)
    return []
  }

  const topLevelDirs: string[] = []
  for (const entry of entries) {
    const entryPath = join(basePath, entry.name)

    if (entry.isDirectory()) {
      topLevelDirs.push(entryPath)
      continue
    }

    if (entry.isSymbolicLink()) {
      try {
        if ((await fs.stat(entryPath)).isDirectory()) {
          topLevelDirs.push(entryPath)
        }
      } catch (e: unknown) {
        if (!isENOENT(e) && !isFsInaccessible(e)) {
          logForDebugging(`[skills] failed to stat ${entryPath}: ${e}`, {
            level: 'warn',
          })
        }
      }
    }
  }

  await Promise.all(topLevelDirs.map(walk))
  skillFiles.sort()
  return skillFiles
}

/**
 * Loads skills from a /skills/ directory path.
 * Supports nested directory format: category/skill/SKILL.md
 */
async function loadSkillsFromSkillsDir(
  basePath: string,
  source: SettingSource,
  origin?: Origin,
  level?: string,
): Promise<SkillWithPath[]> {
  const fs = getFsImplementation()
  const skillFiles = await findSkillMarkdownFiles(basePath)

  const results = await Promise.all(
    skillFiles.map(async (skillFilePath): Promise<SkillWithPath | null> => {
      try {
        const skillDirPath = dirname(skillFilePath)

        let content: string
        try {
          content = await fs.readFile(skillFilePath, { encoding: 'utf-8' })
        } catch (e: unknown) {
          // SKILL.md doesn't exist, skip this entry. Log non-ENOENT errors
          // (EACCES/EPERM/EIO) so permission/IO problems are diagnosable.
          if (!isENOENT(e)) {
            logForDebugging(`[skills] failed to read ${skillFilePath}: ${e}`, {
              level: 'warn',
            })
          }
          return null
        }

        const { frontmatter, content: markdownContent } = parseFrontmatter(
          content,
          skillFilePath,
        )

        const skillName = getSkillCommandName(skillFilePath, basePath)
        const parsed = parseSkillFrontmatterFields(
          frontmatter,
          markdownContent,
          skillName,
        )
        const paths = parseSkillPaths(frontmatter)

        return {
          skill: createSkillCommand({
            ...parsed,
            ...inPlaceAdjustments(origin, markdownContent, parsed.hooks),
            skillName,
            source,
            baseDir: skillDirPath,
            loadedFrom: 'skills',
            paths,
          }),
          filePath: skillFilePath,
          origin,
          level,
          hash: contentHash(content),
        }
      } catch (error) {
        logError(error)
        return null
      }
    }),
  )

  return results.filter((r): r is SkillWithPath => r !== null)
}

// --- Legacy /commands/ loader ---

export function isSkillFile(filePath: string): boolean {
  return /^skill\.md$/i.test(basename(filePath))
}

/**
 * Transforms markdown files to handle "skill" commands in legacy /commands/ folder.
 * When a SKILL.md file exists in a directory, only that file is loaded
 * and it takes the name of its parent directory.
 */
function transformSkillFiles(files: MarkdownFile[]): MarkdownFile[] {
  const filesByDir = new Map<string, MarkdownFile[]>()

  for (const file of files) {
    const dir = dirname(file.filePath)
    const dirFiles = filesByDir.get(dir) ?? []
    dirFiles.push(file)
    filesByDir.set(dir, dirFiles)
  }

  const result: MarkdownFile[] = []

  for (const [dir, dirFiles] of filesByDir) {
    const skillFiles = dirFiles.filter(f => isSkillFile(f.filePath))
    if (skillFiles.length > 0) {
      const skillFile = skillFiles[0]!
      if (skillFiles.length > 1) {
        logForDebugging(
          `Multiple skill files found in ${dir}, using ${basename(skillFile.filePath)}`,
        )
      }
      result.push(skillFile)
    } else {
      result.push(...dirFiles)
    }
  }

  return result
}

function buildNamespace(targetDir: string, baseDir: string): string {
  const normalizedBaseDir = baseDir.endsWith(pathSep)
    ? baseDir.slice(0, -1)
    : baseDir

  if (targetDir === normalizedBaseDir) {
    return ''
  }

  const relativePath = targetDir.slice(normalizedBaseDir.length + 1)
  return relativePath ? relativePath.split(pathSep).join(':') : ''
}

export function getSkillCommandName(filePath: string, baseDir: string): string {
  const skillDirectory = dirname(filePath)
  const parentOfSkillDir = dirname(skillDirectory)
  const commandBaseName = basename(skillDirectory)

  const namespace = buildNamespace(parentOfSkillDir, baseDir)
  return namespace ? `${namespace}:${commandBaseName}` : commandBaseName
}

export function getRegularCommandName(filePath: string, baseDir: string): string {
  const fileName = basename(filePath)
  const fileDirectory = dirname(filePath)
  const commandBaseName = fileName.replace(/\.md$/, '')

  const namespace = buildNamespace(fileDirectory, baseDir)
  return namespace ? `${namespace}:${commandBaseName}` : commandBaseName
}

function getCommandName(file: MarkdownFile): string {
  const isSkill = isSkillFile(file.filePath)
  return isSkill
    ? getSkillCommandName(file.filePath, file.baseDir)
    : getRegularCommandName(file.filePath, file.baseDir)
}

/**
 * Loads skills from legacy /commands/ directories.
 * Supports both directory format (SKILL.md) and single .md file format.
 * Commands from /commands/ default to user-invocable: true
 */
async function loadSkillsFromCommandsDir(
  cwd: string,
): Promise<SkillWithPath[]> {
  try {
    const markdownFiles = await loadMarkdownFilesForSubdir('commands', cwd)
    const processedFiles = transformSkillFiles(markdownFiles)
    const levelByDir = new Map(
      getProjectDirEntriesUpToHome('commands', cwd).map(entry => [
        entry.path,
        entry.level,
      ]),
    )

    const skills: SkillWithPath[] = []

    for (const {
      baseDir,
      filePath,
      frontmatter,
      content,
      source,
      origin,
    } of processedFiles) {
      try {
        const isSkillFormat = isSkillFile(filePath)
        const skillDirectory = isSkillFormat ? dirname(filePath) : undefined
        const cmdName = getCommandName({
          baseDir,
          filePath,
          frontmatter,
          content,
          source,
        })

        const parsed = parseSkillFrontmatterFields(
          frontmatter,
          content,
          cmdName,
          'Custom command',
        )

        skills.push({
          skill: createSkillCommand({
            ...parsed,
            ...inPlaceAdjustments(origin, content, parsed.hooks),
            skillName: cmdName,
            displayName: undefined,
            source,
            baseDir: skillDirectory,
            loadedFrom: 'commands_DEPRECATED',
            paths: undefined,
          }),
          filePath,
          origin,
          level: levelByDir.get(baseDir),
          hash: markdownHash(frontmatter, content),
        })
      } catch (error) {
        logError(error)
      }
    }

    return [...skills, ...translatedCommands(cwd, skills)]
  } catch (error) {
    logError(error)
    return []
  }
}

/**
 * Other agents' commands in a format of their own (opencode, Gemini, Qwen),
 * translated at each level of the project walk. A command a file at the same
 * level already defines wins, so these only fill names nothing else has.
 */
function translatedCommands(
  cwd: string,
  fromFiles: readonly SkillWithPath[],
): SkillWithPath[] {
  if (!isSettingSourceEnabled('projectSettings')) return []
  const takenAt = (level: string, name: string): boolean =>
    fromFiles.some(
      entry => entry.skill.name === name && entry.level === level,
    )

  const skills: SkillWithPath[] = []
  for (const level of getProjectLevelsUpToHome(cwd)) {
    for (const item of translatedAt(level).items) {
      if (item.kind !== 'command') continue
      if (takenAt(level, item.name)) {
        logForDebugging(`[foreign-config] shadow: ${item.source}`)
        continue
      }
      const { frontmatter, content } = parseFrontmatter(item.markdown, item.source)
      const parsed = parseSkillFrontmatterFields(
        frontmatter,
        content,
        item.name,
        'Custom command',
      )
      skills.push({
        skill: createSkillCommand({
          ...parsed,
          ...inPlaceAdjustments(item.agent, content, parsed.hooks),
          skillName: item.name,
          displayName: undefined,
          source: 'projectSettings',
          baseDir: undefined,
          loadedFrom: 'commands_DEPRECATED',
          paths: undefined,
        }),
        filePath: item.source,
        origin: item.agent,
        level,
        hash: markdownHash(frontmatter, content),
      })
    }
  }
  return skills
}

/**
 * Skills another agent keeps in a format of its own — a Cursor rule loaded by
 * its description or only on request — translated at each level of the
 * project walk.
 */
function translatedSkills(cwd: string): SkillWithPath[] {
  const skills: SkillWithPath[] = []
  for (const level of getProjectLevelsUpToHome(cwd)) {
    for (const item of translatedAt(level).items) {
      if (item.kind !== 'skill') continue
      const { frontmatter, content } = parseFrontmatter(item.markdown, item.source)
      const parsed = parseSkillFrontmatterFields(frontmatter, content, item.name)
      skills.push({
        skill: createSkillCommand({
          ...parsed,
          ...inPlaceAdjustments(item.agent, content, parsed.hooks),
          skillName: item.name,
          source: 'projectSettings',
          baseDir: undefined,
          loadedFrom: 'skills',
          paths: undefined,
        }),
        filePath: item.source,
        origin: item.agent,
        level,
        hash: contentHash(item.markdown),
      })
    }
  }
  return skills
}

/**
 * Loads all skills from both /skills/ and legacy /commands/ directories.
 *
 * Skills from /skills/ directories:
 * - Only support directory format: skill-name/SKILL.md
 * - Default to user-invocable: true (can opt-out with user-invocable: false)
 *
 * Skills from legacy /commands/ directories:
 * - Support both directory format (SKILL.md) and single .md file format
 * - Default to user-invocable: true (user can type /cmd)
 *
 * @param cwd Current working directory for project directory traversal
 */
export const getSkillDirCommands = memoize(
  async (cwd: string): Promise<Command[]> => {
    const userSkillsDir = join(getClaudinConfigHomeDir(), 'skills')
    const managedSkillsDir = join(getManagedFilePath(), '.claudin', 'skills')
    const projectSkillsDirs = getProjectDirEntriesUpToHome('skills', cwd)

    logForDebugging(
      `Loading skills from: managed=${managedSkillsDir}, user=${userSkillsDir}, project=[${projectSkillsDirs.map(dir => dir.path).join(', ')}]`,
    )

    // Load from additional directories (--add-dir)
    const additionalDirs = getAdditionalDirectoriesForClaudeMd()
    const loadAdditionalDir = async (dir: string): Promise<SkillWithPath[]> => {
      const nested = await Promise.all([
        loadSkillsFromSkillsDir(
          join(dir, '.claudin', 'skills'),
          'projectSettings',
          undefined,
          dir,
        ),
        ...verbatimDirsAt(dir, 'skills').map(foreign =>
          loadSkillsFromSkillsDir(
            foreign.path,
            'projectSettings',
            foreign.origin,
            dir,
          ),
        ),
      ])
      return nested.flat()
    }
    const skillsLocked = isRestrictedToPluginOnly('skills')
    const projectSettingsEnabled =
      isSettingSourceEnabled('projectSettings') && !skillsLocked

    // --bare: skip auto-discovery (managed/user/project dir walks + legacy
    // commands-dir). Load ONLY explicit --add-dir paths. Bundled skills
    // register separately. skillsLocked still applies — --bare is not a
    // policy bypass.
    if (isBareMode()) {
      if (additionalDirs.length === 0 || !projectSettingsEnabled) {
        logForDebugging(
          `[bare] Skipping skill dir discovery (${additionalDirs.length === 0 ? 'no --add-dir' : 'projectSettings disabled or skillsLocked'})`,
        )
        return []
      }
      const additionalSkillsNested = await Promise.all(
        additionalDirs.map(loadAdditionalDir),
      )
      // No dedup needed — explicit dirs, user controls uniqueness.
      return additionalSkillsNested.flat().map(s => s.skill)
    }

    // Load from /skills/ directories, additional dirs, and legacy /commands/ in parallel
    // (all independent — different directories, no shared state)
    const [
      managedSkills,
      userSkills,
      projectSkillsNested,
      additionalSkillsNested,
      legacyCommands,
    ] = await Promise.all([
      isEnvTruthy(process.env.CLAUDIN_DISABLE_POLICY_SKILLS)
        ? Promise.resolve([])
        : loadSkillsFromSkillsDir(managedSkillsDir, 'policySettings'),
      isSettingSourceEnabled('userSettings') && !skillsLocked
        ? loadSkillsFromSkillsDir(userSkillsDir, 'userSettings')
        : Promise.resolve([]),
      projectSettingsEnabled
        ? Promise.all(
            projectSkillsDirs.map(dir =>
              loadSkillsFromSkillsDir(
                dir.path,
                'projectSettings',
                dir.origin,
                dir.level,
              ).then(skills => withoutShadowed(dir, skills)),
            ),
          )
        : Promise.resolve([]),
      projectSettingsEnabled
        ? Promise.all(additionalDirs.map(loadAdditionalDir))
        : Promise.resolve([]),
      // Legacy commands-as-skills goes through markdownConfigLoader with
      // subdir='commands', which our agents-only guard there skips. Block
      // here when skills are locked — these ARE skills, regardless of the
      // directory they load from.
      skillsLocked ? Promise.resolve([]) : loadSkillsFromCommandsDir(cwd),
    ])

    // Flatten and combine all skills
    const combined = [
      ...managedSkills,
      ...userSkills,
      ...projectSkillsNested.flat(),
      ...(projectSettingsEnabled ? translatedSkills(cwd) : []),
      ...additionalSkillsNested.flat(),
      ...legacyCommands,
    ]

    // Deduplicate by resolved path (handles symlinks and duplicate parent directories)
    // Pre-compute file identities in parallel (realpath calls are independent),
    // then dedup synchronously (order-dependent first-wins)
    const combinedIds = await Promise.all(
      combined.map(({ skill, filePath }) =>
        skill.type === 'prompt'
          ? getFileIdentity(filePath)
          : Promise.resolve(null),
      ),
    )

    // A link or copy of a skill kept for another agent loads once, as its
    // original (dedupe.ts); a project with only .claudin/ is untouched.
    const { kept } = dedupeForeign(
      combined.map((entry, i) => ({
        item: { entry, fileId: combinedIds[i] ?? null },
        origin: entry.origin,
        path: entry.filePath,
        identity: combinedIds[i] ?? null,
        hash: entry.hash ?? null,
      })),
    )
    const allSkillsWithPaths = kept.map(({ item }) => item.entry)
    const fileIds = kept.map(({ item }) => item.fileId)

    const seenFileIds = new Map<
      string,
      SettingSource | 'builtin' | 'mcp' | 'plugin' | 'bundled'
    >()
    const deduplicatedEntries: SkillWithPath[] = []

    for (let i = 0; i < allSkillsWithPaths.length; i++) {
      const entry = allSkillsWithPaths[i]
      if (entry === undefined || entry.skill.type !== 'prompt') continue
      const { skill } = entry

      const fileId = fileIds[i]
      if (fileId === null || fileId === undefined) {
        deduplicatedEntries.push(entry)
        continue
      }

      const existingSource = seenFileIds.get(fileId)
      if (existingSource !== undefined) {
        logForDebugging(
          `Skipping duplicate skill '${skill.name}' from ${skill.source} (same file already loaded from ${existingSource})`,
        )
        continue
      }

      seenFileIds.set(fileId, skill.source)
      deduplicatedEntries.push(entry)
    }

    // Ours shadows another agent's skill of the same name at the same level.
    const deduplicatedSkills = dropShadowed(
      deduplicatedEntries.map(entry => ({
        item: entry.skill,
        origin: entry.origin,
        path: entry.filePath,
        // Outside the project walk nothing is foreign, so nothing is shadowed.
        level: entry.level ?? '\0outside',
        key: entry.skill.name,
      })),
    ).kept.map(({ item }) => item)

    const duplicatesRemoved = combined.length - deduplicatedSkills.length
    if (duplicatesRemoved > 0) {
      logForDebugging(`Deduplicated ${duplicatesRemoved} skills (same file)`)
    }

    // Separate conditional skills (with paths frontmatter) from unconditional ones
    const unconditionalSkills: Command[] = []
    const newConditionalSkills: Command[] = []
    for (const skill of deduplicatedSkills) {
      if (
        skill.type === 'prompt' &&
        skill.paths &&
        skill.paths.length > 0 &&
        !activatedConditionalSkillNames.has(skill.name)
      ) {
        newConditionalSkills.push(skill)
      } else {
        unconditionalSkills.push(skill)
      }
    }

    // Store conditional skills for later activation when matching files are touched
    for (const skill of newConditionalSkills) {
      conditionalSkills.set(skill.name, skill)
    }

    if (newConditionalSkills.length > 0) {
      logForDebugging(
        `[skills] ${newConditionalSkills.length} conditional skills stored (activated when matching files are touched)`,
      )
    }

    logForDebugging(
      `Loaded ${deduplicatedSkills.length} unique skills (${unconditionalSkills.length} unconditional, ${newConditionalSkills.length} conditional, managed: ${managedSkills.length}, user: ${userSkills.length}, project: ${projectSkillsNested.flat().length}, additional: ${additionalSkillsNested.flat().length}, legacy commands: ${legacyCommands.length})`,
    )

    return unconditionalSkills
  },
)

export function clearSkillCaches() {
  getSkillDirCommands.cache?.clear?.()
  loadMarkdownFilesForSubdir.cache?.clear?.()
  clearForeignConfigCaches()
  conditionalSkills.clear()
  activatedConditionalSkillNames.clear()
}

export { transformSkillFiles }

// --- Dynamic skill discovery ---

// State for dynamically discovered skills
const dynamicSkillDirs = new Set<string>()
// Keyed by scopedSkillKey, so two directories can offer the same name without
// one replacing the other; getDynamicSkills names them (scopedSkills.ts).
const dynamicSkills = new Map<string, ScopedSkill>()
// Which dynamic skill each bare name went to, kept for the session.
const bareNameGrants = new Map<string, string>()

// --- Conditional skills (path-filtered) ---

// Skills with paths frontmatter that haven't been activated yet
const conditionalSkills = new Map<string, Command>()
// Names of skills that have been activated (survives cache clears within a session)
const activatedConditionalSkillNames = new Set<string>()

// Signal fired when dynamic skills are loaded
const skillsLoaded = createSignal()

/**
 * Register a callback to be invoked when dynamic skills are loaded.
 * Used by other modules to clear caches without creating import cycles.
 * Returns an unsubscribe function.
 */
export function onDynamicSkillsLoaded(callback: () => void): () => void {
  // Wrap at subscribe time so a throwing listener is logged and skipped
  // rather than aborting skillsLoaded.emit() and breaking skill loading.
  // Same callSafe pattern as growthbook.ts — createSignal.emit() has no
  // per-listener try/catch.
  return skillsLoaded.subscribe(() => {
    try {
      callback()
    } catch (error) {
      logError(error)
    }
  })
}

/**
 * Discovers skill directories by walking up from file paths to cwd.
 * Only discovers directories below cwd (cwd-level skills are loaded at startup).
 *
 * @param filePaths Array of file paths to check
 * @param cwd Current working directory (upper bound for discovery)
 * @returns Array of newly discovered skill directories, sorted deepest first
 */
export async function discoverSkillDirsForPaths(
  filePaths: string[],
  cwd: string,
): Promise<string[]> {
  const fs = getFsImplementation()
  const resolvedCwd = cwd.endsWith(pathSep) ? cwd.slice(0, -1) : cwd
  const newDirs: string[] = []

  for (const filePath of filePaths) {
    // Start from the file's parent directory
    let currentDir = dirname(filePath)

    // Walk up to cwd but NOT including cwd itself
    // CWD-level skills are already loaded at startup, so we only discover nested ones
    // Use prefix+separator check to avoid matching /project-backup when cwd is /project
    while (currentDir.startsWith(resolvedCwd + pathSep)) {
      // Ours first, then the skill directories other agents keep here.
      const candidates = [
        join(currentDir, '.claudin', 'skills'),
        ...verbatimDirsAt(currentDir, 'skills').map(dir => dir.path),
      ]
      for (const skillDir of candidates) {
        // Skip if we've already checked this path (hit or miss) — avoids
        // repeating the same failed stat on every Read/Write/Edit call when
        // the directory doesn't exist (the common case).
        if (dynamicSkillDirs.has(skillDir)) continue
        dynamicSkillDirs.add(skillDir)
        try {
          await fs.stat(skillDir)
        } catch {
          // Directory doesn't exist — already recorded above, continue
          continue
        }
        // Skills dir exists. Before loading, check if the containing dir
        // is gitignored — blocks e.g. node_modules/pkg/.claudin/skills from
        // loading silently. `git check-ignore` handles nested .gitignore,
        // .git/info/exclude, and global gitignore. Fails open outside a
        // git repo (exit 128 → false); the invocation-time trust dialog
        // is the actual security boundary.
        if (await isPathGitignored(currentDir, resolvedCwd)) {
          logForDebugging(`[skills] Skipped gitignored skills dir: ${skillDir}`)
          continue
        }
        newDirs.push(skillDir)
      }

      // Move to parent
      const parent = dirname(currentDir)
      if (parent === currentDir) break // Reached root
      currentDir = parent
    }
  }

  // Sort by path depth (deepest first) so skills closer to the file take precedence
  return newDirs.sort(
    (a, b) => b.split(pathSep).length - a.split(pathSep).length,
  )
}

/**
 * Loads skills from the given directories and merges them into the dynamic skills map.
 * Each keeps the directory it came from (ScopedSkill); getDynamicSkills names them.
 *
 * @param dirs `<dir>/.claudin/skills` directories, as discoverSkillDirsForPaths returns them
 */
export async function addSkillDirectories(dirs: string[]): Promise<void> {
  if (
    !isSettingSourceEnabled('projectSettings') ||
    isRestrictedToPluginOnly('skills')
  ) {
    logForDebugging(
      '[skills] Dynamic skill discovery skipped: projectSettings disabled or plugin-only policy',
    )
    return
  }
  if (dirs.length === 0) {
    return
  }

  // Load skills from all directories
  const loadedSkills = await Promise.all(
    dirs.map(skillsDir => {
      const dir = dirname(dirname(skillsDir))
      const origin = verbatimDirsAt(dir, 'skills').find(
        foreign => foreign.path === skillsDir,
      )?.origin
      return loadSkillsFromSkillsDir(skillsDir, 'projectSettings', origin, dir)
    }),
  )

  for (const [i, skillsDir] of dirs.entries()) {
    const dir = dirname(dirname(skillsDir))
    for (const { skill } of loadedSkills[i] ?? []) {
      if (skill.type === 'prompt') {
        const key = scopedSkillKey({ skill, dir })
        // Ours shadows another agent's skill of the same name in this directory.
        const existing = dynamicSkills.get(key)?.skill
        if (
          skill.foreignAgent &&
          existing?.type === 'prompt' &&
          !existing.foreignAgent
        ) {
          continue
        }
        dynamicSkills.set(key, { skill, dir })
      }
    }
  }

  const newSkillCount = loadedSkills.flat().length
  if (newSkillCount > 0) {
    logForDebugging(
      `[skills] Dynamically discovered ${newSkillCount} skills from ${dirs.length} directories`,
    )
  }

  // Notify listeners that skills were loaded (so they can clear caches)
  skillsLoaded.emit()
}

/**
 * Gets all dynamically discovered skills.
 * These are skills discovered from file paths during the session.
 * `taken` holds the names already offered (the root, user, plugin and
 * built-in commands), and the scopes are relative to `root`; see
 * nameScopedSkills.
 */
export function getDynamicSkills(
  taken: ReadonlySet<string> = new Set(),
  root: string = getOriginalCwd(),
): Command[] {
  return nameScopedSkills([...dynamicSkills.values()], taken, root, bareNameGrants)
}

const MAX_VARIANT_SCAN_DIRS = 100

/**
 * Loads the skills of the directories with uncommitted changes (up to 100),
 * so a directory-scoped variant is offered — and named by scopedVariantNote —
 * before any file under it was read. `changedPaths` are absolute, a trailing
 * `/` marking an untracked directory; discovery stops at `cwd`, as for a Read.
 */
export async function loadSkillsInChangedDirs(changedPaths: readonly string[], cwd: string): Promise<void> {
  const dirs = [...new Set(changedPaths.map(p => (p.endsWith('/') ? p : dirname(p))))]
  const found = await discoverSkillDirsForPaths(
    dirs.slice(0, MAX_VARIANT_SCAN_DIRS).map(d => join(d, '_')),
    cwd,
  )
  if (found.length > 0) await addSkillDirectories(found)
}

/**
 * Activates conditional skills (skills with paths frontmatter) whose path
 * patterns match the given file paths. Activated skills are added to the
 * dynamic skills map, making them available to the model.
 *
 * Uses the `ignore` library (gitignore-style matching), matching the behavior
 * of CLAUDE.md conditional rules.
 *
 * @param filePaths Array of file paths being operated on
 * @param cwd Current working directory (paths are matched relative to cwd)
 * @returns Array of newly activated skill names
 */
export function activateConditionalSkillsForPaths(
  filePaths: string[],
  cwd: string,
): string[] {
  if (conditionalSkills.size === 0) {
    return []
  }

  const activated: string[] = []

  for (const [name, skill] of conditionalSkills) {
    if (skill.type !== 'prompt' || !skill.paths || skill.paths.length === 0) {
      continue
    }

    const skillIgnore = ignore().add(skill.paths)
    for (const filePath of filePaths) {
      const relativePath = isAbsolute(filePath)
        ? relative(cwd, filePath)
        : filePath

      // ignore() throws on empty strings, paths escaping the base (../),
      // and absolute paths (Windows cross-drive relative() returns absolute).
      // Files outside cwd can't match cwd-relative patterns anyway.
      if (
        !relativePath ||
        relativePath.startsWith('..') ||
        isAbsolute(relativePath)
      ) {
        continue
      }

      if (skillIgnore.ignores(relativePath)) {
        // Activate this skill by moving it to dynamic skills
        dynamicSkills.set(scopedSkillKey({ skill }), { skill })
        conditionalSkills.delete(name)
        activatedConditionalSkillNames.add(name)
        activated.push(name)
        logForDebugging(
          `[skills] Activated conditional skill '${name}' (matched path: ${relativePath})`,
        )
        break
      }
    }
  }

  if (activated.length > 0) {

    // Notify listeners that skills were loaded (so they can clear caches)
    skillsLoaded.emit()
  }

  return activated
}


/** Clears dynamic skill state: what was found from the files touched so far. */
export function clearDynamicSkills(): void {
  dynamicSkillDirs.clear()
  dynamicSkills.clear()
  bareNameGrants.clear()
  conditionalSkills.clear()
  activatedConditionalSkillNames.clear()
}

// Expose createSkillCommand + parseSkillFrontmatterFields to MCP skill
// discovery via a leaf registry module. See mcpSkillBuilders.ts for why this
// indirection exists (a literal dynamic import from mcpSkills.ts fans a single
// edge out into many cycle violations; a variable-specifier dynamic import
// passes dep-cruiser but fails to resolve in Bun-bundled binaries at runtime).
// eslint-disable-next-line custom-rules/no-top-level-side-effects -- write-once registration, idempotent
registerMCPSkillBuilders({
  createSkillCommand,
  parseSkillFrontmatterFields,
})
