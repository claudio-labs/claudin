---
name: collapsed-writes-one-line
description: An open collapsed group shows ONE ⎿ line for writes, the file its last call wrote, replaced in place
type: project
scope: agent/tools (collapsed read/search group)
impact: functional
paths:
  - "src/agent/tools/collapseReadSearch.ts"
  - "src/agent/tools/collapseReadSearch/**"
  - "src/agent/ui/messages/CollapsedReadSearchContent.tsx"
  - "src/agent/ui/messages/LiveCallBlock.tsx"
---

**Decision:** while a collapsed group is open, Edit/Write/Patch/Refactor show one
⎿ line, `A src/c.ts  +4`, replaced as each write lands. They no longer stack
one row per file under the header. Since 2026-12-31 the line goes under the write
itself, `Editing src/c.ts · done`, as an open group shows its last call and not what
it has done ([[collapse-standard]]).

**Why:** this is the user's call (2026-10-12), asking for the same shape as the
MCP calls ([[mcp-calls-collapse-with-clock]]). A turn with many edits grew
downward until the group finished. The hint above the rows also stayed stale
on the last read, because writes never set it.

**What changes for a teammate:**
- **The latest operation owns the block, whatever its kind.** A read after an
  edit takes it. `createCollapsedGroup` keeps the last call that ended and the file it
  wrote as one value, `latestCall`, so the file cannot outlive its call on screen.
- **A write the input cannot name gets the line from its result.** This covers
  Rename and relative paths. `recordWriteFile` moves `latestWritePath` on
  every call, so it must stay the only way a file enters `writeFiles`.
- The renderer throttles the call through ONE `useMinDisplayTime`, on its id. The
  row's +/− is looked up live. Don't give the row a throttle of its own, or it can
  show under another call.

**Rejected:**
- **Writes always own the line,** as they lead the header. The line would
  look frozen while the agent reads.
- **A batch clock like MCP's.** A write runs in milliseconds, so the span
  would measure the model streaming the next edit. The spinner already shows
  that the group is alive.

Both were the user's picks between offered options.

**Evidence:**
- Plan `lively-skipping-puppy`, branch
  `feat/collapsed-writes-one-line`.
- Break-probe `scripts/migrations/probes/writeHint.json`: 8 probes, all red.
