export const GIT_TOOL_NAME = 'Git'

/**
 * Deliberately short. This string is in the system prompt of EVERY request for
 * the life of the session, while the payload it saves only accrues on the ~26%
 * of sessions that touch git at all (measured over 760 recorded sessions,
 * `scripts/bench/perf/git-tool-baseline.ts`). A RunTests-sized description would
 * cost more than the tool returns. `prompt.test.ts` pins the size.
 */
export const DESCRIPTION = `Run git and gh commands and get back a compact result instead of raw shell output.

Pass \`commands\` as a list of verbatim shell commands, each starting with \`git\` or \`gh\` — e.g. ["git status", "git diff", "git log -5"]. Sending a burst as ONE call is cheaper than one call each.

One command per element: no \`&&\`, \`;\` or redirects outside quotes (use Bash); a pipe into a read-only filter (grep, sed -n, jq…) is fine. Quoted, operators are literal, so a multi-line \`git commit -m\` or \`gh pr create --body\` belongs here; quote with '…' when the text holds a backtick or a \`$\`. Writes run too, under your Bash permission rules. Commands run in order; a failure stops the rest unless all are reads; \`full: true\` returns the whole body, not a summary.`
