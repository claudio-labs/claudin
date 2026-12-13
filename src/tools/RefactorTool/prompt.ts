import { relative } from 'path'

export const REFACTOR_TOOL_NAME = 'Refactor'
/**
 * The wire name until 2026-12-12, when the tool grew file and declaration
 * moves. Kept as the tool's alias and in LEGACY_TOOL_NAME_ALIASES, so
 * permission rules, hook matchers and the tool_use blocks of an older
 * transcript still resolve to this tool.
 */
export const LEGACY_RENAME_TOOL_NAME = 'Rename'

// IMPORTANT — cache safety: like every tool description, this is serialized
// into the `tools` block once the tool is loaded, so it stays one static
// string: no dates, paths, model ids or per-turn flags.
export const DESCRIPTION = `Moves files, directories and top-level declarations, and renames identifiers, rewriting every import and reference to them across the project in one atomic call — without reading the files into context.

Use it instead of:
- \`git mv\`/\`mv\` and then fixing the imports by hand;
- writing a file anew and deleting the old one;
- an Edit or Patch hunk per file for a name that changes in more than a couple of places.

Operations:
- {"operation": "move", "from": "<file, directory or glob>", "to": "<path>"} moves a file or a whole directory — a \`to\` ending in "/", or an existing directory, takes it in; a glob (\`migrations/*.sql\`) moves each match into \`to\`, and the directory it empties is followed too — and rewrites what refers to it: imports and module names (TS/JS specifiers and tsconfig aliases, Python modules, Rust \`mod\`/\`use\`/\`include_str!\`, Go imports, Java/Kotlin packages, PHP namespaces, C includes, CSS/HTML/Markdown links), path strings that name the file exactly, and its full path in docs and comments. It also works after the fact: when \`from\` is gone and \`to\` exists (a \`git mv\` already ran), only the references are rewritten.
- {"operation": "move", "symbol": "parse, ParseOptions", "from": "<file>", "to": "<file>"} moves top-level declarations — functions, classes, types, constants, with their doc comments and decorators — into another file, created when missing. The destination gets the imports the moved code uses, the source keeps what it still needs, and every file that imported them is pointed at the destination. With \`reexport: true\` the source re-exports them instead and no importer changes: the way to split a file into a barrel and siblings. Without \`from\`, the one file declaring them is used.
- {"operation": "rename", "symbol": "<identifier>", "to": "<new identifier>"} renames an identifier wherever it is used: whole-word matches, skipping strings and comments (an interpolated expression counts as code). It is textual, not semantic: a same-named symbol from an unrelated module IS renamed too, and a file marked \`~\` (no string/comment analysis for its language) has its strings and comments renamed as well — preview when the name is common.

Several at once, in one call and one atomic write: \`moves\` lists file and directory moves ({"from", "to"} each) or, with one top-level \`from\`, the declarations to split out of it ({"symbol", "to"} each, applied in order — a whole split is one call); \`renames\` lists identifiers ({"symbol", "to"} each). Send a reorganisation as one batch rather than a call per file. With \`reexport: true\`, moved files stay importable at their old paths — a stub there hands the module on (a Rust \`pub use\` in the old parent) — and the files importing them are left as they are; a language that cannot alias a file (a Java class, a PHP function) has its importers rewritten instead, and the result says which.

Refused, with the call that works: a method or member out of its class (move the class, or cut it with Patch), a Java or PHP class as a declaration (move its file), a destination that already exists, a batch mixing file and declaration moves (two calls).

Every call is one atomic batch: if any file fails, nothing is written. \`mode:"preview"\` writes nothing and lists each change with a site id and a \`sitesToken\`; apply with \`exclude:["s03"]\` and that token to leave sites as they are. \`scope\` (ripgrep globs, e.g. "src/**") narrows the search. A move's result lists what it did not rewrite — a specifier built at run time, an alias it cannot read — for you to check.`

/** A refusal, in the shape validation and planning hand it back: `Refactor: <message>`. */
export function refuse(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

/** A path as Refactor's text names it: relative to the project root, absolute outside it. */
export function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
}
