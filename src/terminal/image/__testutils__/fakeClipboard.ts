// A fake Linux clipboard for the imagePaste suites.
//
// imagePaste.ts shells out (execa, `shell: true`) to `xclip … || wl-paste …`.
// This puts a stand-in `xclip` AND `wl-paste` first on PATH — both, because
// a real `wl-paste` would otherwise answer from the developer's own
// clipboard whenever the fake `xclip` declines. execa reads `process.env`
// directly, so PATH is the right lever here (unlike the bash provider's
// snapshot, see testing.md).
//
// What the clipboard holds is set per test with `clipboard.set({...})`:
//   targets — the MIME list `xclip -t TARGETS -o` prints (empty = no image)
//   type    — the one MIME `xclip -t <type> -o` will serve the file for
//   file    — the bytes served for `type`
//   text    — what `xclip -t text/plain -o` prints (absent = exit 1)
// It is carried in env vars the scripts read, all put back after each test.
//
// Also points CLAUDIN_TMPDIR at a temp dir so the screenshot path is not
// /tmp. Linux only (the scripts are POSIX sh).
//
// This is NOT a `*.test.ts` file: it declares no tests and bun does not
// collect it. It is only ever imported.

import { afterAll, afterEach, beforeAll } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const XCLIP = `#!/bin/sh
type=""
while [ $# -gt 0 ]; do
  case "$1" in
    -t) type="$2"; shift ;;
  esac
  shift
done
case "$type" in
  TARGETS)
    [ -n "$FAKE_CLIP_TARGETS" ] && printf '%s\\n' "$FAKE_CLIP_TARGETS"
    exit 0 ;;
  text/plain)
    [ -n "$FAKE_CLIP_TEXT" ] || exit 1
    printf '%s' "$FAKE_CLIP_TEXT"
    exit 0 ;;
  *)
    if [ -n "$FAKE_CLIP_FILE" ] && [ "$type" = "$FAKE_CLIP_TYPE" ]; then
      cat "$FAKE_CLIP_FILE"
      exit 0
    fi
    exit 1 ;;
esac
`

const WL_PASTE = `#!/bin/sh
exit 1
`

const ENV_KEYS = [
  'PATH',
  'CLAUDIN_TMPDIR',
  'FAKE_CLIP_TARGETS',
  'FAKE_CLIP_TYPE',
  'FAKE_CLIP_FILE',
  'FAKE_CLIP_TEXT',
] as const

export type ClipboardContents = {
  targets?: string
  type?: string
  file?: Buffer
  text?: string
}

export type FakeClipboard = {
  /** Temp dir for fixtures and the screenshot (CLAUDIN_TMPDIR). */
  dir(): string
  set(contents: ClipboardContents): void
  /** Where imagePaste saves the clipboard image. */
  screenshotPath(): string
}

export function useFakeClipboard(): FakeClipboard {
  const prior: Record<string, string | undefined> = {}
  let root = ''
  let n = 0

  const clearContents = () => {
    for (const k of ['FAKE_CLIP_TARGETS', 'FAKE_CLIP_TYPE', 'FAKE_CLIP_FILE', 'FAKE_CLIP_TEXT']) {
      delete process.env[k]
    }
  }

  beforeAll(() => {
    for (const k of ENV_KEYS) prior[k] = process.env[k]
    root = mkdtempSync(join(tmpdir(), 'fake-clipboard-'))
    const bin = join(root, 'bin')
    const tmp = join(root, 'tmp')
    for (const d of [bin, tmp]) mkdirSync(d, { recursive: true })
    writeFileSync(join(bin, 'xclip'), XCLIP)
    writeFileSync(join(bin, 'wl-paste'), WL_PASTE)
    chmodSync(join(bin, 'xclip'), 0o755)
    chmodSync(join(bin, 'wl-paste'), 0o755)
    process.env.PATH = `${bin}:${prior.PATH ?? ''}`
    process.env.CLAUDIN_TMPDIR = tmp
    clearContents()
  })

  afterEach(() => {
    clearContents()
  })

  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (prior[k] === undefined) delete process.env[k]
      else process.env[k] = prior[k]
    }
    rmSync(root, { recursive: true, force: true })
  })

  return {
    dir: () => join(root, 'tmp'),
    screenshotPath: () => join(root, 'tmp', 'claude_cli_latest_screenshot.png'),
    set(contents) {
      clearContents()
      if (contents.targets !== undefined) process.env.FAKE_CLIP_TARGETS = contents.targets
      if (contents.type !== undefined) process.env.FAKE_CLIP_TYPE = contents.type
      if (contents.text !== undefined) process.env.FAKE_CLIP_TEXT = contents.text
      if (contents.file) {
        const p = join(root, `clip-${n++}.bin`)
        writeFileSync(p, contents.file)
        process.env.FAKE_CLIP_FILE = p
      }
    },
  }
}
