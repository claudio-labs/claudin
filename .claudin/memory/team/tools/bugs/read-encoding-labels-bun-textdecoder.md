---
name: read-encoding-labels-bun-textdecoder
description: Read's `encoding` labels differ by runtime — Bun lacks koi8-r, iso-8859-15; latin1 = cp1252
type: project
paths:
  - "src/shared/fs/textEncoding.ts"
---

**Symptom:** Read's `encoding` input promises any Encoding Standard label (`textEncoding.ts` routes every
non-UTF-8 read through `TextDecoder`), but under Bun (the compiled binary, `bun test`) `new TextDecoder`
throws for `koi8-r`, `x-mac-cyrillic` and `iso-8859-15`, so they surface as `UnknownEncodingError`. Node
(the npm `dist/cli.mjs`) has full ICU and accepts them. `latin1` and `iso-8859-1` decode with the
windows-1252 table (WHATWG), not ISO-8859-1.

**Where:** `createTextDecoder` / `assertKnownEncoding` in `src/shared/fs/textEncoding.ts`.

**Repro:** `bun -e "new TextDecoder('koi8-r')"` throws; `new TextDecoder('latin1').encoding` is
`'windows-1252'` (probed 2026-12-12).

**Matters for any encoder paired with that decoder:** iconv-lite's `latin1` is true ISO-8859-1, so
encode with the canonical `new TextDecoder(label).encoding`, never the raw label. iconv-lite also cannot
encode the five bytes windows-1252 leaves undefined (81, 8D, 8F, 90, 9D, which TextDecoder decodes to
U+0081…), so a decode→encode round trip of a file holding them fails and must be refused, not written.
`encodeText` (`textEncoding.ts`, branch `fix/opencode-tools-mcp-2026-12`, `cb311892`) does both: it
encodes under the canonical name and Edit/Patch/Write refuse a file that does not round-trip.

**Status:** open, 2026-12-12 — the missing Bun labels; found while planning, outside that round's scope.

**Why not fixed:** no user has hit it; the label list in the Read description was not changed.
