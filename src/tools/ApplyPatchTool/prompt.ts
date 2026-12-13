import { isEnvTruthy } from 'src/shared/envUtils.js'
import { isLeanPatchPromptEnabled, isSoftBatchEnabled } from 'src/agent/prompts/steeringToggles.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'

export const APPLY_PATCH_TOOL_NAME = 'Patch'
/**
 * The wire name until 2026-09-24. Kept as the tool's alias and in
 * LEGACY_TOOL_NAME_ALIASES, so permission rules, hook matchers and the
 * tool_use blocks of an older transcript still resolve to this tool.
 */
export const LEGACY_APPLY_PATCH_TOOL_NAME = 'apply_patch'

// IMPORTANT — cache safety: this description is serialized into the `tools`
// block, which is the head of the cached request prefix and carries no
// cache_control marker of its own. toolToAPISchema (src/providers/transport/api.ts) freezes
// it per session, so it MUST be a static module-level constant — never
// interpolate dates, cwd, model id, git state, or per-turn flags. Any byte
// change here invalidates the whole downstream prompt cache.
// See docs/tech/cache/clip-frontier-breakpoint.md + src/agent/tools/toolSchemaCache.ts.
//
// Three env inputs, all off by default and all read once at module load, so
// DESCRIPTION stays one static string per process. CLAUDIN_BASH_READ_CREDIT is
// the first, under which a
// file a Bash `cat` printed whole counts as read (BashTool/creditShownFiles.ts)
// and the contract below says so. CLAUDIN_LEAN_PATCH_PROMPT and
// CLAUDIN_SOFT_BATCH are the patch-thinking A/B arms (steeringToggles.ts): the
// first drops the anchor and section rules patchFormat.ts rescues on its own,
// the second the "Typical flow" line that asks for every file to be Read in
// one message first. With both off the text is byte-identical.
//
// It does not name `then` (CLAUDIN_EDIT_THEN): the parameter's own schema
// text (editThenShape.ts) says what it runs and when, and repeating it here
// cost every request a line (lean3 A/B, team memory
// `claude-code-2.1.284-wire-diff`).
const CAT_COUNTS_AS_READ = isEnvTruthy(process.env.CLAUDIN_BASH_READ_CREDIT)
  ? ' — a Bash `cat` that printed the whole file, or a `sed -n A,Bp` slice of it, counts too'
  : ''
const LEAN = isLeanPatchPromptEnabled()
const ANCHOR_RULES = LEAN
  ? `  - to point somewhere, copy one line from the file
  - the cursor only moves forward: each "@@" must sit at or after the previous hunk's`
  : `  - to point somewhere, copy ONE line from the file verbatim and whole — "@@ export function greet(name: string): string {", not a fragment like "@@ function greet(" — it is matched against an entire line
  - the hunk body starts at the line AFTER it, so do not restate the anchored line as the hunk's first context line
  - the cursor only moves forward: each "@@" must sit at or after the previous hunk's, so do not repeat one function signature across several hunks — give each its own nearby anchor, or a bare "@@"`
const ONE_SECTION_PER_FILE = LEAN ? '' : 'give each file exactly ONE section, and '
const TYPICAL_FLOW = isSoftBatchEnabled()
  ? ''
  : '\n- Typical flow for a multi-file change: map the targets with Grep/Glob, Read every one of them in ONE message (parallel Read calls), then send ONE patch. Reading them one at a time is what turns a single patch into N patches.'

export const DESCRIPTION = `Apply a patch to one or more files in a single call. Use this to create, modify, delete, or rename several files at once.

The patch is a stripped-down, file-oriented diff format (the Codex "apply_patch" envelope). The whole patch goes in the single \`patchText\` parameter. Paths may be relative to the working directory or absolute.

The envelope is:

*** Begin Patch
[ one or more file sections ]
*** End Patch

Each file section starts with exactly one header:

*** Add File: <path>     Create a new file. Every following line is a "+" line holding the initial contents. Fails if the file already exists.
*** Delete File: <path>  Remove an existing file. Nothing follows the header.
*** Update File: <path>  Patch an existing file in place. May be followed by an optional "*** Move to: <new path>" line to rename the file as part of the update. A Move to changes nothing that imports the file: to move a file together with its imports, use ${REFACTOR_TOOL_NAME}.

Inside an Update section, changes are grouped into hunks. Each hunk begins with a "@@" line, followed by the change lines:
  - a leading space (" ") marks an unchanged context line, present to anchor the hunk
  - a leading "-" marks a removed line
  - a leading "+" marks an added line
A hunk may end with "*** End of File" to anchor it to the end of the file.

The "@@" line is a one-line search cursor, not a unified-diff header:
  - a bare "@@" is valid, and is the right default whenever the hunk's own context lines already locate it uniquely
${ANCHOR_RULES}

Example:

*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Update File: src/app.py
*** Move to: src/platform/main.py
@@ def greet():
-    print("Hi")
+    print("Hello, world!")
*** Delete File: obsolete.txt
*** End Patch

Rules:
- Batch related edits into ONE call. When a change touches several files, put every file section in a single patch instead of making one Patch call per file — it is cheaper. Only split into separate calls when a later edit genuinely depends on the result of an earlier one.${TYPICAL_FLOW}
- Before you send it, ${ONE_SECTION_PER_FILE}anchor each hunk on lines you copied from the file (not remembered). Every hunk that matches is applied; one that does not is listed in the result as NOT applied, with the reason — then send a patch holding only those hunks, never the whole patch again.
- Update and Delete need a prior Read of the file, and any Read counts: the whole file, an outline, a symbol, or a range${CAT_COUNTS_AS_READ}. Nothing has to be re-read, or read whole, to be allowed to patch — a hunk applies when its context and "-" lines match the file as it is on disk, so read only the lines you need to write it. Add does not require a prior read.
- Include enough context/"@@" anchors that each hunk matches a unique location.
- For new lines, always prefix them with "+", including when creating a file.
- To edit Jupyter notebooks (.ipynb), use the NotebookEdit tool instead.`
