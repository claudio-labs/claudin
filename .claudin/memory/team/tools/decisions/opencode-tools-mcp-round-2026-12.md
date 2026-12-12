---
name: opencode-tools-mcp-round-2026-12
description: 12-12 opencode round — ~45 fixes: non-UTF-8 edits, bad images, MCP resends, OAuth, exits
type: project
scope: tools, mcp
impact: functional
---

**Decision:** branch `fix/opencode-tools-mcp-2026-12` (plan `.claudin/plans/soft-leaping-key.md`), from a
comparison of the tools and MCP client against `../opencode` at `ea5c2690`. Fixed red first:
- **Files.** Edit, Patch and Write keep a non-UTF-8 file in the encoding the model's last Read named
  (`FileState.encoding`), behind a byte-exact round trip. iconv-lite is a direct dependency, loaded by a lazy
  static `require`, and encodes under `new TextDecoder(label).encoding`. A file with no recorded encoding
  is refused with a message naming `encoding`. Writers read through `readFileSyncForWrite`, while
  `readFileSyncWithMetadata` stays lenient for readers. Also: BOM kept, mixed line endings kept per line
  (`src/shared/fs/lineEndings.ts`, mixed files only), Patch's final newline follows the original, symlink
  chains resolved whole, a replace_all deletion removes mid-line matches, and the settings check judges
  `applyEditToFile`'s output.
- **Images.** `sanitizeImagesForAPI` is the last step of `normalizeMessagesForAPI`. It turns an empty,
  non-base64 or non-png/jpeg/gif/webp block into text, relabels a mislabelled API format, and turns an
  oversized tool_result image into text. A user's own oversized image still throws `ImageSizeError`, and
  valid images come out as the same objects. At the source: the resizer converts SVG/TIFF/HEIF/AVIF to
  PNG, decodes fully before passing an image as within limits, and refuses on a processor failure. MCP
  image parts convert one by one, and a clipboard BMP is decoded (`bmpDecode.ts`).
- **MCP calls.** A "Connection closed" call is never retried and fails with `McpRequestInterruptedError`
  ("may already have run"). Only a call whose own POST got 404/-32001, or a 400 "Server not
  initialized"/"No valid session ID", is retried. `connection.ts` closes the transport one task after an
  expiry, so that call sees its own error first. tools/call POSTs carry `keepalive: false`. A reply stream
  that ends with no reply fails the call at once (wire filter, `onRequestStreamEnd`). Also: isError joins
  every text part, `ui://` resources are hidden from ListMcpResources, a `failed` server keeps its MCP
  skills, and a missing required prompt argument gets a usage line while an empty optional one is left out.
- **OAuth and connect.**
  - `SdkHttpError` `ClientHttpAuthentication` lands needs-auth.
  - A refused proactive refresh keeps the access token.
  - Refreshes send the scope, and `scopeForRefresh` exists.
  - Google gets `access_type=offline` from a quirk table.
  - A trailing-slash issuer is accepted when it equals `error.received`.
  - stdio stderr after connect is logged, with a 1000-char tail on close.
  - needs-auth ends the reconnect loop, and a refused `subscriptions/listen` is not reopened.
- **Shell and WebFetch.**
  - The file-mode size watchdog runs from the start, foreground included.
  - A signal exit is 128+signo; interrupted and "timed out" come from ShellCommand's own kills.
  - TaskOutput tails a running file-mode task.
  - A non-positive timeout falls back to the default (`src/tools/shared/shellTimeout.ts`).
  - WebFetch: the native-fetch fallback is gone, Turndown drops script/style/noscript/template, a 303 is
    followed, and a binary body is saved raw and answered with its path.

**Why:** each one corrupted a file, poisoned the session (a bad image in the history 400s every later
request), ran an MCP tool twice, hung on a lost reply, filled the disk in the foreground or fetched past
the SSRF guard. The repro on main `b31c07d9` had 69 reds, 92 once ported into colocated suites.

**What changes for a teammate:**
- Exit codes: SIGTERM 144 → 143, SIGKILL 1 → 137. BuildTool, GitTool, TypecheckTool, ContainerTool,
  MonitorTool and WaitFor still read a 143 as their timeout (`SIGTERM_EXIT`). A command's own exit 143
  matches that too; this is pre-existing and was left alone.
- Bun's fetch silently re-sends a POST when a reused keep-alive socket closes before any answer (Node
  never does), and a `Connection: close` header does not stop it. Keep `keepalive: false` on any
  non-idempotent POST. [[mcp-sdk-v2-verified-behaviors]] has the SDK side.
- WebFetch no longer summarizes PDFs and other binaries; the result names the saved file.
- `mcp.commands` keeps a failed server's skills. Tools still go `[]` after five failed reconnects (latent
  #16 in [[mcp-latent-bugs-pinned-2026-11-27]], left on purpose).
- Probes: `opencodeToolsMcp20261212{Files,Images,Mcp,Shell,Web}.json` (77, all red on break) and the cover
  specs `opencodeRoundCover{Files,Images,Shellweb}.json` (218).

**Rejected:**
- An `encoding` parameter on Edit/Patch/Write: schema bytes on every request.
- opencode's LCS aligner for mixed endings: the `diff` package was already here.
- `isAuthConnectError` for A1, because it counts 403. An inline Google host `if`.
- The plan's per-toolUseId POST-outcome map for M1: a call with no toolUseId could never be retried. The
  deferred close gets the same answer from each call's own POST.
- Out of scope: readOnlyHint in plan mode, and the `applyPromptFallback.test.ts` mock leak.

**Follow-ups:**
- A truncated image already saved in an old session passes the boundary sniff (its header is intact)
  and still 400s. Fixing it needs `errorToBlockTypes` (`normalize.ts`) extended to tool_result images.
  The API's wording, captured live on 12-12: `400 Could not process image`, `error_code:
  media_processing_failed`, `paths: ["messages.2.content.0.content.0"]`.
- A first MCP login with nothing stored runs discovery twice when the issuer is fine (A6).
- A clipboard BMP the decoder cannot read is logged, not shown in the UI.

**Evidence:** red → green per group, with 70 controls staying green. Each touched file was brought to
its coverage target before the fixes (cover commit `59698f3d`). break-probe: 218 cover probes and 77 fix
probes all red on break. The full `bun test` caught three suites the focused runs missed: a source-text
pin, the WaitFor 143 stand-in, and a `user.test.ts` execa leak. After those fixes it ran 23,755 tests
with 0 failures.

Live checks on Haiku 5.5, from a throwaway cwd:
- **F1, windows-1252 and Shift-JIS edits:** byte-exact against iconv-encoded expectations. After the
  default Read's note, the model re-read with `encoding: shift_jis` on its own. The compiled binary,
  run from a directory with no `node_modules`, edited the Shift-JIS file byte-exact too, so iconv-lite
  is embedded.
- **I1:** a text file named `x.png` was refused, and the model went on to answer.
- **Boundary guard:** a session resumed with a text-bytes `image/png` tool_result answered "ok". The
  released v1.2.5 answered `400 Could not process image` on the same transcript.
- **M1:** with a run-then-drop server, the tool ran once and the model read the "may have run" error.
  v1.2.5 ran it twice, opened a throwaway session (4 initializes) and told the user it had called once.
- **M3:** a lost reply failed the call at once; the whole session took 6 s.
- **Not driven live:** WebFetch (the SSRF guard refuses local servers), OAuth (mock servers in the
  suites only) and S1 at the real 5 GB cap.
