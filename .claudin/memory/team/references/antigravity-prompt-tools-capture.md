---
name: antigravity-prompt-tools-capture
description: "agy wire captures (1.5.20, 1.6.0): listExperiments gates the prompt and gzips the model call; repro offline"
type: reference
expires: 2027-01-29
---

Captured 2026-11-30 from agy 1.5.20 (`~/.local/share/mise/installs/antigravity-cli/latest/agy`) with
`scripts/bench/tokens/extract-antigravity-prompt.ts` + `antigravity-mitm-route.py`: the layout of
`extract-claude-code-prompt.ts` (system.txt, messages.txt, tools.json, tools/<name>.{txt,schema.json},
request.json, meta.json). agy has no base-URL override, so the stub sits behind mitmdump
(HTTPS_PROXY + SSL_CERT_FILE, both honored by Go); the model call never leaves the machine.

**What the account's agy sends** (gemini-4-hydrogen-high, free tier):
- System prompt in XML sections: identity, terminal_sandbox, artifacts, conversation_transcript,
  guidelines, work_efficiently, communication_style, slash_commands (/goal /compact /schedule
  /browser /plan /grill-me /learn), messaging, subagents (self, research, image-generator), skills
  (builtin agy-customizations, antigravity-guide, conversations, run-workflow, swarm_monitor,
  swarm_pane, plus the developer's ~/.gemini/config/skills), user_information (cwd, app data dir,
  conversation id, artifact dir). 21,130 chars interactive, 20,141 in print.
- 15 tools: read_file, run_command (BypassSandbox / IsDaemon / WaitMsBeforeAsync / toolSummary),
  manage_task, update_steps, send_message, schedule, invoke_subagent, define_subagent,
  manage_subagents, write_file, edit_file, search_web, run_workflow, swarm, ask_question.
  All sent up front: `enable-deferred-tool-loading` is false in the account's flags.
- contents[0] is `<USER_REQUEST>` + `<ADDITIONAL_METADATA>` (local time). Envelope:
  {project, requestId, model, userAgent:"antigravity", requestType:"agent", request:{…}}.

**The gate is listExperiments.** Stubbed with `{}`: 10 tools (generate_image instead of the six
subagent/workflow tools), 9,518 chars, no terminal_sandbox / conversation_transcript / subagents /
skills. Real (89 experimentIds + 664 named flags): the list above. fetchAdminControls answers `{}`.
Interactive and print differ only by `<work_efficiently>`; `--mode plan|auto|accept-edits` and the
cwd change neither prompt nor tools.

**Where:** the captures sit in the 11-30 session scratchpad (agy-interactive-pass is the real one;
agy-captures/list-experiments.json is the flags). Scratchpads get wiped: re-run with
`--passthrough=/v1internal:listExperiments,/v1internal:fetchAdminControls` (needs the developer's
login — the user authorized the OAuth refresh and those two config calls through mitmdump on
11-30), then `--experiments=<saved body>` reproduces the account's prompt offline. Nothing
extracted belongs in the repo.

**Traps:** the TUI opens on a "trust this folder?" dialog — the script passes `--settings
{"trustedWorkspaces":[cwd]}` for the session only; confirming it by hand writes the temp dir into
~/.gemini/antigravity-cli/settings.json (happened once, reverted). Bubble Tea's terminal queries
need answers on the pty or the typed prompt is eaten as their reply.

**agy 1.6.0 (re-captured 2026-12-17, `/usr/bin/agy`, package `antigravity-cli`):**
- Stub only: 8,609 chars, the same 10 tools. With the account's flags: 22,379 chars, the same 15
  tools. The one new section is `<cli_overrides>` (no `sidecar://` links, no desktop-app UI). The
  `<guidelines>` access-control and CAPTCHA rules are still byte for byte the copy in
  `antigravityWording.ts`. `edit_file` takes an `Edits` list, several edits in one atomic call.
- The account flag `gzip-request-min-bytes` (1024) makes agy gzip every request body of 1 KB or
  more, so the model call goes out with `Content-Encoding: gzip`, between Authorization and
  Content-Type (Go sorts the request's own headers). Before the script decoded it, the real run
  failed with "no model call with tools reached the stub" and `streamGenerateContent (unparsed)`.
- The UA is `antigravity/cli/1.6.0 (…; cl=1046865824; …)` on every route.
- To log agy's header blocks during an extraction, pass `--mitmdump=<wrapper>`: a script that
  exports `AGY_HEADER_LOG` and execs `mitmdump -s antigravity-header-log.py "$@"`, the log addon
  first so it sees the Google host before the route addon retargets it. The addon writes the token
  as `Bearer <token>`. Dumping raw request headers is refused, rightly, because they carry the
  bearer token. `compare-antigravity-headers.ts <log>` then diffs them against the fixture, which
  has been agy 1.6.0's since `feat/agy-1-6-0-and-cc-2-1-352-parity`.
- **Claudin's own wire, at zero quota:** pass `--bin=<wrapper>`, a script that answers `--version`,
  exports `NODE_EXTRA_CA_CERTS=$SSL_CERT_FILE` and `DBUS_SESSION_BUS_ADDRESS` (the libsecret login),
  then `cd`s into a project whose active profile is Antigravity's and runs `bin/claudin -p`. The
  stub answers the model call, only the OAuth refresh reaches Google, and the same header-log
  wrapper records Claudin's blocks. On 2026-12-17 that gave 5/5 blocks equal to agy 1.6.0's,
  the gzipped model call included, and Claudin's Antigravity prompt (20,429 chars, 13 tools).
  A temporary `CLAUDIN_CONFIG_DIR` cannot stand in: the keyring service name carries a hash of it.
