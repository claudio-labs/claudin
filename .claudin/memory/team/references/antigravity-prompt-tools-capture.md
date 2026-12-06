---
name: antigravity-prompt-tools-capture
description: agy 1.5.20's system prompt and tools captured from the wire on 2026-11-30 with scripts/bench/tokens/extract-antigravity-prompt.ts (the Claude Code extraction layout) — the account's listExperiments is the gate (10 tools / 9.5k chars stubbed vs 15 / 21.1k real), interactive adds <work_efficiently>, --mode and cwd change nothing; how to reproduce offline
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
