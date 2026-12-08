---
name: openclaude-sibling-fork-reference
description: openclaude (@gitlawb) at ../openclaude is the fork claudin was cut from (9e23c2be, 2026-04-25; 12-07 provenance census — 2.8% of production lines theirs, 39.7% Claude Code; LICENSE became a three-part NOTICE crediting both on 12-07); mine their fix( stream over inherited code, not their feature list — next audit starts at 9b92b89c
type: reference
---

`@gitlawb/openclaude` is NOT just a sibling — **claudin was forked FROM it** (measured 2026-09-25): root `27454381` ("Claudio v0.1.0", 2026-04-29, `@gitlawb/claudio`) is openclaude `9e23c2be` (04-25, #813) + cherry-picks #882/#908, squashed (83% blob-identical), synced from Gitlawb/openclaude via a Gitea workflow deleted 04-30. At HEAD 71f12a8a: ~45% of distinctive lines are upstream Claude Code, ~5.5% openclaude-authored (openaiShim, codexShim, providerProfiles/ProviderManager, cacheMetrics, WebSearch providers, mcp/doctor, autoFix, wiki), 145 files ≥80% openclaude. LICENSE went from their NOTICE (with "OpenClaude contributors" renamed to "Claudio contributors") to plain MIT "Claudio Labs" on 08-14 (0c37342e). The repo is checked out at `../openclaude`. Same architecture (openaiShim, providerConfig, withRetry, Ink TUI, slash commands, MCP).

**LICENSE, resolved 2026-12-07** (deferred by the user on 09-25, done on their
ask): `LICENSE` is a three-part NOTICE — (1) Claude Code-derived code, © Anthropic
PBC, proprietary, NOT under the MIT grant, with openclaude's own "no authorization
to distribute" sentence; (2) openclaude's MIT notice reproduced verbatim from
their LICENSE lines 9-24; (3) MIT "Claudio Labs" for the rest. `package.json` and
the platform packages say `SEE LICENSE IN LICENSE`, the AUR PKGBUILD
`LicenseRef-Claudin`, the README badge "see LICENSE". GitHub stops detecting MIT;
the user accepted that. Not legal advice: the notice makes the repo truthful, it
grants nothing on Anthropic's code — only the `rewrite` branch's clean base does.
The same round (#251) rewrote the `src/` comments that cited openclaude to
describe only the code; the `/import` adapter for openclaude users
(`src/platform/import/`), comparison docs and benches keep the name on purpose.

**Why:** both forks evolve the same upstream independently. What pays is their `fix(` stream
over **inherited upstream code**, not their feature list — the 2026-09-10 audit found 17 real
bugs that way, and falsified 11 more that only matched by line number.

**How to apply:** cross-check any candidate against claudin's tree first — several things converged independently (claudin already HAS: `/goal`, reasoned-denial permission prompts, per-agent model routing in `/agents`, bypassPermissions mode, 5xx/HTML-overload retry). Verify a claim by running the real regex or function and tracing its consumers, not by matching a line. The earlier audits, with the FALSIFIED list to read before reopening any old entry, are in [[openclaude-audit-history]].

## 2026-12-07 provenance re-measure (claudin 036b4b51, openclaude HEAD 723ae725)

The census tooling exists on the `rewrite` branch only (`scripts/verify/provenance/`; its `fingerprints.bin` is the Claude Code root d2542c9a + fork point 9e23c2be, rename-tolerant). To run it without writing to either repo: `git archive rewrite scripts/verify/provenance | tar -x -C <scratch>/prov`, add `<scratch>/prov/scripts/repoRoot.ts` exporting the tree to scan as `REPO_ROOT`, then `bun <scratch>/prov/scripts/verify/provenance/census.ts` (`--json` for per-file rows). For openclaude's CURRENT HEAD, make `OPENCLAUDE` in the copied `build-fingerprints.ts` env-overridable and run it with `PROVENANCE_REF_REPO=/home/…/openclaude`; it rewrites only the scratch `fingerprints.bin`.

| | Lines | Claude Code | openclaude (fork point) | openclaude (HEAD) |
|---|---|---|---|---|
| Production | 771,602 | 306,460 (39.7%) | 21,223 (2.8%) | 20,412 (2.6%) |
| Tests and fixtures | 333,665 | 568 (0.2%) | 24,225 (7.3%) | 29,858 (8.9%) |

openclaude-authored code sits almost all in `src/providers` (16% of the slice; 0.4–4% elsewhere): ProviderManager.tsx 662/2061, codexShim 628/1463, openaiShim/messagesClient 621/1403, mcp/doctor.ts 609/703, providerConfig 473/1106, cacheMetrics 399/709. Byte-identical code files against openclaude HEAD: 101 of 4,502 (7,650 lines), nearly all untouched Claude Code (words.ts, heredoc.ts, classifyForCollapse.ts). The 09-25 "~5.5%" counted distinctive lines and the 10-06 "271,917 + 40,823" was measured on `rewrite`, so neither is a trend point against this table.

## 2026-11-25 round (their 2d98d107..9b92b89c, 31 commits; branch `fix/sibling-ports-2026-11-25`)

**Next audit starts at `9b92b89c`.** The commits were 8 fixes, 19 features and 4 chores. Seven bugs were confirmed by running claudin's own function, and all seven were ported (the user's call, 11-25). Each port has a red test first, and the 38 break-probes (12 from the review round) live in `scripts/migrations/probes/inheritedBugs20261125.json`.
- `Bash(prompt: …)` deny and ask rules failed open. A classifier error, a missing verdict or an out-of-range index came back as a non-match, so the command fell through to a literal allow. The result now carries `unavailable`, and the caller asks with a non-approvable `safetyCheck` that names the classifier's failure. A prompt-rule ask also waits until after the literal subcommand denies (`deferredAsk` in `decide.ts`). Source: the review round of their #2533.
- `fileReadCache` checked mtime only. It now checks ctime, size and inode as well (#2518).
- A multi-file drop of quoted paths came back empty. Both the file path and the image path now go through `splitPastedPaths` (#2517; they fixed the file side only).
- `renderTruncatedContent` overflowed by one cell on CJK and lost a character after a VS16 keycap. `sliceAnsi` gained `fitEnd` and `sliceAnsiCells`, and an empty slice no longer emits a reset code (#2553).
- A failed MCP list was memoized as `[]`. The fix is `memoizeWithLRUExceptFailures`. This one is our own find, made while reading their #2541.
- The `execFileNoThrow` timeout waited for `close`, which a grandchild holding the pipes delays. They had already fixed this in the default path; their #2557 only added the opt-in.

Falsified, so don't reopen them:
- **Gemini SAFETY/RECITATION (#2548):** our native transport already maps them to `refusal`.
- **Not applicable here (the code doesn't exist):** the SDK transcript pointer (#2489), the ExitWorktree hooks-spy test (#2539) and the usage rollup (#2512, #2514).
- **`getOriginalCwd` → `getProjectRoot` (#2521):** they need it because their `/cd` splits the two roots. Ours moves both.

Not ported:
- `statusLine.refreshInterval`: the user said no on 11-25.
- `/focus` and `/tui`: already rejected.
- bg `wait` and `agents` dispatch: part of the bg/daemon family.
- Repo-map: rejected twice.
- OTel export.
- `HOOK_CHAINS` and `UNATTENDED_RETRY`: deleted as dead code on 09-18.
- MCP server tasks, idle compaction, deep links and the buddy art.

The review round (three agents, 11-25) found four more after a green 19.2k suite and a 26/26 break-probe. The user took every recommended fix:
- **The fail-closed ask was an ordinary ask.** Bypass mode, a tool-wide `allow: ["Bash"]` and a PreToolUse hook's allow (`permissions.ts` steps 2a, 2b and `checkRuleBasedPermissions`) turned it back into an allow, while a matched deny held against all three. It is now a `safetyCheck`, and it prompts in bypass too: the user chose that, and in `-p` it becomes a deny.
- **The resolve at the timeout reported xclip, xsel and wl-copy as failures.** They exit 0 and leave a daemon holding the pipes. That turned off the clipboard probe in `osc.ts` and sent the screenshot copy on to xsel. Now, once `'exit'` has fired, the timeout reports the child's own code.
- **Prose that quoted an image path was taken for a drop.** Now `isDroppedPathList` takes several segments only when every one is a path. A single segment still passes, because VS Code pastes a bare filename.
- **The stale marketplace `rm` could race a timed-out `git pull`.** It now has `maxRetries: 5`.

The four `pendingClassifierCheck` arms go through `pendingClassifierCheckUnless`. `feature()` reads false under `bun test`, so a test can only reach that helper.

The live check ran on `dist/cli.mjs` against a mock `/v1/messages` with `allow: Bash(echo:*)` and `deny: Bash(prompt: …)`:
- When the classifier call answered 400, the tool result named the failure and asked for approval.
- When it answered with a clean non-match, the echo ran.
- A `touch` in the cwd is no control arm. In `-p` the path check asks before any allow is reached.

Left open:
- The prompt-rule classifier runs on `getMainLoopModel()`, so every Bash costs a call on the main model.
- `Usage.tsx:131` and `PreviewBox.tsx:169` are budget clips that slice without `fitEnd`.
- A confident prompt-ask match is still overridden by bypass and a tool-wide allow, as upstream does.
- A `tools/list` that always fails costs 3 attempts and about 3 s per sub-agent spawn. No negative TTL was added, by the user's choice.

## 2026-10-23 round (their v0.30.0..a838b670, 105 commits; #319, v1.1.49)

**Superseded start point:** the 2026-11-12 round covered `a838b670..2d98d107` (144 commits; 67 chore and similar, 58 fixes, 19 features). The next audit starts at `2d98d107`. Ported on `fix/sibling-ports-2026-11`: 87cbb5cb (wrap-ansi pin, MCP 128 MiB), df184fba (CONNECT target TLS), 2dddbb37 (sparse hooksPath), cb4a72bf (hook args, as a refusal and not their skip framework), 5e00ea45 (dir probe), 44d49522 (merge line only), and 8cab4d11 (as structured signals, not prose). Not ported: 6712d5a7 (dispatcher reset), 9bf1040e (LSP versions), 07e55212 (truncation notice), the gateway presets, the usage ledger and `/set-context-window`. Details and reasons are in [[sibling-ports-2026-11]].

Next audit starts at openclaude `a838b670`. Of the 17 confirmed in the 09-10 audit, five
were already fixed: #1 heredoc, `__proto__`, attribution block,
`argumentSubstitution` (`e58d3ead`, 09-10) and persist-before-throw
(`cf78225f`, 10-10). #319 fixed 11 of the other 12 plus 11 new
ports from their v0.31–0.33 fix stream, each with a red test first and a probe
in `scripts/migrations/probes/inheritedBugs20261023.json`. Still open on purpose:
**#17 GLM pricing** (a price-data refresh, not a bug). Ported only in part:
`d834904e` — the guard against an empty remote answer, not its atomic-replace
and transcript-lock machinery. Not ported: `87d4e3a6` (color-only banner),
because claudin already draws a plain colored rule when the banner text is empty.

Traps that round hit, worth knowing before the next one:
- **Bun's YAML splits a value at a mid-line `--- ` or `... `**, treating it as
  a document marker (`d: a --- b` → `[{d:'a'},'b']`). So anchoring the
  frontmatter regex alone made `description: a --- b` parse to `{}`.
- **`sleep N` is auto-backgrounded on timeout** (the pinned latent bug), so a
  timeout test built on `sleep` sees a background task, not a kill.
- **`fastMode.test.ts` leaked a partial `src/shared/constants/oauth.js` mock**
  until c011d5a7. A suite reading a success URL got `undefined` and answered 500.
- Their fixes are often far bigger than the bug: #2235 (permission forwarding)
  touched 31 files with 12 follow-up race fixes, and `d834904e` 1.6k lines.
  Port the guard, not the framework.
