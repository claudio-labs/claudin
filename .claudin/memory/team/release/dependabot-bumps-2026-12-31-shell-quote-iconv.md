---
name: dependabot-bumps-2026-12-31-shell-quote-iconv
description: "#451/#452 (12-31): shell-quote 1.12.1 splits comments as bash does; iconv-lite 1.0 lost Big5/EUC-JP"
type: project
---

#451 brought shell-quote 1.12.1, https-proxy-agent 9.1.1, ansi-tokenize 0.4.1, ajv 8.21, lru-cache 11.6.8 and AWS
3.1198. #452 brought iconv-lite 1.0. CI was red on both for something small. What mattered in each turned no test red.

**Why:**
- **shell-quote 1.12.0 → 1.12.1: the permission check.** A `#` comment now ends at its line (it ran to the end of the
  input), a `#` inside a word is literal, and an escaped backtick in double quotes loses its backslash, all as in bash.
  The splitter returns other pieces for such commands, and what is built on it had to follow: the newline and backtick
  placeholders in `platform/bash/commands.ts`, and what reads the user's rules and the protected paths whatever made the
  check ask: since #454 that is `ruledOnWhatRuns` in `bashPermissions/decide.ts`, over a bash parser
  (`platform/bash/whatRuns.ts`), and the splitter only counts for what is allowed.
- **iconv-lite 0.7.3 → 1.0.0: characters.** Its encoders follow the Encoding Standard, which skips the Hong Kong rows of
  Big5 (埗, 啲) and JIS X 0212 in EUC-JP (鷗): 9,627 characters 0.7.3 wrote. Edit refuses a file it cannot write back, so
  one of them would have locked the whole file. `DECODE_ONLY` in `textEncoding.ts` takes their bytes from the decoder.
  1.0 also writes what 0.7.3 could not in twelve single-byte encodings, the undefined bytes of windows-125x included.
  On Node, whose tables are ICU's, ╝ and ╬ of KOI8-U are lost.
- **The lockfile gave `@anthropic-ai/bedrock-sdk` its own AWS clients** (3.1200 beside our 3.1198), which the binary
  embeds. Deleting the `"@anthropic-ai/bedrock-sdk/@aws-sdk/…"` entries was enough: `bun install` leaves it so.

Audited, no action: https-proxy-agent 9.1.1 fixes a target given by IP on Node, a refused CONNECT that hung, and
`timeout`, which was ignored. The others change nothing we use.

**How to apply:**
- Prove a parser bump by replay: the Bash commands of the local transcripts, plus generated ones, through
  `bashToolHasPermission` with each version (`mock.module('shell-quote', …)`), under several sets of rules and in every
  permission mode. The suite alone had one red test, on something else.
- Prove an encoding bump with every character of every label, in both versions, on Bun and on Node: their decoders
  differ. The test "writes back everything … reads" now does it for the installed version.
- A review by an agent that had not seen the work found the one false deny of the fix (a script written by heredoc).

Previous round: [[dependabot-bumps-2026-12-30-axios-override]].
