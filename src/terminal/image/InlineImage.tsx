import { feature } from 'bun:bundle'
import { readFile } from 'node:fs/promises'
import type React from 'react'
import { useEffect, useState } from 'react'
import { Box, Text } from 'src/terminal/ink.js'
import {
  getInlineImageProtocol,
  type InlineImageProtocol,
} from 'src/terminal/ink/terminal.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import { logError } from 'src/shared/log.js'
import {
  deleteKittyImage,
  nextImageId,
  placeholderLines,
  transmitKittyImage,
} from 'src/terminal/image/kittyImageProtocol.js'
import { prepareKittyImage } from 'src/terminal/image/kittyInlineImage.js'

type Props = {
  /** Absolute path to the image file on disk. */
  path: string
  /** Fallback rendered when inline protocol unavailable or image load fails. */
  fallback: React.ReactNode
  /** Maximum height in terminal cells. */
  maxRows?: number
  /** Maximum width in terminal cells. */
  maxCols?: number
}

/**
 * Returns true when the user has not disabled inline rendering AND the
 * `INLINE_IMAGES` build flag is on (the flag is preprocessed to a boolean
 * literal during build, so the dead branch is stripped from the bundle).
 */
function inlineEnabled(): boolean {
  if (!feature('INLINE_IMAGES')) return false
  const mode = getGlobalConfig().inlineImagesMode ?? 'auto'
  return mode !== 'disable'
}

export function InlineImage({
  path,
  fallback,
  maxRows = 10,
  maxCols = 80,
}: Props): React.ReactElement {
  // Snapshot detection at mount: XTVERSION may arrive between renders, but
  // flipping protocol mid-life would shift the slot below other content and
  // break the layout. Re-mount (new path) re-evaluates.
  const [protocol] = useState<InlineImageProtocol | null>(() =>
    inlineEnabled() ? getInlineImageProtocol() : null,
  )
  const [lines, setLines] = useState<string[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (protocol !== 'kitty') return

    let cancelled = false
    let allocatedId: number | null = null
    void (async () => {
      try {
        const fileBuf = await readFile(path)
        const { pngBuf, rows, cols } = await prepareKittyImage(
          fileBuf,
          maxRows,
          maxCols,
        )

        if (cancelled) return

        const imageId = nextImageId()
        allocatedId = imageId
        // Transmit phase: writes directly to stdout, outside the Ink frame.
        // The APC payload is invisible to the cell grid — Kitty buffers
        // the bytes and only emits pixels when the matching placeholder
        // is later drawn through Ink's normal render. We accept this
        // small race window over a more invasive Ink writer integration:
        // worst case is a one-frame flicker on the very first paint of
        // an image during streaming, never persistent corruption.
        process.stdout.write(transmitKittyImage(pngBuf, imageId, rows, cols))

        setLines(placeholderLines(imageId, rows, cols))
      } catch (e) {
        if (!cancelled) {
          logError(e)
          setFailed(true)
        }
      }
    })()

    return () => {
      cancelled = true
      // Free Kitty's image buffer for this slot. Without this the
      // terminal accumulates every image across a long session even
      // though our React tree has unmounted them.
      if (allocatedId !== null) {
        try {
          process.stdout.write(deleteKittyImage(allocatedId))
        } catch {
          // best-effort; stdout may be closed during shutdown
        }
      }
    }
  }, [path, protocol, maxRows, maxCols])

  if (protocol !== 'kitty' || failed) {
    return <>{fallback}</>
  }
  if (lines === null) {
    // First paint: show the fallback so the user sees something
    // immediately. Once sharp finishes, the state flips to lines and the
    // placeholders take over. The slot grows/shrinks naturally — there is
    // no manual cursor positioning.
    return <>{fallback}</>
  }
  return (
    <Box borderStyle="round" borderColor="subtle" flexDirection="column">
      <Text>{lines.join('\n')}</Text>
    </Box>
  )
}
