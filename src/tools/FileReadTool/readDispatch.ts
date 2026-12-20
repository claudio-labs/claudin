import type { Base64ImageSource } from '@anthropic-ai/sdk/resources/index.mjs'
import { isUtf8 } from 'buffer'
import { readdir, readFile as readFileAsync } from 'fs/promises'
import * as path from 'path'
import {
  PDF_AT_MENTION_INLINE_THRESHOLD,
  PDF_MAX_PAGES_PER_READ,
} from 'src/shared/constants/apiLimits.js'
import { memoryScopeOf } from 'src/memory/memdir/memoryDirs.js'
import { subjectIndexFor } from 'src/memory/memdir/derivedIndex.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import { isSavedResultPath } from 'src/agent/tools/toolResultFiles.js'
import { DEFAULT_MAX_RESULT_SIZE_CHARS } from 'src/tools/constants/toolLimits.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import {
  detectOutlineLangFromPath,
  SCAN_MAX_BYTES,
} from 'src/tools/shared/codeOutline/scanSymbols.js'
import { getFsImplementation } from 'src/shared/fs/fsOperations.js'
import { logError } from 'src/shared/log.js'
import { encodingOverride } from 'src/shared/fs/textEncoding.js'
import { readNotebook } from 'src/tools/shared/notebook.js'
import { extractPDFPages, getPDFPageCount, readPDF } from 'src/shared/fs/pdf.js'
import {
  isPDFExtension,
  isPDFSupported,
  parsePDFPageRange,
} from 'src/shared/fs/pdfUtils.js'
import {
  FileTooLargeError,
  type ReadFileRangeResult,
  readFileInRange,
} from 'src/shared/fs/readFileInRange.js'
import {
  createImageMetadataText,
  maybeResizeAndDownsampleImageBuffer,
} from 'src/terminal/image/imageResizer.js'
import { jsonStringify } from 'src/platform/slowOperations.js'
import { formatFileSize } from 'src/shared/text/format.js'
import {
  IMAGE_EXTENSIONS,
  MaxFileReadTokenExceededError,
  validateContentTokens,
} from 'src/tools/FileReadTool/guards.js'
import { readImageWithTokenBudget } from 'src/tools/FileReadTool/imageRead.js'
import { pageOverCap } from 'src/tools/FileReadTool/overCapPage.js'
import {
  autoOutlineOnElisionEnabled,
  autoOutlineThresholdChars,
  autoOutlineThresholdLines,
  findSymbolEntry,
  formatSymbolList,
  makeOutlineData,
  makeSymbolOutlineData,
  makeTextPreviewData,
  makeUnfoldData,
  noOutlineLanguageNote,
  outlineIsWorthThePivot,
  proseReadsWhole,
  READ_AUTO_OUTLINE_MIN_SYMBOLS,
  refuseStructureOnLargeFile,
  scanFile,
  symbolsInside,
  textPreviewApplies,
} from 'src/tools/FileReadTool/outlineView.js'
import { markMemoryFileRead } from 'src/tools/FileReadTool/resultContent.js'
import { expiresOf, obsoleteOf, verifiedOf } from 'src/memory/memdir/memoryExpires.js'
import { contradictsOf, missingCode } from 'src/memory/memdir/memoryHygiene.js'
import { codeContextOf } from 'src/memory/memdir/memoryAudit.js'
import type { Output } from 'src/tools/FileReadTool/schemas.js'
import { getEffectiveContextWindowSize } from 'src/agent/compact/autoCompact.js'
import { tokenCountWithEstimation } from 'src/agent/context/tokens.js'

/**
 * `symbol=` named nothing the file declares. Its own class so the batch Read
 * can put every miss on one line instead of one error per file
 * (batchRead.ts); the message is the single Read's, byte for byte, and
 * `available` is the list of symbols it names, for the batch's line.
 */
export class SymbolNotFoundError extends Error {
  constructor(
    readonly symbol: string,
    message: string,
    readonly available: string = '',
  ) {
    super(message)
  }
}

/**
 * Inner implementation of call, separated to allow ENOENT handling in the outer call.
 */
export async function callInner(
  file_path: string,
  fullFilePath: string,
  resolvedFilePath: string,
  ext: string,
  offset: number,
  limit: number | undefined,
  pages: string | undefined,
  view: 'outline' | 'full' | undefined,
  symbol: string | undefined,
  encoding: string | undefined,
  maxSizeBytes: number,
  maxTokens: number,
  readFileState: ToolUseContext['readFileState'],
  context: ToolUseContext,
  messageId: string | undefined,
): Promise<{
  data: Output
  newMessages?: ReturnType<typeof createUserMessage>[]
}> {
  // A team subject's MEMORY.md is never on disk: its index is derived from
  // the memories under it whenever it is read (derivedIndex.ts)
  const subjectIndex = path.basename(fullFilePath) === 'MEMORY.md' ? subjectIndexFor(fullFilePath) : null
  if (subjectIndex !== null) {
    const all = subjectIndex.split('\n')
    const lines = all.slice(offset - 1, limit === undefined ? undefined : offset - 1 + limit)
    return {
      data: {
        type: 'text' as const,
        file: { filePath: file_path, content: lines.join('\n'), numLines: lines.length, startLine: offset, totalLines: all.length },
      },
    }
  }

  // --- Notebook ---
  if (ext === 'ipynb') {
    const cells = await readNotebook(resolvedFilePath)
    const cellsJson = jsonStringify(cells)

    const cellsJsonBytes = Buffer.byteLength(cellsJson)
    if (cellsJsonBytes > maxSizeBytes) {
      throw new Error(
        `Notebook content (${formatFileSize(cellsJsonBytes)}) exceeds maximum allowed size (${formatFileSize(maxSizeBytes)}). ` +
          `Use ${BASH_TOOL_NAME} with jq to read specific portions:\n` +
          `  cat "${file_path}" | jq '.cells[:20]' # First 20 cells\n` +
          `  cat "${file_path}" | jq '.cells[100:120]' # Cells 100-120\n` +
          `  cat "${file_path}" | jq '.cells | length' # Count total cells\n` +
          `  cat "${file_path}" | jq '.cells[] | select(.cell_type=="code") | .source' # All code sources`,
      )
    }

    await validateContentTokens(cellsJson, ext, maxTokens)

    // Get mtime via async stat (single call, no prior existence check)
    const stats = await getFsImplementation().stat(resolvedFilePath)
    readFileState.set(fullFilePath, {
      content: cellsJson,
      timestamp: Math.floor(stats.mtimeMs),
      offset,
      limit,
      toolUseId: context.toolUseId,
    })
    context.nestedMemoryAttachmentTriggers?.add(fullFilePath)

    const data = {
      type: 'notebook' as const,
      file: { filePath: file_path, cells },
    }

    return { data }
  }

  // --- Image (single read, no double-read) ---
  if (IMAGE_EXTENSIONS.has(ext)) {
    // Images have their own size limits (token budget + compression) —
    // don't apply the text maxSizeBytes cap.
    const data = await readImageWithTokenBudget(resolvedFilePath, maxTokens)
    context.nestedMemoryAttachmentTriggers?.add(fullFilePath)

    const metadataText = data.file.dimensions
      ? createImageMetadataText(data.file.dimensions)
      : null

    return {
      data,
      ...(metadataText && {
        newMessages: [
          createUserMessage({ content: metadataText, isMeta: true }),
        ],
      }),
    }
  }

  // --- PDF ---
  if (isPDFExtension(ext)) {
    if (pages) {
      const parsedRange = parsePDFPageRange(pages)
      const extractResult = await extractPDFPages(
        resolvedFilePath,
        parsedRange ?? undefined,
      )
      if (!extractResult.success) {
        throw new Error(extractResult.error.message)
      }
      const entries = await readdir(extractResult.data.file.outputDir)
      const imageFiles = entries.filter(f => f.endsWith('.jpg')).sort()
      const imageBlocks = await Promise.all(
        imageFiles.map(async f => {
          const imgPath = path.join(extractResult.data.file.outputDir, f)
          const imgBuffer = await readFileAsync(imgPath)
          const resized = await maybeResizeAndDownsampleImageBuffer(
            imgBuffer,
            imgBuffer.length,
            'jpeg',
          )
          return {
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type:
                `image/${resized.mediaType}` as Base64ImageSource['media_type'],
              data: resized.buffer.toString('base64'),
            },
          }
        }),
      )
      return {
        data: extractResult.data,
        ...(imageBlocks.length > 0 && {
          newMessages: [
            createUserMessage({ content: imageBlocks, isMeta: true }),
          ],
        }),
      }
    }

    const pageCount = await getPDFPageCount(resolvedFilePath)
    if (pageCount !== null && pageCount > PDF_AT_MENTION_INLINE_THRESHOLD) {
      throw new Error(
        `This PDF has ${pageCount} pages, which is too many to read at once. ` +
          `Use the pages parameter to read specific page ranges (e.g., pages: "1-5"). ` +
          `Maximum ${PDF_MAX_PAGES_PER_READ} pages per request.`,
      )
    }

    if (!isPDFSupported()) {
      throw new Error(
        'Reading full PDFs is not supported with this model. Use a newer model (Sonnet 3.5 v2 or later), ' +
          `or use the pages parameter to read specific page ranges (e.g., pages: "1-5", maximum ${PDF_MAX_PAGES_PER_READ} pages per request). ` +
          'Page extraction requires poppler-utils: install with `brew install poppler` on macOS or `apt-get install poppler-utils` on Debian/Ubuntu.',
      )
    }

    const readResult = await readPDF(resolvedFilePath)
    if (!readResult.success) {
      throw new Error(readResult.error.message)
    }
    const pdfData = readResult.data

    return {
      data: pdfData,
      newMessages: [
        createUserMessage({
          content: [
            {
              type: 'document',
              source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: pdfData.file.base64,
              },
            },
          ],
          isMeta: true,
        }),
      ],
    }
  }

  // --- Smart Code Navigation: outline / unfold views ---
  // Precedence: symbol > view > offset/limit. Honoured at any file size.
  const outlineLang = detectOutlineLangFromPath(fullFilePath)
  const signal = context.abortController.signal
  // How big a body may be and still come back whole (autoOutlineThresholdChars):
  // counted once, and only by a Read that asks.
  let wholeBodyChars: number | undefined
  const fitsWholeChars = (): number =>
    (wholeBodyChars ??= autoOutlineThresholdChars(freeContextTokens(context)))
  // A symbol whose body is over the token cap, read below as the range it is.
  let pagedSymbol: string | undefined

  if (outlineLang && symbol !== undefined) {
    const scanned = await scanFile(resolvedFilePath, outlineLang, signal, {
      encoding,
    })
    if (scanned) {
      const entry = findSymbolEntry(scanned.entries, symbol)
      if (!entry) {
        const available = formatSymbolList(scanned.entries.map(e => e.name))
        throw new SymbolNotFoundError(
          symbol,
          `Symbol '${symbol}' not found in ${file_path}. ` +
            `Available symbols: ${available}. ` +
            `Call Read(file_path, view='outline') to see the full structure.`,
          available,
        )
      }
      // A symbol big enough to trip the auto-pivot gets the same treatment the
      // pivot gives a file: its own structure instead of its body. `REPL`
      // spans 2,785 lines, and answering `symbol='REPL'` with all of them is
      // the wall of text the pivot exists to avoid, reached through a
      // different door. Only when the symbol actually HAS an index — below the
      // symbol floor there is nothing to show and the body is the answer.
      if (
        view !== 'full' &&
        entry.endLine - entry.startLine + 1 >= autoOutlineThresholdLines(fitsWholeChars())
      ) {
        const inner = symbolsInside(scanned.entries, entry)
        if (inner.length >= READ_AUTO_OUTLINE_MIN_SYMBOLS) {
          return makeSymbolOutlineData(
            scanned,
            entry,
            inner,
            file_path,
            fullFilePath,
            readFileState,
          )
        }
      }
      const body = scanned.lines.slice(entry.startLine - 1, entry.endLine).join('\n')
      if (!(await overTokenCap(body, ext, maxTokens))) {
        return makeUnfoldData(
          scanned,
          entry,
          file_path,
          fullFilePath,
          readFileState,
          context.toolUseId,
        )
      }
      // A body over the token cap is read as the range it is, and the paging
      // below answers it: its first page, and where the next one starts.
      // Returned whole, it went past the cap Read's results are never clipped
      // for (FileReadTool.ts, maxResultSizeChars).
      pagedSymbol = symbol
      offset = entry.startLine
      limit = entry.endLine - entry.startLine + 1
      symbol = undefined
      view = undefined
    } else {
      // Scan empty. Small file: degrade to a normal read, which is the cheaper
      // answer anyway. Large file: say so rather than answering `symbol=` with
      // the entire body.
      await refuseStructureOnLargeFile(
        resolvedFilePath,
        file_path,
        `symbol '${symbol}'`,
        fitsWholeChars(),
      )
    }
  }

  if (outlineLang && view === 'outline') {
    const scanned = await scanFile(resolvedFilePath, outlineLang, signal, {
      encoding,
    })
    if (scanned) {
      return makeOutlineData(
        scanned,
        file_path,
        fullFilePath,
        readFileState,
        'explicit',
      )
    }
    // Same rule as the symbol arm above.
    await refuseStructureOnLargeFile(
      resolvedFilePath,
      file_path,
      `view: 'outline'`,
      fitsWholeChars(),
    )
  }

  // --- Text file (single async read via readFileInRange) ---
  // offset is normalized to >= 1 in call() before reaching here.
  const lineOffset = offset - 1
  // The head+tail preview answers a whole-file Read of a file no outline
  // language covers: a vanilla one, and a `view='outline'` one, which has no
  // skeleton to give — before 2026-12-09 that one ended in "exceeds maximum
  // allowed tokens" over the cap, or the whole body under it (census F2).
  const textPreviewWanted =
    !outlineLang &&
    symbol === undefined &&
    (view === undefined || view === 'outline') &&
    offset === 1 &&
    limit === undefined
  const previewAsked = view === 'outline'
  let readResult: ReadFileRangeResult | undefined
  let overCapNote: string | undefined
  try {
    readResult = await readFileInRange(
      resolvedFilePath,
      lineOffset,
      limit,
      limit === undefined ? maxSizeBytes : undefined,
      signal,
      { encoding },
    )
    await validateContentTokens(readResult.content, ext, maxTokens)
  } catch (e) {
    const overCap =
      e instanceof FileTooLargeError ||
      e instanceof MaxFileReadTokenExceededError
    // A range that was read goes on to its first page below; only a whole
    // file, or one the byte cap kept from being read, outlines here.
    const rangeRead = (offset !== 1 || limit !== undefined) && readResult !== undefined
    // Over-cap auto-outline: a plain Read that blew the byte or token cap
    // becomes a structural outline instead of a dead-end error. Only when
    // no explicit view/symbol was requested and the file is a code file.
    if (outlineLang && symbol === undefined && view === undefined && overCap && !rangeRead) {
      const scanned = await scanFile(resolvedFilePath, outlineLang, signal, {
        encoding,
      })
      if (scanned) {
        return makeOutlineData(
          scanned,
          file_path,
          fullFilePath,
          readFileState,
          'overcap',
        )
      }
    }
    // The plain-text sibling: over the cap, a `.txt`/`.log` used to be a
    // dead end ("exceeds maximum allowed tokens") and the model's next move
    // was `head`/`wc -l` in Bash. Serve the head+tail preview instead — from
    // the body already read when only the TOKEN cap tripped, else from a
    // byte-capped re-read (same cap the symbol scan uses).
    if (autoOutlineOnElisionEnabled() && textPreviewWanted && overCap) {
      const preview = await readTextForPreview(
        readResult,
        resolvedFilePath,
        signal,
        encoding,
      )
      if (preview) {
        return makeTextPreviewData(
          preview.content,
          preview.lines,
          preview.totalBytes,
          preview.mtimeMs,
          file_path,
          fullFilePath,
          readFileState,
          { truncated: preview.truncated, asked: previewAsked ? 'outline' : undefined, encoding },
        )
      }
    }
    // view='full' or a range past the token cap: the first page of what was
    // asked, read as the range it is, so the read gate records exactly its
    // lines (overCapPage.ts). A plain Read keeps the two pivots above.
    if (
      !(e instanceof MaxFileReadTokenExceededError) ||
      readResult === undefined ||
      symbol !== undefined ||
      (view !== 'full' && offset === 1 && limit === undefined)
    ) {
      throw e
    }
    const page = await pageOverCap(
      readResult.content,
      e,
      {
        filePath: file_path,
        startLine: offset,
        totalLines: readResult.totalLines,
        wholeFile: offset === 1 && limit === undefined,
        symbol: pagedSymbol,
      },
      candidate => validateContentTokens(candidate, ext, maxTokens),
    )
    overCapNote = page.note
    readResult = {
      ...readResult,
      content: page.content,
      lineCount: page.numLines,
      readBytes: Buffer.byteLength(page.content),
    }
    // From here on this is a ranged read of `page.numLines` lines: no pivot, and the
    // read state below records the range.
    limit = page.numLines
  }

  const { content, lineCount, totalLines, totalBytes, readBytes, mtimeMs } =
    readResult

  // AUTO_OUTLINE_ON_ELISION: a vanilla full-file Read of a large code file
  // (≥ autoOutlineThresholdChars: 10k, more with the window free) returns a structural outline
  // instead of the full body. With a large literal body in tool_result Opus
  // 4.8 reliably starts narrating ("preciso do trecho do meio") and re-Reads
  // in smaller windows — by far the dominant narration pattern in bench
  // samples. Returning the outline removes the stimulus entirely; the
  // appended footer tells the model how to opt back in to the full body.
  //
  // Skip when the caller already targeted a slice (offset/limit), explicitly
  // asked for the full body (view==='full'), asked for outline themselves
  // (handled above), pinned a symbol, or the file is below both thresholds.
  //
  // Two triggers share one scan: the char trigger pivots on any symbol table;
  // the line trigger additionally requires the outline to be a usable INDEX of
  // the file (outlineIsWorthThePivot), so a long single-function file — or a
  // 697-line one whose parser found three symbols — still returns its body,
  // which at that size is the cheaper answer anyway. The scan reuses the
  // in-memory `content` (a full read, since offset===1 && limit===undefined)
  // to avoid a redundant disk read.
  if (
    autoOutlineOnElisionEnabled() &&
    outlineLang &&
    symbol === undefined &&
    view === undefined &&
    offset === 1 &&
    limit === undefined &&
    !proseReadsWhole(outlineLang, content.length, totalLines)
  ) {
    const thresholdChars = fitsWholeChars()
    const charTrigger = content.length >= thresholdChars
    const lineTrigger = totalLines >= autoOutlineThresholdLines(thresholdChars)
    if (charTrigger || lineTrigger) {
      const scanned = await scanFile(resolvedFilePath, outlineLang, signal, {
        preloaded: {
          source: content,
          mtimeMs,
          truncated: readResult.truncatedByBytes ?? false,
        },
        encoding,
      })
      if (
        scanned &&
        (charTrigger ||
          outlineIsWorthThePivot(scanned.entries.length, totalLines))
      ) {
        return makeOutlineData(
          scanned,
          file_path,
          fullFilePath,
          readFileState,
          'pivot',
        )
      }
      // below the symbol gate (or scan empty) — fall through to the full body
    }
  }

  // The same policy for a file the language gate cannot outline: a vanilla
  // Read of a large `.txt`/`.log`/extensionless body returns its head and
  // tail with the line count. Same escapes as the code pivot — an explicit
  // view, a symbol, or a range all mean the caller has already chosen. A
  // result this session saved whole is no file to sample: its clip stub
  // promised the full result, and it already passed the token cap above
  // (census 11-22..26: the preview cost a second Read of a 20 KB saved
  // diff). Past the line a tool ships a result whole under, the file is a
  // paged result, shown one page, and keeps the preview.
  if (
    autoOutlineOnElisionEnabled() &&
    textPreviewWanted &&
    textPreviewApplies(content.length, totalLines, fitsWholeChars()) &&
    !(content.length <= DEFAULT_MAX_RESULT_SIZE_CHARS && isSavedResultPath(fullFilePath))
  ) {
    const lines = content.split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    return makeTextPreviewData(
      content,
      lines,
      totalBytes,
      mtimeMs,
      file_path,
      fullFilePath,
      readFileState,
      { asked: previewAsked ? 'outline' : undefined, encoding },
    )
  }

  const override = encodingOverride(encoding)
  readFileState.set(fullFilePath, {
    content,
    timestamp: Math.floor(mtimeMs),
    offset,
    limit,
    toolUseId: context.toolUseId,
    // What Edit, Patch and Write keep a file that is not UTF-8 in.
    ...(override !== null && { encoding: override }),
  })
  context.nestedMemoryAttachmentTriggers?.add(fullFilePath)

  // Only a whole-file outline request that came back whole says so: a range
  // asked with view='outline' returns the range, not the file.
  const outlineNote = overCapNote ?? (textPreviewWanted && previewAsked ? noOutlineLanguageNote(file_path) : undefined)
  const encodingNote = override === null ? await nonUtf8Note(resolvedFilePath, file_path, content) : undefined
  const note = outlineNote !== undefined && encodingNote !== undefined ? `${outlineNote}\n${encodingNote}` : (outlineNote ?? encodingNote)
  const data = {
    type: 'text' as const,
    file: {
      filePath: file_path,
      content,
      numLines: lineCount,
      startLine: offset,
      totalLines,
      ...(note === undefined ? {} : { note }),
    },
  }
  // A memory file of any directory gets the read note (memoryAge.ts): its
  // age, and its `expires:` date and `contradicts:` names when this read
  // starts at the frontmatter; outside the global dir, which cites other
  // repositories, the code it cites that this one no longer has, unless it
  // was checked and kept (`verified:`).
  const memoryScope = memoryScopeOf(fullFilePath)
  if (memoryScope !== null) {
    const checksCode = memoryScope !== 'global' && path.basename(fullFilePath) !== 'MEMORY.md' && !(offset === 1 && verifiedOf(content) !== null)
    markMemoryFileRead(data, {
      mtimeMs,
      expires: offset === 1 ? expiresOf(content) : null,
      contradicts: offset === 1 ? contradictsOf(content) : [],
      missingCode: checksCode ? missingCode(content, codeContextOf()) : [],
      obsolete: offset === 1 ? obsoleteOf(content) : null,
    })
  }

  return { data }
}

/** Whether `content` is over the Read token cap, by the check every Read body passes. */
async function overTokenCap(content: string, ext: string, maxTokens: number): Promise<boolean> {
  try {
    await validateContentTokens(content, ext, maxTokens)
    return false
  } catch (e) {
    if (e instanceof MaxFileReadTokenExceededError) return true
    throw e
  }
}

/**
 * The tokens left in the window of the request that asked for this Read:
 * the window autocompact works in (getEffectiveContextWindowSize — it honours
 * CLAUDIN_AUTO_COMPACT_WINDOW and /autocompact, and leaves out the summary's
 * reserve) less the one count of how full it is (tokenCountWithEstimation).
 * Undefined when there is no count to read.
 */
function freeContextTokens(context: ToolUseContext): number | undefined {
  try {
    const model = context.options?.mainLoopModel
    const messages = context.messages
    if (!model || !messages || messages.length === 0) return undefined
    return Math.max(0, getEffectiveContextWindowSize(model) - tokenCountWithEstimation(messages))
  } catch (e) {
    logError(e)
    return undefined
  }
}

/**
 * A default Read shows every byte UTF-8 cannot decode as U+FFFD, and the
 * write tools refuse to edit that text (decodeTextFile, fileRead.ts). One
 * line naming `encoding` sends the model to the Read that can be edited. Only
 * text holding U+FFFD pays for re-reading the bytes, and only a file whose
 * bytes are not UTF-8 gets the line — a UTF-8 file may hold U+FFFD itself.
 *
 * The bytes judged are the file's first NON_UTF8_NOTE_MAX_BYTES: a ranged
 * Read streams with no size cap, and lines 1-100 of a multi-GB log must not
 * load all of it. A read that fails gives no note; the Read stands.
 */
async function nonUtf8Note(
  resolvedFilePath: string,
  file_path: string,
  content: string,
): Promise<string | undefined> {
  if (!content.includes('\uFFFD')) return undefined
  let bytes: Buffer
  try {
    bytes = await getFsImplementation().readFileBytes(resolvedFilePath, NON_UTF8_NOTE_MAX_BYTES)
  } catch (e) {
    logError(e)
    return undefined
  }
  const judged = bytes.length === NON_UTF8_NOTE_MAX_BYTES ? withoutCutSequence(bytes) : bytes
  if (isUtf8(judged)) return undefined
  return `${file_path} is not valid UTF-8: each \uFFFD above stands for bytes UTF-8 cannot decode. To see its text, and before editing it, Read it again with \`encoding\` (e.g. windows-1252, shift_jis, utf-16be).`
}

/** How much of a file nonUtf8Note reads to judge it. */
const NON_UTF8_NOTE_MAX_BYTES = 1024 * 1024

/** `bytes` without the UTF-8 sequence a cut through it left incomplete, which isUtf8 would count as invalid. */
function withoutCutSequence(bytes: Buffer): Buffer {
  // Back over the continuation bytes (10xxxxxx) to the last sequence's lead byte.
  let lead = bytes.length - 1
  while (lead > 0 && bytes.length - lead < 4 && (bytes[lead]! & 0xc0) === 0x80) lead--
  const first = bytes[lead]!
  const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1
  return lead + length > bytes.length ? bytes.subarray(0, lead) : bytes
}

/**
 * The body a large plain-text preview is cut from. When the read itself
 * succeeded and only the token cap tripped, that body is reused; when the
 * byte cap tripped, the file is re-read under the scan's byte ceiling with
 * truncation allowed, so the tail — and the line count — describe what was
 * read, and the preview says so.
 */
async function readTextForPreview(
  readResult: ReadFileRangeResult | undefined,
  resolvedFilePath: string,
  signal: AbortSignal,
  encoding: string | undefined,
): Promise<{
  content: string
  lines: string[]
  totalBytes: number
  mtimeMs: number
  truncated: boolean
} | null> {
  let res = readResult
  if (!res) {
    try {
      res = await readFileInRange(
        resolvedFilePath,
        0,
        undefined,
        SCAN_MAX_BYTES,
        signal,
        { truncateOnByteLimit: true, encoding },
      )
    } catch {
      return null
    }
  }
  const lines = res.content.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  if (!textPreviewApplies(res.content.length, lines.length)) return null
  return {
    content: res.content,
    lines,
    totalBytes: res.totalBytes,
    mtimeMs: res.mtimeMs,
    truncated: res.truncatedByBytes ?? false,
  }
}
