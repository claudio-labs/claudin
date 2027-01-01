/**
 * `Write` — create a file, or replace one whole once the reads of it hold
 * every line. `then` rides it as it rides Edit and Patch (editThen.ts), on by
 * default; `CLAUDIN_WRITE_THEN=0` drops it (isWriteThenEnabled).
 */
import { dirname, sep } from 'path'
import { z } from 'zod/v4'
import { diagnosticTracker } from 'src/platform/diagnosticTracking.js'
import {
  armFileForLateDiagnostics,
  buildPostEditDiagnosticsMessages,
} from 'src/platform/lsp/diagnosticsForToolResult.js'
import { forgetDiagnosticsForEditedFile } from 'src/platform/lsp/LSPDiagnosticRegistry.js'
import { getLspServerManager } from 'src/platform/lsp/manager.js'
import { notifyVscodeFileUpdated } from 'src/mcp/vscodeSdkMcp.js'
import { isInScratchpad } from 'src/agent/scratchpad.js'
import {
  checkMemoryFileFormat,
  isMemoryWriteTarget,
  memoryWriteNotes,
  notesToAdvice,
} from 'src/memory/memdir/memoryFormatGuard.js'
import { newConfigFileError } from 'src/memory/instructions/worktreeConfig.js'
import { checkTeamMemSecrets } from 'src/memory/memdir/teamMemSecretGuard.js'
import {
  elisionRefusal,
  findElisionPlaceholder,
} from 'src/tools/shared/elisionGuard.js'
import {
  activateConditionalSkillsForPaths,
  addSkillDirectories,
  discoverSkillDirsForPaths,
} from 'src/skills/loadSkillsDir.js'
import type { ToolUseContext, ValidationResult } from 'src/tools/Tool.js'
import { buildTool, type ToolDef } from 'src/tools/Tool.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { logForDebugging } from 'src/shared/debug.js'
import { countLinesChanged, getPatchForDisplay } from 'src/vcs/git/diff.js'
import { isENOENT, UnencodableTextError } from 'src/shared/errors.js'
import { getFileModificationTime, writeTextContent } from 'src/shared/fs/file.js'
import {
  fileHistoryEnabled,
  fileHistoryRecordWrite,
  fileHistoryTrackEdit,
} from 'src/shared/fs/fileHistory.js'
import {
  decodeTextFile,
  needsRecordedDecode,
  readFileSyncForWrite,
  readFileSyncWithMetadata,
} from 'src/shared/fs/fileRead.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { lazySchema } from 'src/shared/data/lazySchema.js'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'
import { logError } from 'src/shared/log.js'
import { expandPath } from 'src/shared/fs/path.js'
import {
  checkWritePermissionForTool,
  matchingRuleForInput,
} from 'src/permissions/filePermissions.js'
import type { PermissionDecision } from 'src/permissions/PermissionResult.js'
import { matchWildcardPattern } from 'src/permissions/shellRuleMatching.js'
import { FILE_UNEXPECTEDLY_MODIFIED_ERROR } from 'src/tools/FileEditTool/constants.js'
import {
  needsWholeFileRead,
  readGateReasonFor,
  satisfiesReadGate,
  seenWholeFile,
  wholeFileRequiredMessage,
  writeFamilyReadGateError,
} from 'src/tools/shared/readBeforeEditMessages.js'
import {
  MAX_SERVED_FILE_BYTES,
  serveWholeFile,
} from 'src/tools/shared/servedRegion.js'
import { hunkSchema } from 'src/tools/FileEditTool/types.js'
import {
  foldThenPermission,
  formatThen,
  resolveThen,
  runThen,
  takeThenSkipNote,
  thenClassifierInput,
} from 'src/tools/shared/editThen/editThen.js'
import { thenCommands, thenRunSchema, thenSchemaFields } from 'src/tools/shared/editThen/editThenShape.js'
import { FILE_WRITE_TOOL_NAME, getWriteToolDescription } from 'src/tools/FileWriteTool/prompt.js'
import {
  getToolUseSummary,
  isResultTruncated,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  renderToolUseRejectedMessage,
  userFacingName,
} from 'src/tools/FileWriteTool/UI.js'

export const WRITE_THEN_ENV = 'CLAUDIN_WRITE_THEN'

/**
 * `then` on Write, on unless `=0` — and off with every other `then` under
 * CLAUDIN_EDIT_THEN=0. Read when the schema is built. A Write is followed by a
 * check of its own in 22 main and 51 sub-agent calls of the 12-13..19 corpus,
 * which Edit and Patch fold into the call they check (editThenShape.ts).
 */
export function isWriteThenEnabled(): boolean {
  return !isEnvDefinedFalsy(process.env[WRITE_THEN_ENV])
}

const inputSchema = lazySchema(() =>
  z.strictObject({
    file_path: z
      .string()
      .describe(
        'The absolute path to the file to write (must be absolute, not relative)',
      ),
    content: z.string().describe('The content to write to the file'),
    ...thenSchemaFields(isWriteThenEnabled()),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    type: z
      .enum(['create', 'update'])
      .describe(
        'Whether a new file was created or an existing file was updated',
      ),
    filePath: z.string().describe('The path to the file that was written'),
    content: z.string().describe('The content that was written to the file'),
    structuredPatch: z
      .array(hunkSchema())
      .describe('Diff patch showing the changes'),
    originalFile: z
      .string()
      .nullable()
      .describe(
        'The original file content before the write (null for new files)',
      ),
    then: z.array(thenRunSchema()).optional().describe('The `then` commands and what they printed'),
    thenNote: z.string().optional().describe('Why the `then` commands did not run'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>
export type FileWriteToolInput = InputSchema

const BOM = '\uFEFF'

const RESUBMIT = 'resubmit the Write if it still applies'
// The same Write again would erase the change the refusal is showing.
const MERGE = 'it changed since you read it, so merge your change into it before writing again'

/**
 * The refusal's second half when the file was small enough to show
 * (`serveWholeFile`, which registered it as read): one call instead of a Read
 * and the same Write again. `next` says what to do with it.
 */
function withServedFile(message: string, served: string | null, next: string): string {
  if (served === null) return message
  return `${message} Its current content is shown below and now counts as read — ${next}:\n${served}`
}

/**
 * A Write keeps an existing file in its encoding, so new text holding a
 * character that encoding lacks cannot be written. The whole file is new text,
 * so the way forward is to make it UTF-8 first, which the refusal says.
 */
class UnencodableWriteError extends UnencodableTextError {
  constructor(cause: UnencodableTextError) {
    super(cause.character, cause.encoding)
    this.message = `${cause.message} To make the file UTF-8 instead, convert it with iconv via Bash (\`iconv -f ${cause.encoding} -t UTF-8 <file> > <file>.utf8 && mv <file>.utf8 <file>\`) and Read it again, or delete it and Write it anew: a new file is written as UTF-8.`
  }
}

type CurrentText = { text: string; encoding?: string }

/**
 * The file as the model's last Read showed it: decoded in the `encoding` that
 * Read named (decodeTextFile, the decoder call() writes through) when a UTF-8
 * decode holds U+FFFD and the bytes round-trip in it, else as UTF-8 — a file
 * neither fits is left to call(), which refuses it. `encoding` is set only when
 * the recorded one was used.
 */
function currentText(fullFilePath: string, readEncoding: string | undefined): CurrentText {
  const text = readFileSyncWithMetadata(fullFilePath).content
  if (readEncoding === undefined || !needsRecordedDecode(text, readEncoding)) return { text }
  const decoded = decodeTextFile(getFsImplementation().readFileBytesSync(fullFilePath), readEncoding)
  return decoded === null
    ? { text }
    : { text: decoded.text.replaceAll('\r\n', '\n'), encoding: readEncoding }
}

/** Refuses content carrying an elision placeholder the file does not already hold (elisionGuard.ts). */
function elisionVerdict(
  content: string,
  original: string | (() => string),
  fullFilePath: string,
): ValidationResult {
  const elision = findElisionPlaceholder(content, original, fullFilePath)
  if (!elision) return { result: true }
  return {
    result: false,
    message: elisionRefusal(`Write refused: content line ${elision.line}`, elision),
    errorCode: 5,
  }
}

export const FileWriteTool = buildTool({
  name: FILE_WRITE_TOOL_NAME,
  searchHint: 'create or overwrite files',
  maxResultSizeChars: 100_000,
  clearableInputFields: ['content'],
  async description() {
    return 'Write a file to the local filesystem.'
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Writing ${summary}` : 'Writing file'
  },
  async prompt() {
    return getWriteToolDescription()
  },
  renderToolUseMessage,
  isResultTruncated,
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  toAutoClassifierInput(input) {
    return thenClassifierInput(`${input.file_path}: ${input.content}`, thenCommands(input.then))
  },
  getPath(input): string {
    return input.file_path
  },
  backfillObservableInput(input) {
    // hooks.mdx documents file_path as absolute; expand so hook allowlists
    // can't be bypassed via ~ or relative paths.
    if (typeof input.file_path === 'string') {
      input.file_path = expandPath(input.file_path)
    }
  },
  async preparePermissionMatcher({ file_path }) {
    return pattern => matchWildcardPattern(pattern, file_path)
  },
  async resolveInput(input, context) {
    return { ok: true, input: await resolveThen(input, context, FILE_WRITE_TOOL_NAME) }
  },
  async checkPermissions(input, context): Promise<PermissionDecision> {
    const appState = context.getAppState()
    return foldThenPermission(
      input,
      thenCommands(input.then),
      checkWritePermissionForTool(FileWriteTool, input, appState.toolPermissionContext),
      context,
    )
  },
  renderToolUseRejectedMessage,
  renderToolUseErrorMessage,
  renderToolResultMessage,
  extractSearchText() {
    // Transcript render shows either content (create, via HighlightedCode)
    // or a structured diff (update). The heuristic's 'content' allowlist key
    // would index the raw content string even in update mode where it's NOT
    // shown — phantom. Under-count: tool_use already indexes file_path.
    return ''
  },
  async validateInput({ file_path, content }, toolUseContext: ToolUseContext) {
    const fullFilePath = expandPath(file_path)

    // Reject writes to team memory files that contain secrets
    const secretError = checkTeamMemSecrets(fullFilePath, content)
    if (secretError) {
      return { result: false, message: secretError, errorCode: 0 }
    }
    // A memory file missing what its place requires is refused with the
    // rules (memoryFormatGuard.ts)
    const formatError = checkMemoryFileFormat(fullFilePath, content)
    if (formatError) {
      return { result: false, message: formatError, errorCode: 0 }
    }
    // A skill or rule git would delete with this worktree (worktreeConfig.ts)
    const placeError = newConfigFileError(fullFilePath)
    if (placeError) {
      return { result: false, message: placeError, errorCode: 0 }
    }

    // Check if path should be ignored based on permission settings
    const appState = toolUseContext.getAppState()
    const denyRule = matchingRuleForInput(
      fullFilePath,
      appState.toolPermissionContext,
      'edit',
      'deny',
    )
    if (denyRule !== null) {
      return {
        result: false,
        message:
          'File is in a directory that is denied by your permission settings.',
        errorCode: 1,
        deniedBy: denyRule,
      }
    }

    // SECURITY: Skip filesystem operations for UNC paths to prevent NTLM credential leaks.
    // On Windows, fs.existsSync() on UNC paths triggers SMB authentication which could
    // leak credentials to malicious servers. Let the permission check handle UNC paths.
    if (fullFilePath.startsWith('\\\\') || fullFilePath.startsWith('//')) {
      return { result: true }
    }

    const fs = getFsImplementation()
    let fileMtimeMs: number
    let fileSize: number
    try {
      const fileStat = await fs.stat(fullFilePath)
      fileMtimeMs = fileStat.mtimeMs
      fileSize = fileStat.size
    } catch (e) {
      if (isENOENT(e)) {
        return elisionVerdict(content, '', fullFilePath)
      }
      throw e
    }

    const readTimestamp = toolUseContext.readFileState.get(fullFilePath)
    // Reuse mtime from the stat above — avoids a redundant statSync via
    // getFileModificationTime.
    const lastWriteTime = Math.floor(fileMtimeMs)
    // The file as it is now — for the whole-file check, and for the refusals
    // that show it — read at most once, and not at all past the serving cap.
    // In the encoding the last Read named, as call() will write it.
    let current: CurrentText | undefined
    const fileText = () => (current ??= currentText(fullFilePath, readTimestamp?.encoding)).text
    const serve = () => {
      if (fileSize > MAX_SERVED_FILE_BYTES) return null
      const served = serveWholeFile(toolUseContext.readFileState, fullFilePath, fileText(), lastWriteTime)
      // The served entry replaces the Read's: it keeps the encoding the text
      // was shown in, or the resubmitted Write would be refused as not UTF-8.
      const entry = toolUseContext.readFileState.get(fullFilePath)
      if (served !== null && entry && current?.encoding !== undefined) {
        toolUseContext.readFileState.set(fullFilePath, { ...entry, encoding: current.encoding })
      }
      return served
    }
    // A never-read file in the session scratchpad is written: the session's
    // own Bash made it (`echo '{}' >`, `cp`, `gh … >`), and the directory is
    // its throwaway space. Census 12-18: 6 of the 7 "has not been read yet"
    // refusals were there. A scratchpad file that WAS read keeps every check
    // below — "modified since read" is a parallel writer's work to lose.
    if (readTimestamp === undefined && isInScratchpad(fullFilePath)) {
      return elisionVerdict(content, fileText, fullFilePath)
    }
    // Shared with NotebookEdit: an outline-only entry used to be refused here
    // as "has not been read yet", which is false and sends the model back into
    // a re-Read that returns another outline.
    if (!satisfiesReadGate(readTimestamp)) {
      // A clip-pin marker has its own replay budget, which serving would
      // reopen; a file too large to re-read is too large to show.
      const reason = readGateReasonFor(readTimestamp)
      const message = writeFamilyReadGateError(readTimestamp)
      return {
        result: false,
        message:
          reason === 'clipped' || reason === 'changed-too-large'
            ? message
            : withServedFile(message, serve(), RESUBMIT),
        errorCode: 2,
      }
    }

    if (lastWriteTime > readTimestamp.timestamp) {
      return {
        result: false,
        message: withServedFile(
          'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.',
          serve(),
          MERGE,
        ),
        errorCode: 3,
      }
    }

    // A Write replaces the file wholesale, so a range Read is not enough to
    // authorize it — the unread remainder would be silently dropped — unless
    // the reads of this version together hold every line. See whole-file
    // coverage in readBeforeEditMessages.ts.
    if (
      needsWholeFileRead(readTimestamp) &&
      !seenWholeFile(readTimestamp, fileText())
    ) {
      return {
        result: false,
        message: withServedFile(
          wholeFileRequiredMessage('File', 'Writing to it', readTimestamp),
          serve(),
          RESUBMIT,
        ),
        errorCode: 4,
      }
    }

    return elisionVerdict(content, fileText, fullFilePath)
  },
  advise({ file_path, content }) {
    // The description and hygiene notes on what the write leaves (memoryFormatGuard.ts)
    const path = expandPath(file_path)
    if (!isMemoryWriteTarget(path)) return null
    return notesToAdvice(memoryWriteNotes(path, { content, isNew: !getFsImplementation().existsSync(path) }))
  },
  async call(
    input,
    context,
    _,
    parentMessage,
  ) {
    const { file_path, content } = input
    const { readFileState, updateFileHistoryState, dynamicSkillDirTriggers, agentId } = context
    const fullFilePath = expandPath(file_path)
    const dir = dirname(fullFilePath)

    // Discover skills from this file's path (fire-and-forget, non-blocking)
    const cwd = getCwd()
    const newSkillDirs = await discoverSkillDirsForPaths([fullFilePath], cwd)
    if (newSkillDirs.length > 0) {
      // Store discovered dirs for attachment display
      for (const dir of newSkillDirs) {
        dynamicSkillDirTriggers?.add(dir)
      }
      // Don't await - let skill loading happen in the background
      addSkillDirectories(newSkillDirs).catch(() => {})
    }

    // Activate conditional skills whose path patterns match this file
    activateConditionalSkillsForPaths([fullFilePath], cwd)

    await diagnosticTracker.beforeFileEditedCompat(fullFilePath)

    // Ensure parent directory exists before the atomic read-modify-write section.
    // Must stay OUTSIDE the critical section below (a yield between the staleness
    // check and writeTextContent lets concurrent edits interleave), and BEFORE the
    // write (lazy-mkdir-on-ENOENT would log a spurious atomic-write failure
    // inside writeFileSyncAndFlush before ENOENT propagates back).
    await getFsImplementation().mkdir(dir)
    if (fileHistoryEnabled()) {
      // Backup captures pre-edit content — safe to call before the staleness
      // check (idempotent v1 backup keyed on content hash; if staleness fails
      // later we just have an unused backup, not corrupt state).
      await fileHistoryTrackEdit(
        updateFileHistoryState,
        fullFilePath,
        parentMessage.uuid,
      )
    }

    // Load current state and confirm no changes since last read. An existing
    // file that is not UTF-8 is written in the encoding its last Read named,
    // or refused (readFileSyncForWrite); a new file is UTF-8.
    // Please avoid async operations between here and writing to disk to preserve atomicity.
    const readEncoding = readFileState.get(fullFilePath)?.encoding
    let meta: ReturnType<typeof readFileSyncForWrite> | null
    try {
      meta = readFileSyncForWrite(fullFilePath, readEncoding)
    } catch (e) {
      if (isENOENT(e)) {
        meta = null
      } else {
        throw e
      }
    }

    if (meta !== null) {
      const lastWriteTime = getFileModificationTime(fullFilePath)
      const lastRead = readFileState.get(fullFilePath)
      // No entry passes only in the scratchpad, as in validateInput.
      if (lastRead ? lastWriteTime > lastRead.timestamp : !isInScratchpad(fullFilePath)) {
        // Timestamp indicates modification, but on Windows timestamps can change
        // without content changes (cloud sync, antivirus, etc.). For full reads,
        // compare content as a fallback to avoid false positives.
        const isFullRead =
          lastRead &&
          lastRead.offset === undefined &&
          lastRead.limit === undefined
        // meta.content is CRLF-normalized — matches readFileState's normalized form.
        if (!isFullRead || meta.content !== lastRead.content) {
          throw new Error(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
        }
      }
    }

    const enc = meta?.encoding ?? 'utf8'
    const oldContent = meta?.content ?? null

    // Write is a full content replacement — the model sent explicit line endings
    // in `content` and meant them. Do not rewrite them. Previously we preserved
    // the old file's line endings (or sampled the repo via ripgrep for new
    // files), which silently corrupted e.g. bash scripts with \r on Linux when
    // overwriting a CRLF file or when binaries in cwd poisoned the repo sample.
    // A file that opened with a BOM keeps it: the model's content never shows
    // one (Read drops it), so writing it as sent would strip the file's.
    const keepBom = oldContent?.startsWith(BOM) === true && !content.startsWith(BOM)
    try {
      writeTextContent(fullFilePath, keepBom ? BOM + content : content, enc, 'LF')
    } catch (e) {
      if (e instanceof UnencodableTextError) throw new UnencodableWriteError(e)
      throw e
    }
    await fileHistoryRecordWrite(updateFileHistoryState, fullFilePath)

    // Notify LSP servers about file modification (didChange) and save (didSave)
    const lspManager = getLspServerManager()
    if (lspManager) {
      // Drop the file's pre-edit diagnostics so only the republish is shown
      forgetDiagnosticsForEditedFile(fullFilePath)
      // didChange: Content has been modified
      lspManager.changeFile(fullFilePath, content).catch((err: Error) => {
        logForDebugging(
          `LSP: Failed to notify server of file change for ${fullFilePath}: ${err.message}`,
        )
        logError(err)
      })
      // didSave: File has been saved to disk (triggers diagnostics in TypeScript server)
      lspManager.saveFile(fullFilePath).catch((err: Error) => {
        logForDebugging(
          `LSP: Failed to notify server of file save for ${fullFilePath}: ${err.message}`,
        )
        logError(err)
      })
    }

    // Notify VSCode about the file change for diff view
    notifyVscodeFileUpdated(fullFilePath, oldContent, content)

    // Update read timestamp, to invalidate stale writes
    readFileState.set(fullFilePath, {
      content,
      timestamp: getFileModificationTime(fullFilePath),
      offset: undefined,
      limit: undefined,
      ...(meta !== null && readEncoding !== undefined && { encoding: readEncoding }),
    })

    // Per-edit LSP diagnostic injection: wait briefly for the LSP server to
    // publish diagnostics for this file, then attach them so the model sees
    // errors in the same turn. Single await covers both create + update paths.
    const diagnosticMessages =
      await buildPostEditDiagnosticsMessages(fullFilePath)

    // Arm for tail-wait + re-engage at turn end (see FileEditTool for rationale).
    armFileForLateDiagnostics(fullFilePath, agentId)

    // CLAUDIN_WRITE_THEN (editThen.ts): the check rides this call.
    const commands = thenCommands(input.then)
    const chained = commands.length > 0 ? await runThen(commands, context) : undefined
    const thenNote = takeThenSkipNote(context)
    const checked = { ...(chained && { then: chained.runs }), ...(thenNote && { thenNote }) }
    const newMessages = [...diagnosticMessages, ...(chained?.messages ?? [])]

    if (oldContent) {
      const patch = getPatchForDisplay({
        filePath: file_path,
        fileContents: oldContent,
        edits: [
          {
            old_string: oldContent,
            new_string: content,
            replace_all: false,
          },
        ],
      })

      const data = {
        type: 'update' as const,
        filePath: file_path,
        content,
        structuredPatch: patch,
        originalFile: oldContent,
        ...checked,
      }
      // Track lines added and removed for file updates, right before yielding result
      countLinesChanged(patch)

      return {
        data,
        ...(newMessages.length > 0 && { newMessages }),
      }
    }

    const data = {
      type: 'create' as const,
      filePath: file_path,
      content,
      structuredPatch: [],
      originalFile: null,
      ...checked,
    }

    // For creation of new files, count all lines as additions, right before yielding the result
    countLinesChanged([], content)

    return {
      data,
      ...(newMessages.length > 0 && { newMessages }),
    }
  },
  mapToolResultToToolResultBlockParam({ filePath, type, then, thenNote }, toolUseID) {
    const tail = formatThen(then, thenNote)
    switch (type) {
      case 'create':
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: `File created successfully at: ${filePath}${tail}`,
        }
      case 'update':
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: `The file ${filePath} has been updated successfully.${tail}`,
        }
    }
  },
} satisfies ToolDef<InputSchema, Output>)
