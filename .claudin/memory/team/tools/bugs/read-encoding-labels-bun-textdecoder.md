---
name: read-encoding-labels-bun-textdecoder
description: "Fixed by Bun 1.5.0: Read's `encoding` lacked koi8-r, iso-8859-15 under Bun; latin1 = cp1252 still holds"
type: project
paths:
  - "src/shared/fs/textEncoding.ts"
---

**Symptom:** Read's `encoding` input promises any Encoding Standard label (`textEncoding.ts` routes every
non-UTF-8 read through `TextDecoder`), but under Bun 1.3.11 (the compiled binary up to v1.2.11) `new TextDecoder`
throws for `koi8-r`, `x-mac-cyrillic` and `iso-8859-15`, so they surface as `UnknownEncodingError`. Node
(the npm `dist/cli.mjs`) accepts them. `latin1` and `iso-8859-1` decode with the windows-1252 table (WHATWG),
not ISO-8859-1.

**Where:** `createTextDecoder` / `assertKnownEncoding` in `src/shared/fs/textEncoding.ts`.

**Repro:** `bun -e "new TextDecoder('koi8-r')"` throws on 1.3.11 and works on 1.5.0; `new TextDecoder('latin1').encoding`
is `'windows-1252'` (probed 2026-12-12 and 12-31).

**Matters for any encoder paired with that decoder:** iconv-lite's `latin1` is true ISO-8859-1, so
encode with the canonical `new TextDecoder(label).encoding`, never the raw label. And some characters have two
codes, of which the encoder writes one: № in EUC-JP, 嘅 in Big5. A file holding the other does not come back the same,
so it must be refused, not written. `encodeText` (`textEncoding.ts`) encodes under the canonical name, and
Edit/Patch/Write refuse a file that does not round-trip. What iconv-lite 1.0 leaves out it takes from the decoder
(#452). The runtimes still differ there: Node reads the Hong Kong rows of Big5 as private-use characters.

**Status:** fixed on `main` by Bun 1.5.0 (#448, 2026-12-31). Released binaries have it after v1.2.11.
