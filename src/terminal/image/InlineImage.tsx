import { feature } from 'bun:bundle'
import { readFile } from 'node:fs/promises'
import type React from 'react'
import { useEffect, useState } from 'react'
import { Box, Text } from 'src/terminal/ink.js'
import {
  getCellPixelSize,
  getInlineImageProtocol,
  type InlineImagesMode,
  whenTerminalGraphicsProbed,
} from 'src/terminal/ink/terminal.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import { logError } from 'src/shared/log.js'
import { useReducedMotion } from 'src/terminal/hooks/useReducedMotion.js'
import {
  deleteKittyImage,
  nextImageId,
  placeholderLines,
  transmitKittyAnimation,
} from 'src/terminal/image/kittyImageProtocol.js'
import { prepareKittyImage } from 'src/terminal/image/kittyInlineImage.js'

type Props = {
  /** Fallback rendered when inline protocol unavailable or image load fails. */
  fallback: React.ReactNode
  /** Maximum height in terminal cells. */
  maxRows?: number
  /** Maximum width in terminal cells. */
  maxCols?: number
} & (
  | {
      /** Absolute path to the image file on disk. */
      path: string
      base64?: never
    }
  | {
      path?: never
      /** The image bytes as base64, for one that never touched the disk
       *  (an MCP tool's result). */
      base64: string
    }
)

/**
 * The inline-images setting, or null when images are off: the user disabled
 * them, or the `INLINE_IMAGES` build flag is off (the flag is preprocessed to
 * a boolean literal during build, so the dead branch is stripped from the
 * bundle). The banner robot goes by it too.
 */
export function getInlineImagesMode(): InlineImagesMode | null {
  if (!feature('INLINE_IMAGES')) return null
  const mode = getGlobalConfig().inlineImagesMode ?? 'auto'
  return mode === 'disable' ? null : mode
}

export function InlineImage({
  path,
  base64,
  fallback,
  maxRows = 10,
  maxCols = 80,
}: Props): React.ReactElement {
  // An animated image plays only without reduced motion; with it, its first
  // frame stands still.
  const animate = !useReducedMotion()
  const [lines, setLines] = useState<string[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const mode = getInlineImagesMode()
    if (mode === null) return

    let cancelled = false
    let allocatedId: number | null = null
    void (async () => {
      try {
        // Whether this terminal draws images is only known once it has
        // answered the startup probe, which can land after the first
        // messages mount (over SSH there is no TERM_PROGRAM to go by). The
        // fallback shows meanwhile, as it does while sharp works.
        await whenTerminalGraphicsProbed()
        if (cancelled || getInlineImageProtocol(mode) !== 'kitty') return
        const fileBuf =
          path !== undefined
            ? await readFile(path)
            : Buffer.from(base64 ?? '', 'base64')
        const { frames, rows, cols } = await prepareKittyImage(
          fileBuf,
          maxRows,
          maxCols,
          getCellPixelSize(),
          animate,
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
        // an image during streaming, never persistent corruption. The
        // terminal plays an animation's frames itself.
        process.stdout.write(transmitKittyAnimation(frames, imageId, rows, cols))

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
  }, [path, base64, maxRows, maxCols, animate])

  if (failed || lines === null) {
    // First paint: show the fallback so the user sees something
    // immediately. Once the probe and sharp finish, the state flips to
    // lines and the placeholders take over. The slot grows/shrinks
    // naturally — there is no manual cursor positioning.
    return <>{fallback}</>
  }
  return (
    <Box borderStyle="round" borderColor="subtle" flexDirection="column">
      <Text>{lines.join('\n')}</Text>
    </Box>
  )
}
