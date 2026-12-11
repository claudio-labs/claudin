---
name: agent-messaging-tech-doc
description: Design doc for agents messaging each other (SendMessage, await_reply); source of docs/agents page
type: reference
paths:
  - "src/tools/SendMessageTool/**"
  - "src/tools/ListAgentsTool/**"
---

**Doc:** `docs/tech/agent-messaging/README.md`.

**Covers:** it holds who can message whom (main,
background/inline agents, siblings, other sessions), `await_reply` and every way
a wait ends, the `awaiting-reply` envelope, custom agents via `tools:`, name
rules, resume behaviour (readOnly kept, one resume per agent, killed agents),
the guards (50 agent sends, 10 session sends, plan-mode hold, sanitizing), known
limits, and the test/probe map.

**Start here when:** none recorded.

**Kept in sync by:** its last section, "Site page", is the outline for
https://www.claudiolabs.ai/docs/agents — the site lives outside this repo
([[claudiolabs-docs-site]]), so that page is updated separately. The transport
itself stays documented in `docs/features/cross-session-messaging.md`
([[cross-session-messaging]]).
