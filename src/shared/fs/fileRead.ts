/**
 * Sync file-read path, extracted from file.ts.
 *
 * file.ts sits in the settings SCC via log.ts → types/logs.ts → types/message.ts →
 * Tool.ts → commands.ts → … Anything that needs readFileSync from file.ts
 * pulls in the whole chain. This leaf imports only fsOperations, debug,
 * errors and textEncoding, none of which reaches back into that chain.
 *
 * detectFileEncoding/detectLineEndings stay in file.ts — they call logError
 * (log.ts → SCC) on unexpected failures. The -ForResolvedPath/-ForString
 * helpers here are the pure parts; callers who need the logging wrappers
 * import from file.ts.
 */

import { isUtf8 } from 'buffer'
import { logForDebugging } from 'src/shared/debug.js'
import { NonUtf8FileError, UnencodableTextError } from 'src/shared/errors.js'
import { getFsImplementation, safeResolvePath } from 'src/shared/fs/fsOperations.js'
import {
  createTextDecoder,
  encodeText,
  encodingOverride,
  isUtf16Label,
} from 'src/shared/fs/textEncoding.js'

export type LineEndingType = 'CRLF' | 'LF'

export function detectEncodingForResolvedPath(
  resolvedPath: string,
): BufferEncoding {
  const { buffer, bytesRead } = getFsImplementation().readSync(resolvedPath, {
    length: 4096,
  })

  // Empty files should default to utf8, not ascii
  // This fixes a bug where writing emojis/CJK to empty files caused corruption
  if (bytesRead === 0) {
    return 'utf8'
  }

  if (bytesRead >= 2) {
    if (buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf16le'
  }

  if (
    bytesRead >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    return 'utf8'
  }

  // For non-empty files, default to utf8 since it's a superset of ascii
  // and handles all Unicode characters properly
  return 'utf8'
}

export function detectLineEndingsForString(content: string): LineEndingType {
  let crlfCount = 0
  let lfCount = 0

  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      if (i > 0 && content[i - 1] === '\r') {
        crlfCount++
      } else {
        lfCount++
      }
    }
  }

  return crlfCount > lfCount ? 'CRLF' : 'LF'
}

/**
 * Like readFileSync but also returns the detected encoding and original line
 * ending style in one filesystem pass. Callers writing the file back (e.g.
 * FileEditTool) can reuse these instead of calling detectFileEncoding /
 * detectLineEndings separately, which would each redo safeResolvePath +
 * readSync(4KB).
 */
export function readFileSyncWithMetadata(filePath: string): {
  content: string
  encoding: BufferEncoding
  lineEndings: LineEndingType
  /** The text before CRLF normalization, for restoreLineEndings (lineEndings.ts). */
  raw: string
} {
  const fs = getFsImplementation()
  const { resolvedPath, isSymlink } = safeResolvePath(fs, filePath)

  if (isSymlink) {
    logForDebugging(`Reading through symlink: ${filePath} -> ${resolvedPath}`)
  }

  const encoding = detectEncodingForResolvedPath(resolvedPath)
  const raw = fs.readFileSync(resolvedPath, { encoding })
  // Detect line endings from the raw head before CRLF normalization erases
  // the distinction. 4096 code units is ≥ detectLineEndings's 4096-byte
  // readSync sample (line endings are ASCII, so the unit mismatch is moot).
  const lineEndings = detectLineEndingsForString(raw.slice(0, 4096))
  return {
    content: raw.replaceAll('\r\n', '\n'),
    encoding,
    lineEndings,
    raw,
  }
}

/**
 * readFileSyncWithMetadata for a change that writes no text (a delete), from
 * one read of the bytes, which come back too: a rollback puts back those
 * bytes, where the decode is lossy for a file that is not UTF-8 and would
 * return a binary as U+FFFD.
 */
export function readFileSyncAsIs(filePath: string): ReturnType<typeof readFileSyncWithMetadata> & { bytes: Buffer } {
  const fs = getFsImplementation()
  const { resolvedPath, isSymlink } = safeResolvePath(fs, filePath)

  if (isSymlink) {
    logForDebugging(`Reading through symlink: ${filePath} -> ${resolvedPath}`)
  }

  const bytes = fs.readFileBytesSync(resolvedPath)
  // detectEncodingForResolvedPath's verdict, from the bytes in hand.
  const encoding: BufferEncoding =
    bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8'
  const raw = bytes.toString(encoding)
  return {
    content: raw.replaceAll('\r\n', '\n'),
    encoding,
    lineEndings: detectLineEndingsForString(raw.slice(0, 4096)),
    raw,
    bytes,
  }
}

export function readFileSync(filePath: string): string {
  return readFileSyncWithMetadata(filePath).content
}

export type DecodedTextFile = { text: string; encoding: string }

/**
 * A file's bytes as text an edit can write back byte for byte, or null when
 * there is no such reading of them. One decoder for every writer, so Edit's
 * validation and its write can never disagree about a file.
 *
 * - a UTF-16LE BOM → utf16le, as before;
 * - a `readEncoding` that is UTF-16 (either byte order), before UTF-8;
 * - valid UTF-8 → utf8, as before;
 * - anything else only in `readEncoding`, the encoding the model's last Read
 *   of the file named, decoded by the decoder Read used (so `old_string`
 *   matches what the model saw), and only when encoding the text again
 *   reproduces the bytes exactly. EUC-JP reads № from two codes (AD E2 and
 *   8F A2 F1) and is written with the first, and a file holding the second
 *   fails here: that is a refusal, never a write.
 *
 * Without the check every byte UTF-8 cannot decode became U+FFFD (`ef bf bd`)
 * on disk, even when the edit touched one ASCII line.
 */
export function decodeTextFile(
  bytes: Buffer,
  readEncoding?: string,
): DecodedTextFile | null {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: bytes.toString('utf16le'), encoding: 'utf16le' }
  }
  const label = recordedLabel(readEncoding)
  // ASCII text in UTF-16 is valid UTF-8 too, every other byte a NUL: a UTF-16
  // encoding the Read named wins whenever it round-trips.
  if (label !== null && isUtf16Label(label)) {
    const decoded = decodeRoundTrip(bytes, label)
    if (decoded !== null) return decoded
  }
  if (isUtf8(bytes)) return { text: bytes.toString('utf8'), encoding: 'utf8' }
  return label === null ? null : decodeRoundTrip(bytes, label)
}

/**
 * The encoding the model's last Read named, as a TextDecoder label, or null.
 * `utf16le` is the name decodeTextFile's BOM arm hands back, so a writer
 * re-reading what it staged passes it; it is no label TextDecoder knows.
 */
function recordedLabel(readEncoding: string | undefined): string | null {
  return readEncoding === undefined || readEncoding === 'utf16le'
    ? null
    : encodingOverride(readEncoding)
}

/** `bytes` in `label`, decoded as Read decodes it, when encoding the text again reproduces them exactly. */
function decodeRoundTrip(bytes: Buffer, label: string): DecodedTextFile | null {
  const decoder = createTextDecoder(label, { ignoreBOM: true })
  const text = decoder.decode(bytes)
  try {
    return encodeText(text, decoder.encoding).equals(bytes)
      ? { text, encoding: decoder.encoding }
      : null
  } catch (e) {
    if (e instanceof UnencodableTextError) return null
    throw e
  }
}

/**
 * True when a UTF-8 decode of a file is not the text to edit and its bytes
 * must go through decodeTextFile: the decode holds U+FFFD, or the model's last
 * Read named a UTF-16 encoding, which UTF-8 never fails on ASCII text.
 */
export function needsRecordedDecode(utf8Text: string, readEncoding?: string): boolean {
  if (utf8Text.includes('\uFFFD')) return true
  const label = recordedLabel(readEncoding)
  return label !== null && isUtf16Label(label)
}

/**
 * readFileSyncWithMetadata for a caller about to write the file back (Edit,
 * Patch, Write, the sed shortcut): decoded by `decodeTextFile`, so the
 * encoding it returns is one `writeTextContent` reproduces the untouched bytes
 * in. Throws NonUtf8FileError instead of returning text that would not.
 *
 * A separate function rather than a mode of readFileSyncWithMetadata: its
 * readers (settings, the IDE diff, the read-state refresh after a write) take
 * a lossy decode of a foreign file over an exception, as they always have.
 */
export function readFileSyncForWrite(
  filePath: string,
  readEncoding?: string,
): {
  content: string
  encoding: string
  lineEndings: LineEndingType
  raw: string
} {
  const fs = getFsImplementation()
  const { resolvedPath, isSymlink } = safeResolvePath(fs, filePath)

  if (isSymlink) {
    logForDebugging(`Reading through symlink: ${filePath} -> ${resolvedPath}`)
  }

  // The read every UTF-8 file has always taken. Only a decode holding U+FFFD
  // — the mark of bytes UTF-8 could not decode — or a UTF-16 Read sends the
  // bytes through decodeTextFile, so a file that is UTF-8 pays nothing new.
  const native = detectEncodingForResolvedPath(resolvedPath)
  let text = fs.readFileSync(resolvedPath, { encoding: native })
  let encoding: string = native
  if (native === 'utf8' && needsRecordedDecode(text, readEncoding)) {
    const decoded = decodeTextFile(fs.readFileBytesSync(resolvedPath), readEncoding)
    if (decoded === null) throw new NonUtf8FileError(filePath, readEncoding)
    text = decoded.text
    encoding = decoded.encoding
  }
  return {
    content: text.replaceAll('\r\n', '\n'),
    encoding,
    lineEndings: detectLineEndingsForString(text.slice(0, 4096)),
    raw: text,
  }
}
