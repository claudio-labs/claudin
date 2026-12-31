import { Lexer } from 'marked'
import { dirname, extname } from 'path'
import { getOriginalCwd } from 'src/platform/bootstrap/state.js'
import { type IndexedMemory, indexedMemoriesOnDisk, renderIndex } from 'src/memory/memdir/derivedIndex.js'
import { countIndexEntries, fitEntrypointContent } from 'src/memory/memdir/memdir.js'
import { logForDebugging } from 'src/shared/debug.js'
import { getErrnoCode } from 'src/shared/errors.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { isMemoryIndex, scopeOfMemoryType } from 'src/memory/memdir/memoryScopes.js'
import type { MemoryType } from 'src/memory/memdir/types.js'
import { pathInWorkingPath } from 'src/permissions/filePermissions.js'
import { inAnotherCheckout, inMainCheckout, worktreeAround } from 'src/vcs/git/checkouts.js'
import { inspectRuleFrontmatter } from 'src/memory/instructions/ruleFrontmatter.js'
import {
  TEXT_FILE_EXTENSIONS,
  extractIncludePathsFromTokens,
  stripHtmlCommentSpans,
} from 'src/memory/instructions/claudemd/includes.js'
import type { MemoryFileInfo } from 'src/memory/instructions/claudemd/types.js'

/**
 * Whether `path`, which `parent` includes, is in the project: in the session's
 * directory or, for a rule a worktree reads from the main checkout
 * (worktreeConfig.ts), in the same one there.
 */
export function pathInProject(path: string, parent: string): boolean {
  const cwd = getOriginalCwd()
  if (pathInWorkingPath(path, cwd)) return true
  const isParentInMain = worktreeAround(parent) === null && inAnotherCheckout(parent, cwd)
  return isParentInMain && pathInWorkingPath(path, inMainCheckout(cwd))
}

/**
 * Parses raw content to extract both content and glob patterns from frontmatter
 * @param rawContent Raw file content with frontmatter
 * @returns Object with content and globs (undefined if no paths or match-all pattern)
 */
function parseFrontmatterPaths(rawContent: string): {
  content: string
  paths?: string[]
} {
  const { content, paths } = inspectRuleFrontmatter(rawContent)
  return paths ? { content, paths } : { content }
}


function stripHtmlCommentsFromTokens(tokens: ReturnType<Lexer['lex']>): {
  content: string
  stripped: boolean
} {
  let result = ''
  let stripped = false

  for (const token of tokens) {
    if (token.type === 'html') {
      const trimmed = token.raw.trimStart()
      if (trimmed.startsWith('<!--') && trimmed.includes('-->')) {
        // Per CommonMark, a type-2 HTML block ends at the *line* containing
        // `-->`, so text after `-->` on that line is part of this token.
        // Strip only the comment spans and keep any residual content.
        const residue = stripHtmlCommentSpans(token.raw)
        stripped = true
        if (residue.trim().length > 0) {
          // Residual content exists (e.g. `<!-- note --> Use bun`): keep it.
          result += residue
        }
        continue
      }
    }
    result += token.raw
  }

  return { content: result, stripped }
}

/**
 * Parses raw memory file content into a MemoryFileInfo. Pure function — no I/O.
 *
 * When includeBasePath is given, @include paths are resolved in the same lex
 * pass and returned alongside the parsed file (so processMemoryFile doesn't
 * need to lex the same content a second time).
 *
 * `memories` are what a memory index lists beside its preface (derivedIndex.ts).
 */
export function parseMemoryFileContent(
  rawContent: string,
  filePath: string,
  type: MemoryType,
  includeBasePath?: string,
  memories: readonly IndexedMemory[] = [],
): { info: MemoryFileInfo | null; includePaths: string[] } {
  // Skip non-text files to prevent loading binary data (images, PDFs, etc.) into memory
  const ext = extname(filePath).toLowerCase()
  if (ext && !TEXT_FILE_EXTENSIONS.has(ext)) {
    logForDebugging(`Skipping non-text file in @include: ${filePath}`)
    return { info: null, includePaths: [] }
  }

  const { content: withoutFrontmatter, paths } =
    parseFrontmatterPaths(rawContent)

  // Lex once so strip and @include-extract share the same tokens. gfm:false
  // is required by extract (so ~/path doesn't tokenize as strikethrough) and
  // doesn't affect strip (html blocks are a CommonMark rule).
  const hasComment = withoutFrontmatter.includes('<!--')
  const tokens =
    hasComment || includeBasePath !== undefined
      ? new Lexer({ gfm: false }).lex(withoutFrontmatter)
      : undefined

  // Only rebuild via tokens when a comment actually needs stripping —
  // marked normalises \r\n during lex, so round-tripping a CRLF file
  // through token.raw would spuriously flip contentDiffersFromDisk.
  const strippedContent =
    hasComment && tokens
      ? stripHtmlCommentsFromTokens(tokens).content
      : withoutFrontmatter

  const includePaths =
    tokens && includeBasePath !== undefined
      ? extractIncludePathsFromTokens(tokens, includeBasePath)
      : []

  // A MEMORY.md entrypoint is its preface plus a line for every memory it
  // does not link, fitted to the line AND byte caps — the index only: a
  // memory a `paths:` match attaches shares its type, not its caps
  let finalContent = strippedContent
  let shortenedEntryCount = 0
  let totalEntryCount: number | undefined
  if (isMemoryIndex({ type, path: filePath })) {
    const rendered = renderIndex(strippedContent, memories)
    const fit = fitEntrypointContent(rendered)
    finalContent = fit.content
    shortenedEntryCount = fit.shortenedEntryCount
    totalEntryCount = countIndexEntries(rendered)
  }

  // Covers frontmatter strip, HTML comment strip, and MEMORY.md fitting
  const contentDiffersFromDisk = finalContent !== rawContent
  return {
    info: {
      path: filePath,
      type,
      content: finalContent,
      globs: paths,
      contentDiffersFromDisk,
      rawContent: contentDiffersFromDisk ? rawContent : undefined,
      ...(shortenedEntryCount > 0 ? { shortenedEntryCount } : {}),
      ...(totalEntryCount === undefined ? {} : { totalEntryCount }),
    },
    includePaths,
  }
}

function handleMemoryFileReadError(error: unknown, filePath: string): void {
  const code = getErrnoCode(error)
  // ENOENT = file doesn't exist, EISDIR = is a directory — both expected
  if (code === 'ENOENT' || code === 'EISDIR') {
    return
  }
}

/**
 * Used by processMemoryFile → getMemoryFiles so the event loop stays
 * responsive during the directory walk (many readFile attempts, most
 * ENOENT). When includeBasePath is given, @include paths are resolved in
 * the same lex pass and returned alongside the parsed file.
 */
export async function safelyReadMemoryFileAsync(
  filePath: string,
  type: MemoryType,
  includeBasePath?: string,
): Promise<{ info: MemoryFileInfo | null; includePaths: string[] }> {
  const scope = isMemoryIndex({ type, path: filePath }) ? scopeOfMemoryType(type) : null
  try {
    const fs = getFsImplementation()
    let rawContent: string
    try {
      rawContent = await fs.readFile(filePath, { encoding: 'utf-8' })
    } catch (error) {
      // An index lists its directory's memories whether or not it has a preface
      if (scope === null || getErrnoCode(error) !== 'ENOENT') throw error
      rawContent = ''
    }
    // A link inside an HTML comment places nothing: the comment is stripped before the index loads
    const memories = scope === null ? [] : indexedMemoriesOnDisk(dirname(filePath), scope, stripHtmlCommentSpans(rawContent))
    if (scope !== null && rawContent.trim() === '' && memories.length === 0) {
      return { info: null, includePaths: [] }
    }
    return parseMemoryFileContent(rawContent, filePath, type, includeBasePath, memories)
  } catch (error) {
    handleMemoryFileReadError(error, filePath)
    return { info: null, includePaths: [] }
  }
}
