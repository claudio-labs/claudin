// Transactional multi-file write, shared by every tool that rewrites a batch of
// files in one shot (Patch, Refactor).
//
// The contract: callers stage every change in memory FIRST — so a failure to
// build any of them writes nothing — then hand the staged list here.
// `commitStagedChanges` writes in order with a per-file atomic re-check, rolls
// every already-written file back if any of them fails, and only then does the
// post-write wiring (read-state, file history, LSP, IDE notify, diagnostics).
//
// Deliberately free of any `ink`/UI import so it stays unit-testable under
// `bun test`.

import type { UUID } from 'crypto'
import { dirname, join } from 'path'
import type { StructuredPatchHunk } from 'diff'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { diagnosticTracker } from 'src/platform/diagnosticTracking.js'
import {
  armFileForLateDiagnostics,
  buildPostEditDiagnosticsMessages,
} from 'src/platform/lsp/diagnosticsForToolResult.js'
import { forgetDiagnosticsForEditedFile } from 'src/platform/lsp/LSPDiagnosticRegistry.js'
import { getLspServerManager } from 'src/platform/lsp/manager.js'
import { notifyVscodeFileUpdated } from 'src/mcp/vscodeSdkMcp.js'
import { findMemoryDir, getMemoryDirs } from 'src/memory/memdir/memoryDirs.js'
import { checkMemoryFileFormat } from 'src/memory/memdir/memoryFormatGuard.js'
import { newConfigFileError } from 'src/memory/instructions/worktreeConfig.js'
import { isTeamMemPath } from 'src/memory/memdir/teamMemPaths.js'
import { checkTeamMemSecrets } from 'src/memory/memdir/teamMemSecretGuard.js'
import { logForDebugging } from 'src/shared/debug.js'
import { countLinesChanged, getPatchFromContents } from 'src/vcs/git/diff.js'
import { countAddDel } from 'src/vcs/git/diffStat.js'
import { AbortError, isENOENT, isMissingPath } from 'src/shared/errors.js'
import {
  getFileModificationTime,
  writeFileSyncAndFlush,
  writeTextContent,
} from 'src/shared/fs/file.js'
import {
  fileHistoryEnabled,
  fileHistoryRecordWrite,
  fileHistoryTrackEdit,
} from 'src/shared/fs/fileHistory.js'
import {
  type LineEndingType,
  readFileSyncAsIs,
  readFileSyncForWrite,
} from 'src/shared/fs/fileRead.js'
import { fileReadCache } from 'src/shared/fs/fileReadCache.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { encodeText } from 'src/shared/fs/textEncoding.js'
import { logError } from 'src/shared/log.js'
import { FILE_UNEXPECTEDLY_MODIFIED_ERROR } from 'src/tools/FileEditTool/constants.js'

// A batch touching this many files prompts once even under acceptEdits — a
// large multi-file write is qualitatively different from a single edit.
export const BATCH_CONFIRM_THRESHOLD = 20

export type StagedChangeType = 'add' | 'update' | 'delete' | 'move'

export type StagedChange = {
  type: StagedChangeType
  absPath: string
  movePath?: string
  /** A move with no edit: the file is renamed, its bytes never read as text. */
  rename?: true
  /**
   * A path renamed as it is and never read: a symlink, a `.git`, an empty or
   * gitignored directory, a gitignored file. Not text, so no read-state, file
   * history or LSP; always with `rename`.
   */
  asIs?: true
  // null when the file did not exist before (an `add`).
  oldContent: string | null
  // '' for a delete.
  newContent: string
  // A Node encoding, or the label a file kept in its own encoding was read in
  // (readFileSyncForWrite).
  encoding: string
  endings: LineEndingType
  // The old file's text before CRLF normalization: a file with both endings
  // keeps each untouched line's own (writeTextContent). Absent for an add.
  rawOld?: string
  // A delete's file as bytes, what its rollback writes back: `oldContent` is
  // a lossy decode of a file that is not UTF-8, and of a binary.
  oldBytes?: Buffer
  additions: number
  deletions: number
  structuredPatch: StructuredPatchHunk[]
}

// LSP diagnostic attachment messages, derived from the wiring helper so we
// don't depend on the AttachmentMessage type's module path.
export type DiagnosticAttachment = Awaited<
  ReturnType<typeof buildPostEditDiagnosticsMessages>
>[number]

export type CommitStagedOptions = {
  /**
   * Mark the rewritten files as a partial view in `readFileState`. Use this
   * when the model never saw the file content (a mechanical rewrite it did not
   * author), so a later hand-edit is forced to Read first.
   */
  markReadStatePartial?: boolean
  /**
   * Give no `readFileState` entry to a file the model had none for (under its
   * path, or under a move's source). The changed-files watcher diffs every
   * entry whose file later changes on disk: a mechanical rewrite of files the
   * model never read made each later change to one of them a snippet.
   */
  onlyFilesAlreadyRead?: boolean
}

export type FileForStaging = {
  content: string
  fileExists: boolean
  encoding: string
  endings: LineEndingType
  /** The text before CRLF normalization; absent when the file does not exist. */
  raw?: string
  /** The bytes `content` was decoded from, for a read that writes no text (readFileAsIs). */
  bytes?: Buffer
}

/**
 * `readEncoding` is the `encoding` the model's last Read of the file named: a
 * file that is not UTF-8 is staged in it, or refused with NonUtf8FileError
 * (readFileSyncForWrite) rather than decoded into U+FFFD and written back.
 */
export function readFileForStaging(absPath: string, readEncoding?: string): FileForStaging {
  return stagingRead(() => readFileSyncForWrite(absPath, readEncoding))
}

/**
 * The read for a change that writes no text — a delete, a pure rename: the
 * bytes go or move as they are, so a file no encoding round-trips (a binary)
 * is no reason to refuse it. Its content only feeds the diff and the
 * modification check, decoded as before.
 */
export function readFileAsIs(absPath: string): FileForStaging {
  return stagingRead(() => readFileSyncAsIs(absPath))
}

function stagingRead(
  read: () => { content: string; encoding: string; lineEndings: LineEndingType; raw: string; bytes?: Buffer },
): FileForStaging {
  try {
    const meta = read()
    return {
      content: meta.content,
      fileExists: true,
      encoding: meta.encoding,
      endings: meta.lineEndings,
      raw: meta.raw,
      ...(meta.bytes !== undefined && { bytes: meta.bytes }),
    }
  } catch (e) {
    if (isENOENT(e)) {
      return { content: '', fileExists: false, encoding: 'utf8', endings: 'LF' }
    }
    throw e
  }
}

/** A change whose staging read was `readFileAsIs`. */
function writesNoText(change: StagedChange): boolean {
  return change.type === 'delete' || change.rename === true
}

/** Whether `path` names anything, a dangling symlink included. */
function lexists(path: string): boolean {
  try {
    getFsImplementation().lstatSync(path)
    return true
  } catch (e) {
    if (!isMissingPath(e)) logError(e)
    return false
  }
}

/**
 * Two names of one file: a case-only rename on a case-insensitive disk (APFS,
 * NTFS) moves `Foo.ts` to `foo.ts`, and both stat as one inode. An id past
 * 2^53 (a 64-bit NTFS file id) loses its low bits as a number, so two files
 * could pass for one: such a pair reads as two, which refuses the move rather
 * than overwrite.
 */
function isSameFile(a: string, b: string): boolean {
  const fs = getFsImplementation()
  try {
    const sa = fs.statSync(a)
    const sb = fs.statSync(b)
    return Number.isSafeInteger(sa.ino) && sa.ino === sb.ino && sa.dev === sb.dev
  } catch (e) {
    if (!isMissingPath(e)) logError(e)
    return false
  }
}

// Re-exported so Patch/Refactor keep importing it from here; the body moved
// to utils/diffStat.js so the TUI collapse path can count without pulling this
// module's LSP/MCP/team-memory graph in.
export { countAddDel }

/**
 * Stages a whole-content rewrite of an existing file. For callers that compute
 * the new text themselves (a codemod) instead of deriving it from patch hunks.
 * Throws if the file is missing or the new content would leak a secret into
 * tracked team memory, or leave a memory file without what its place requires
 * (memoryFormatGuard.ts).
 *
 * `base` is the read `newContent` was derived from. A caller that already read
 * the file MUST pass it: `oldContent` is what the commit-time modification
 * check compares disk against, so re-reading here would compare a fresh
 * snapshot with itself and silently overwrite an edit that landed in between.
 */
export function stageContentReplacement(
  absPath: string,
  newContent: string,
  base?: FileForStaging,
): StagedChange {
  const current = base ?? readFileForStaging(absPath)
  if (!current.fileExists) {
    throw new Error(`${absPath} no longer exists.`)
  }
  const secretError = checkTeamMemSecrets(absPath, newContent)
  if (secretError) throw new Error(secretError)
  const formatError = checkMemoryFileFormat(absPath, newContent)
  if (formatError) throw new Error(formatError)
  const structuredPatch = getPatchFromContents({
    filePath: absPath,
    oldContent: current.content,
    newContent,
  })
  return {
    type: 'update',
    absPath,
    oldContent: current.content,
    newContent,
    encoding: current.encoding,
    endings: current.endings,
    rawOld: current.raw,
    ...countAddDel(structuredPatch),
    structuredPatch,
  }
}

/** True when the on-disk content no longer matches what we staged. */
export function isUnexpectedlyModified(change: StagedChange): boolean {
  const fs = getFsImplementation()
  if (change.asIs) return !lexists(change.absPath) || lexists(change.movePath!)
  if (change.oldContent === null) {
    // An add: the file must still not exist.
    return fs.existsSync(change.absPath)
  }
  // A move's destination was validated as non-existent; if it appeared since
  // (TOCTOU, or call() reached without validateInput), bail out rather than
  // clobber it — writeChange would otherwise overwrite the destination
  // unconditionally before unlinking the source.
  if (
    change.type === 'move' &&
    change.movePath &&
    fs.existsSync(change.movePath) &&
    !isSameFile(change.absPath, change.movePath)
  ) {
    return true
  }
  // Re-read the way it was staged: in the encoding it was staged in, or a
  // file kept in its own encoding would be refused as not UTF-8.
  const current = writesNoText(change)
    ? readFileAsIs(change.absPath)
    : readFileForStaging(change.absPath, change.encoding)
  return !current.fileExists || current.content !== change.oldContent
}

/**
 * Stages a new file. The guards Patch runs on an Add run here too: a secret
 * bound for tracked team memory, a memory file missing what its place
 * requires, or a skill git would delete with the worktree (worktreeConfig.ts)
 * refuses the batch before anything is written.
 */
export function stageAdd(absPath: string, newContent: string): StagedChange {
  const secretError = checkTeamMemSecrets(absPath, newContent)
  if (secretError) throw new Error(secretError)
  const formatError = checkMemoryFileFormat(absPath, newContent)
  if (formatError) throw new Error(formatError)
  const placeError = newConfigFileError(absPath)
  if (placeError) throw new Error(placeError)
  const structuredPatch = getPatchFromContents({ filePath: absPath, oldContent: '', newContent })
  return {
    type: 'add',
    absPath,
    oldContent: null,
    newContent,
    encoding: 'utf8',
    endings: 'LF',
    ...countAddDel(structuredPatch),
    structuredPatch,
  }
}

/**
 * Stages a move. With no `newContent` the bytes go as they are (`rename`), a
 * binary included; with it, `base` is the read the new text was derived from,
 * which the commit-time check compares the disk against — as in
 * stageContentReplacement.
 */
export function stageMove(
  absPath: string,
  movePath: string,
  edited?: { base: FileForStaging; newContent: string },
): StagedChange {
  const current = edited?.base ?? readFileAsIs(absPath)
  if (!current.fileExists) {
    throw new Error(`${absPath} no longer exists.`)
  }
  // Where it lands is judged like any write: a file moved into team memory
  // with a secret in it, into a memory dir without its frontmatter, or to
  // where it would be deleted with the worktree, is refused whether or not
  // the move edits it.
  const landing = edited?.newContent ?? current.content
  const secretError = checkTeamMemSecrets(movePath, landing)
  if (secretError) throw new Error(secretError)
  const formatError = checkMemoryFileFormat(movePath, landing)
  if (formatError) throw new Error(formatError)
  const placeError = newConfigFileError(movePath)
  if (placeError) throw new Error(placeError)
  if (!edited) {
    return {
      type: 'move',
      absPath,
      movePath,
      rename: true,
      oldContent: current.content,
      newContent: current.content,
      encoding: current.encoding,
      endings: current.endings,
      rawOld: current.raw,
      additions: 0,
      deletions: 0,
      structuredPatch: [],
    }
  }
  const structuredPatch = getPatchFromContents({
    filePath: absPath,
    oldContent: current.content,
    newContent: edited.newContent,
  })
  return {
    type: 'move',
    absPath,
    movePath,
    oldContent: current.content,
    newContent: edited.newContent,
    encoding: current.encoding,
    endings: current.endings,
    rawOld: current.raw,
    ...countAddDel(structuredPatch),
    structuredPatch,
  }
}

/**
 * Why a path moved as it is cannot land at `movePath`, or null. Nothing is
 * read unless it lands in a memory directory, where the guards stageMove runs
 * judge it too: a gitignored notes file with a token, carried along by a
 * directory move, reached tracked team memory unread. A link is refused
 * there, since what it points at is not checked.
 */
function asIsLandingError(absPath: string, movePath: string): string | null {
  if (!isTeamMemPath(movePath) && findMemoryDir(getMemoryDirs(), movePath) === null) return null
  const fs = getFsImplementation()
  const stat = fs.lstatSync(absPath)
  if (stat.isSymbolicLink()) {
    return `Cannot move the link ${absPath} into a memory directory: what it points at is not checked, and team memory is shared with every collaborator.`
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirStringSync(absPath)) {
      const error = asIsLandingError(join(absPath, name), join(movePath, name))
      if (error) return error
    }
    return null
  }
  const { content } = readFileAsIs(absPath)
  return checkTeamMemSecrets(movePath, content) ?? checkMemoryFileFormat(movePath, content)
}

/** Stages a path renamed as it is (StagedChange.asIs): nothing is read, unless it lands in memory (asIsLandingError). */
export function stageAsIs(absPath: string, movePath: string): StagedChange {
  if (!lexists(absPath)) throw new Error(`${absPath} no longer exists.`)
  const landing = asIsLandingError(absPath, movePath)
  if (landing) throw new Error(landing)
  return {
    type: 'move',
    absPath,
    movePath,
    rename: true,
    asIs: true,
    oldContent: '',
    newContent: '',
    encoding: 'utf8',
    endings: 'LF',
    additions: 0,
    deletions: 0,
    structuredPatch: [],
  }
}

export function writeChange(change: StagedChange): void {
  const fs = getFsImplementation()
  switch (change.type) {
    case 'add':
    case 'update':
      fs.mkdirSync(dirname(change.absPath))
      writeTextContent(
        change.absPath,
        change.newContent,
        change.encoding,
        change.endings,
        change.rawOld,
      )
      break
    case 'move':
      fs.mkdirSync(dirname(change.movePath!))
      if (change.rename) {
        fs.renameSync(change.absPath, change.movePath!)
        break
      }
      // One file under two names: writing the new name and unlinking the old
      // would delete it. Rename first, then write.
      if (isSameFile(change.absPath, change.movePath!)) {
        fs.renameSync(change.absPath, change.movePath!)
        writeTextContent(change.movePath!, change.newContent, change.encoding, change.endings, change.rawOld)
        break
      }
      writeTextContent(
        change.movePath!,
        change.newContent,
        change.encoding,
        change.endings,
        change.rawOld,
      )
      fs.unlinkSync(change.absPath)
      break
    case 'delete':
      fs.unlinkSync(change.absPath)
      break
  }
}

/**
 * Encodes every text the batch writes in a file's own encoding before the
 * first write, so a character that encoding lacks refuses the whole batch
 * with nothing written (UnencodableTextError), rather than part-way through
 * with earlier files rewritten and rolled back. A Node encoding holds any text.
 */
function assertEncodable(staged: readonly StagedChange[]): void {
  for (const change of staged) {
    if (writesNoText(change) || Buffer.isEncoding(change.encoding)) continue
    encodeText(change.newContent, change.encoding)
  }
}

/** Best-effort reversal of an already-committed change. Never throws. */
export function rollbackChange(change: StagedChange): void {
  const fs = getFsImplementation()
  try {
    switch (change.type) {
      case 'add':
        if (fs.existsSync(change.absPath)) fs.unlinkSync(change.absPath)
        break
      case 'update':
      case 'delete':
        if (change.oldBytes !== undefined) {
          writeFileSyncAndFlush(change.absPath, change.oldBytes)
          fileReadCache.invalidate(change.absPath)
        } else if (change.oldContent !== null) {
          writeTextContent(
            change.absPath,
            change.oldContent,
            change.encoding,
            change.endings,
            change.rawOld,
          )
        }
        break
      case 'move':
        if (change.rename) {
          if (change.movePath && lexists(change.movePath)) fs.renameSync(change.movePath, change.absPath)
          break
        }
        if (change.movePath && isSameFile(change.absPath, change.movePath)) {
          if (change.oldContent !== null) {
            writeTextContent(change.movePath, change.oldContent, change.encoding, change.endings, change.rawOld)
          }
          fs.renameSync(change.movePath, change.absPath)
          break
        }
        if (change.oldContent !== null) {
          writeTextContent(
            change.absPath,
            change.oldContent,
            change.encoding,
            change.endings,
            change.rawOld,
          )
        }
        if (change.movePath && fs.existsSync(change.movePath)) {
          fs.unlinkSync(change.movePath)
        }
        break
    }
  } catch (e) {
    logError(e)
  }
}

/** The ancestors of `dir` that do not exist yet, deepest first: what a write there creates. */
function missingDirs(dir: string): string[] {
  const fs = getFsImplementation()
  const missing: string[] = []
  for (let at = dir; !fs.existsSync(at); at = dirname(at)) {
    missing.push(at)
    if (dirname(at) === at) break
  }
  return missing
}

/** After a rollback: the directories the batch created, deepest first, each only if left empty. */
function removeCreatedDirs(dirs: readonly string[]): void {
  const fs = getFsImplementation()
  for (const dir of [...new Set(dirs)].sort((a, b) => b.length - a.length)) {
    try {
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
    } catch (e) {
      if (!isENOENT(e)) logError(e)
    }
  }
}

function notifyLsp(target: string, content: string): void {
  const lspManager = getLspServerManager()
  if (!lspManager) return
  forgetDiagnosticsForEditedFile(target)
  lspManager.changeFile(target, content).catch((err: Error) => {
    logForDebugging(`LSP: changeFile failed for ${target}: ${err.message}`)
    logError(err)
  })
  lspManager.saveFile(target).catch((err: Error) => {
    logForDebugging(`LSP: saveFile failed for ${target}: ${err.message}`)
    logError(err)
  })
}

/** The rename pairs a committed batch sends to the language server. */
export function lspRenamesOf(committed: readonly StagedChange[]): { oldPath: string; newPath: string }[] {
  return committed.flatMap(change =>
    change.type === 'move' && change.movePath && !change.asIs ? [{ oldPath: change.absPath, newPath: change.movePath }] : [],
  )
}

/**
 * workspace/didRenameFiles for every committed move, once per batch: the
 * boundary every batch write crosses (Patch's `*** Move to:`, Refactor), so a
 * language server stops answering at the old path whichever tool moved it.
 */
function notifyLspRenames(committed: readonly StagedChange[]): void {
  const renames = lspRenamesOf(committed)
  if (renames.length === 0) return
  const lspManager = getLspServerManager()
  if (!lspManager) return
  lspManager.notifyDidRenameFiles(renames).catch((err: Error) => {
    logForDebugging(`LSP: notifyDidRenameFiles failed: ${err.message}`)
    logError(err)
  })
}

/**
 * Commits a staged batch: writes in order with an atomic re-check per file and
 * best-effort rollback if a write fails part-way, then does the post-write
 * wiring for every surviving file. Returns the committed changes plus any LSP
 * diagnostic attachment messages to surface to the model.
 */
export async function commitStagedChanges(
  staged: StagedChange[],
  context: ToolUseContext,
  messageId: UUID,
  options: CommitStagedOptions = {},
): Promise<{ committed: StagedChange[]; newMessages: DiagnosticAttachment[] }> {
  const { readFileState, updateFileHistoryState, agentId, abortController } =
    context

  assertEncodable(staged)
  const committed: StagedChange[] = []
  const createdDirs: string[] = []
  try {
    for (const change of staged) {
      if (abortController.signal.aborted) {
        throw new AbortError()
      }

      if (isUnexpectedlyModified(change)) {
        throw new Error(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
      }

      const historyTargets =
        change.asIs ? [] : change.type === 'move' ? [change.absPath, change.movePath!] : [change.absPath]
      if (fileHistoryEnabled()) {
        for (const t of historyTargets) {
          await fileHistoryTrackEdit(updateFileHistoryState, t, messageId)
        }
      }
      if (!change.asIs) await diagnosticTracker.beforeFileEditedCompat(change.absPath)

      // Record the change as in-flight BEFORE touching the filesystem. A move
      // writes the destination and then unlinks the source; if that unlink
      // throws (e.g. a read-only source directory), pushing afterwards would
      // leave this change out of the rollback loop — orphaning the written
      // destination while the source survives, a half-applied move that still
      // propagates the error. rollbackChange is a no-op for a not-yet-written
      // change (its existsSync/oldContent guards), so tracking intent first
      // makes a partial write fully reversible.
      committed.push(change)
      if (change.type !== 'delete') {
        createdDirs.push(...missingDirs(dirname(change.type === 'move' ? change.movePath! : change.absPath)))
      }
      writeChange(change)
    }
  } catch (e) {
    for (let i = committed.length - 1; i >= 0; i--) {
      rollbackChange(committed[i])
    }
    removeCreatedDirs(createdDirs)
    throw e
  }

  notifyLspRenames(committed)
  const newMessages: DiagnosticAttachment[] = []
  for (const change of committed) {
    if (change.asIs) continue
    countLinesChanged(
      change.structuredPatch,
      change.type === 'add' ? change.newContent : undefined,
    )
    // What the batch left on disk, for a later rewind's conflict check: a
    // delete or a move's source leaves no file, which is recorded too.
    await fileHistoryRecordWrite(updateFileHistoryState, change.absPath)
    if (change.type === 'move') {
      await fileHistoryRecordWrite(updateFileHistoryState, change.movePath!)
    }

    if (change.type === 'delete') {
      readFileState.delete(change.absPath)
      continue
    }

    const target = change.type === 'move' ? change.movePath! : change.absPath
    const wasRead = readFileState.has(change.absPath) || readFileState.has(target)
    if (change.type === 'move') {
      readFileState.delete(change.absPath)
    }
    if (wasRead || !options.onlyFilesAlreadyRead) {
      readFileState.set(target, {
        content: change.newContent,
        timestamp: getFileModificationTime(target),
        offset: undefined,
        limit: undefined,
        ...(options.markReadStatePartial ? { isPartialView: true } : {}),
        // A file kept in its own encoding keeps it for the next edit; the two
        // native decodes need no record.
        ...(change.encoding !== 'utf8' && change.encoding !== 'utf16le' && { encoding: change.encoding }),
      })
    }
    notifyLsp(target, change.newContent)
    notifyVscodeFileUpdated(target, change.oldContent ?? '', change.newContent)
    armFileForLateDiagnostics(target, agentId)
    newMessages.push(...(await buildPostEditDiagnosticsMessages(target)))
  }

  return { committed, newMessages }
}
