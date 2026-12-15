// The files a write tool use touches, read from its input before the result lands; moved from collapseReadSearch.ts.
import { basename, isAbsolute, join } from 'path'
import { isResubmitSentinel, parsePatch } from 'src/tools/ApplyPatchTool/patchFormat.js'
import { APPLY_PATCH_TOOL_NAME } from 'src/tools/ApplyPatchTool/prompt.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import type { RenderableMessage, WriteKind } from 'src/shared/types/message.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import { logForDebugging } from 'src/shared/debug.js'
import { expandPath } from 'src/shared/fs/path.js'
import { collapsedEditTools } from 'src/agent/tools/collapseEditTools.js'

/**
 * Extract the primary file/directory path from a tool_use input.
 * Handles both `file_path` (Read/Write/Edit) and `path` (Grep/Glob).
 */
function getFilePathFromToolInput(toolInput: unknown): string | undefined {
  const input = toolInput as
    | { file_path?: string; path?: string; pattern?: string; glob?: string }
    | undefined
  return input?.file_path ?? input?.path
}

/** A file a write tool is about to touch, known from its input alone. */
type WriteTarget = { path: string; kind: WriteKind }

/** `/config` → "Collapse edits": whether this edit tool folds into the group. */
export function isWriteCollapseEnabled(toolName: string): boolean {
  return collapsedEditTools(getGlobalConfig()).has(toolName)
}

// Re-parsing the envelope on every transcript re-render would cost O(patch) per
// frame. The tool_use input object is stable across renders, so key the parse
// on it — an unparsable envelope caches its empty result too.
const APPLY_PATCH_TARGETS = new WeakMap<object, WriteTarget[]>()

/** A Refactor `to` naming a directory to move into, as `mv` reads it. */
const TRAILING_SEPARATOR_RE = /[/\\]$/

/**
 * A path we can name before the result arrives. Only an absolute one: a
 * relative path is resolved against the cwd at EXECUTION time, and this runs at
 * render time — after a `cd` it would invent a second path for the same file
 * and the group would list (and count) it twice. The result carries the real
 * absolute path a moment later.
 */
function stableAbsolutePath(path: string): string | null {
  // Test the RAW path: expandPath resolves a relative one against getCwd(), so
  // asking it first would hand back an absolute path and hide the problem.
  // `~` is fine — home does not move mid-session.
  if (!isAbsolute(path) && !path.startsWith('~')) {
    return null
  }
  const expanded = expandPath(path)
  return isAbsolute(expanded) ? expanded : null
}

/** null ⇒ no envelope yet (still streaming), so nothing to collapse on. */
function getApplyPatchTargets(toolInput: unknown): WriteTarget[] | null {
  if (typeof toolInput !== 'object' || toolInput === null) {
    return null
  }
  const cached = APPLY_PATCH_TARGETS.get(toolInput)
  if (cached) {
    return cached
  }
  const { patchText } = toolInput as { patchText?: string }
  if (typeof patchText !== 'string') {
    // Don't cache: the input object is rebuilt when the streamed JSON finally
    // parses, but caching an empty list against a half-built one is a trap.
    return null
  }
  const targets: WriteTarget[] = []
  if (isResubmitSentinel(patchText)) {
    // A reference to the patch refused one call earlier: its result lists the files.
    APPLY_PATCH_TARGETS.set(toolInput, targets)
    return targets
  }
  try {
    for (const hunk of parsePatch(patchText).hunks) {
      // Mirror applyPatch's own resolveHunkPath, so a hunk path lines up with
      // the absPath its result reports instead of listing twice. `movePath`
      // lives on the update member alone, hence the narrowing per branch.
      const target: { raw: string; kind: WriteKind } =
        hunk.type === 'add'
          ? { raw: hunk.path, kind: 'A' }
          : hunk.type === 'delete'
            ? { raw: hunk.path, kind: 'D' }
            : hunk.movePath
              ? { raw: hunk.movePath, kind: 'R' }
              : { raw: hunk.path, kind: 'M' }
      const path = stableAbsolutePath(target.raw)
      if (path) {
        targets.push({ path, kind: target.kind })
      }
    }
  } catch (e) {
    // Display-only fallback: the file list still arrives with the result, and
    // a patch the parser rejects is exactly the one whose result carries the
    // error. Never block the render on it.
    logForDebugging(
      `collapseReadSearch: Patch parse failed: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  APPLY_PATCH_TARGETS.set(toolInput, targets)
  return targets
}

/**
 * Files a write tool use will touch, read from its INPUT — the result may not
 * have arrived yet.
 *
 * Three states, and the difference matters: `null` = not a collapsible write,
 * so the message keeps its own block — that covers `Refactor` in preview mode
 * (it writes nothing) and a write whose input is still streaming, which would
 * otherwise be absorbed into a group that cannot name it and so would vanish
 * from the transcript until its JSON finished parsing. An empty array =
 * collapsible, files not knowable yet (a Refactor rename lists them only in its
 * result); a non-empty one = the files, for the rows shown while it runs.
 */
export function getWriteTargets(
  toolName: string,
  toolInput: unknown,
): WriteTarget[] | null {
  switch (toolName) {
    case FILE_WRITE_TOOL_NAME:
    case FILE_EDIT_TOOL_NAME: {
      const filePath = getFilePathFromToolInput(toolInput)
      if (!filePath) {
        return null
      }
      const path = stableAbsolutePath(filePath)
      // A Write that creates the file only reveals that in its result, which
      // upgrades the kind to 'A' when it lands.
      return path ? [{ path, kind: 'M' }] : []
    }
    case APPLY_PATCH_TOOL_NAME:
      return getApplyPatchTargets(toolInput)
    case REFACTOR_TOOL_NAME: {
      type MoveFields = { symbol?: string; from?: string; to?: string }
      const input = (toolInput ?? {}) as MoveFields & { mode?: string; operation?: string; moves?: unknown }
      if (input.mode === 'preview') {
        return null
      }
      // A move names where it lands, as a Patch's `Move to` does; a rename's
      // files, and the importers either rewrites, arrive with the result.
      if (input.operation !== 'move') return []
      // A batch lists each entry; one still streaming has no `to` yet.
      const entries: MoveFields[] = Array.isArray(input.moves) ? (input.moves as MoveFields[]) : [input]
      return entries.flatMap((entry): WriteTarget[] => {
        if (typeof entry?.to !== 'string') return []
        const from = entry.from ?? input.from
        if (entry.symbol !== undefined) {
          return [from, entry.to].flatMap(raw => {
            const path = typeof raw === 'string' ? stableAbsolutePath(raw) : null
            return path ? [{ path, kind: 'M' as const }] : []
          })
        }
        const into = TRAILING_SEPARATOR_RE.test(entry.to) && typeof from === 'string'
        const path = stableAbsolutePath(into ? join(entry.to, basename(from!)) : entry.to)
        return path ? [{ path, kind: 'R' }] : []
      })
    }
    default:
      return null
  }
}

/**
 * Every write target in a message. Handles `grouped_tool_use`, which is how N
 * Edits from one assistant turn arrive (FileEditTool sets renderGroupedToolUse)
 * — reading only the first input would lose the other files.
 */
export function getWriteTargetsFromMessage(
  msg: RenderableMessage,
  toolName: string,
): WriteTarget[] {
  const targets: WriteTarget[] = []
  const messages =
    msg.type === 'grouped_tool_use'
      ? msg.messages
      : msg.type === 'assistant'
        ? [msg]
        : []
  for (const m of messages) {
    const content = m.message.content[0]
    if (content?.type !== 'tool_use') continue
    for (const target of getWriteTargets(toolName, content.input) ?? []) {
      targets.push(target)
    }
  }
  return targets
}
