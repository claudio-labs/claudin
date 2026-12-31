import { logForDebugging } from "src/shared/debug.js";
import { isEnvTruthy } from "src/shared/envUtils.js";
import { collapseDigitTemplates, collapseIdenticalRuns } from "src/tools/shared/outputFilter/Bash/collapse.js";
import type { RewriteContext } from "src/tools/shared/outputFilter/types.js";
import type { DroppedReducer, FilterSpec, KeepLines, PipelineResult } from "src/tools/shared/outputFilter/Bash/types.js";
import { errorWindowMask } from "src/tools/shared/outputFilter/Bash/cutShape.js";

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

import stripAnsiLib from "strip-ansi";

function stripAnsi(text: string): string {
  return stripAnsiLib(text);
}

function dedupGlobal(lines: string[]): string[] {
  const seen = new Set<string>();
  return lines.filter((line) => {
    if (seen.has(line)) return false;
    seen.add(line);
    return true;
  });
}

function debug(label: string, detail?: unknown): void {
  if (!isEnvTruthy(process.env.CLAUDIN_BASH_FILTER_DEBUG)) return;
  const payload =
    detail === undefined
      ? `bash-output-filter: ${label}`
      : `bash-output-filter: ${label} ${JSON.stringify(detail)}`;
  logForDebugging(payload, { level: "info" });
}

// ---------------------------------------------------------------------------
// Command parsing
// ---------------------------------------------------------------------------

export const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const LEADING_PREFIX_RE =
  /^(?:sudo\s+|time\s+|nice\s+|ionice\s+|chrt\s+|unshare\s+|nohup\s+|setsid\s+|doas\s+|caffeinate\s+|exec\s+)+/;
// Wrappers of the same class that take FLAGS before the command. They cannot
// join the bare-word list above for the reason `timeout` cannot: the flag (and
// sometimes its value) sits between the wrapper and the verb, so stripping the
// word alone would promote a flag to the verb.
// The `env` arm ends in a lookahead because bare `env` is also a COMMAND that
// prints the environment: without it, `env | grep -i api` strips to `| grep …`
// and the verb becomes `|`. Requiring a word character next means the wrapper
// form is consumed and the reporting form is left alone.
export const FLAGGED_WRAPPER_RE =
  /^(?:env\s+(?:(?:-i|--ignore-environment)\s+|(?:-u\s+\S+|--unset=\S+)\s+)*(?=[\w./~-])|stdbuf\s+(?:-[ioe]\s*\S+\s+)+|taskset\s+(?:(?:-c|-p)\s+\S+\s+|0x[0-9a-fA-F]+\s+))/;
// `timeout` cannot join the list above, because unlike `sudo`/`time` it takes an
// ARGUMENT: the duration sits between the wrapper and the command. Stripping the
// bare word would promote the duration to the verb and the command would match
// nothing (`timeout 300 docker compose up` → verb `300`).
//
// So the duration is part of the pattern, and that is also the safety property:
// with no duration to consume there is no match and nothing is stripped, which
// is what keeps `timeout --help` from having its flag promoted to a verb.
//
// GNU coreutils syntax: `timeout [OPTION] DURATION COMMAND [ARG]...`, where
// DURATION is a floating point number with an optional s/m/h/d suffix. It is a
// single number — `1h30m` is a `sleep`-ism that timeout rejects — so this does
// not try to accept one.
export const TIMEOUT_PREFIX_RE =
  /^timeout\s+(?:(?:-[ks]\s+\S+|--(?:kill-after|signal)(?:=\S+|\s+\S+)|--preserve-status|--foreground|--verbose|-v)\s+)*\d+(?:\.\d+)?[smhd]?\s+/;
// Runner prefixes whose argument IS the tool being invoked — stripping them
// lets every filter registered for the bare tool match the runner-invoked form
// (`poetry run pytest` → pytest, `npx eslint` → eslint, `pnpm dlx prettier` →
// prettier). Deliberately NOT included: script-by-name runners (`npm run`,
// `pnpm run`, `yarn <script>`, `bun run`) — their argument is a package-script
// name, not a tool, so the inner command is unknowable. Only zero-config flags
// are consumed (`npx -y`, `bunx --bun`); any other flag stops the strip and the
// command falls through to no-filter passthrough (fail-open).
//
// Same exclusion, same reason, for the task runners that look like wrappers but
// name an environment rather than a tool: `tox -e py311`, `nox -s lint`,
// `bazel run //x`, `corepack <pm>`. If one of those ever earns filtering it
// earns a spec of its own, because only the spec knows the output format.
export const RUNNER_PREFIX_RE =
  /^(?:npx\s+(?:(?:-y|--yes|--no-install|-q|--quiet)\s+)*|bunx\s+(?:--bun\s+)?|(?:poetry|pipenv|uv|hatch|rye|pdm)\s+run\s+(?:(?:-p|--project)(?:=\S+|\s+\S+)\s+)*|pnpm\s+(?:exec|dlx)\s+|yarn\s+(?:dlx|exec)\s+|npm\s+exec\s+(?:(?:-y|--yes)\s+)*(?:--\s+)?|uvx\s+(?:(?:--from|--with|--python|-p)(?:=\S+|\s+\S+)\s+)*|pipx\s+run\s+(?:(?:--spec|--python)(?:=\S+|\s+\S+)\s+)*|(?:conda|micromamba)\s+run\s+(?:(?:-n|--name|-p|--prefix)(?:=\S+|\s+\S+)\s+|(?:--no-capture-output|--live-stream)\s+)*|(?:pyenv|rbenv|asdf)\s+exec\s+|bundle\s+exec\s+|composer\s+exec\s+(?:--\s+)?|dotnet\s+tool\s+run\s+|mise\s+(?:exec|x)\s+(?:[\w.@\/+-]+\s+)*--\s+)/;
// Runners that carry a free-form token — a node version, a lock file, a
// directory — before the command. Each bounds that token by SHAPE rather than
// accepting any word: a version looks like a version, a lock file like a path.
// A shape that does not fit consumes nothing, which is the fail-open the whole
// prefix layer is built on. `flock -c "cmd"` is excluded by construction: `-c`
// is not a path, so the lock-file arm cannot match it, and the quoted command
// would have been unsplittable anyway.
export const FREE_TOKEN_RUNNER_RE =
  /^(?:nvm\s+exec\s+(?:--silent\s+)*(?:(?:v?\d[\w.-]*|lts\/\w+|system|stable)\s+)?|volta\s+run\s+(?:--(?:node|npm|pnpm|yarn|bundled-npm|no-bundled-npm)(?:=\S+|\s+\S+)\s+)*|fnm\s+exec\s+(?:--using(?:=\S+|\s+\S+)\s+)*(?:--\s+)?|flock\s+(?:(?:-w|-E|--wait|--timeout|--conflict-exit-code)\s+\S+\s+|(?:-s|-x|-n|-F|--shared|--exclusive|--nonblock|--no-fork)\s+)*(?:~?\/\S*|\.{1,2}\/\S*|\d+)\s+|direnv\s+exec\s+\S+\s+)/;
// `docker exec web pytest -x` runs pytest; the spec that owns pytest's output
// is the one that should see it. Note this is NOT the argument
// `containers.ts` rejects `exec` for: that rejection keeps the docker-compose
// SPEC (tuned for lifecycle output) off arbitrary inner output, and stripping
// the prefix does the opposite — it routes to the inner tool's own spec. The
// container name is consumed as a single bare token with no flags in it, so a
// shape this does not recognise strips nothing.
export const CONTAINER_EXEC_PREFIX_RE =
  /^(?:(?:docker|podman|podman-compose)\s+(?:compose\s+(?:(?:-f|--file|-p|--project-name)(?:=\S+|\s+\S+)\s+)*)?exec\s+(?:(?:-[itdT]+|--interactive|--tty|--detach|--no-TTY|--privileged)\s+|(?:-u|--user|-w|--workdir|-e|--env|--index)(?:=\S+|\s+\S+)\s+)*[A-Za-z0-9][\w.-]*\s+|kubectl\s+exec\s+(?:(?:-[it]+|--stdin|--tty)\s+|(?:-n|--namespace|-c|--container)(?:=\S+|\s+\S+)\s+|[A-Za-z0-9][\w./-]*\s+)*--\s+)/;
// A binary invoked by path is the same binary: `./node_modules/.bin/eslint`,
// `vendor/bin/phpunit`, `/usr/bin/make`. Every `matchCommand` is anchored on a
// bare verb, so without this they all resolve to nothing. Consuming only the
// directory part leaves the basename as the verb, and the lookahead keeps it
// from firing on something that is not a program name. The precedent is already
// in the registry: `java-build` spells out `./gradlew` and `./mvnw` by hand.
export const PATH_PREFIX_RE =
  /^(?:(?:~|\.{1,2})?\/(?:[\w.@+-]+\/)*|(?:[\w.@+-]+\/)+)(?=[\w.@+-]*[A-Za-z])/;

/** Every prefix arm `consumeExecutionPrefix` walks, in the order it tries them.
 * A table rather than one alternation so each arm has a NAME: the routing
 * matrix reports which arm consumed a command, and a new ecosystem is a row
 * here instead of another branch in a regex nobody can read. */
export const EXECUTION_PREFIXES: readonly {
  readonly name: string;
  readonly re: RegExp;
}[] = [
  { name: "wrapper", re: LEADING_PREFIX_RE },
  { name: "flagged-wrapper", re: FLAGGED_WRAPPER_RE },
  { name: "timeout", re: TIMEOUT_PREFIX_RE },
  { name: "runner", re: RUNNER_PREFIX_RE },
  { name: "free-token-runner", re: FREE_TOKEN_RUNNER_RE },
  { name: "container-exec", re: CONTAINER_EXEC_PREFIX_RE },
  { name: "path", re: PATH_PREFIX_RE },
];
// Bash treats `\<LF>` as line continuation (joins lines into a single command).
// Used by `parseBashCommand` and `extractCommandPrefix` to collapse continuations
// before tokenization. Module-level so it is compiled once.
const LINE_CONTINUATION_RE = /\\\n/g;
const WHITESPACE_RE = /\s+/;
const DIGIT_TEMPLATE_RE = /\d+/g;

/** Returns the offset where the actual command begins, after consuming — in any
 * interleaving — env assignments (`FOO=bar`), wrapper prefixes (`sudo`, `time`, …)
 * and runner prefixes (`npx`, `poetry run`, …). Single source of truth for
 * `parseBashCommand`, `extractCommandPrefix` and `canonicalizeForMatching`, so
 * stripping and prefix re-prepending (on rewrite) stay in lockstep. */
export function consumeExecutionPrefix(s: string): number {
  let i = 0;
  for (;;) {
    const rest = s.slice(i);
    const ws = rest.length - rest.trimStart().length;
    if (ws > 0) {
      i += ws;
      continue;
    }
    if (ENV_ASSIGNMENT_RE.test(rest)) {
      const end = findEnvAssignmentEnd(rest);
      if (end === -1) return i;
      i += end;
      continue;
    }
    let consumed = 0;
    for (const { re } of EXECUTION_PREFIXES) {
      const m = rest.match(re);
      if (m && m[0].length > 0) {
        consumed = m[0].length;
        break;
      }
    }
    if (consumed === 0) return i;
    i += consumed;
  }
}

/** Strips env assignments, leading prefixes (sudo, time, nice…) and runner prefixes
 * (npx, poetry run, pnpm dlx…) to extract the verb and args.
 *
 * Env stripping is quote-, escape-, and subshell-aware via `findEnvAssignmentEnd` so that
 * `FOO="a b" git status`, `FOO=$(date) git status`, `FOO=a\ b git status` all canonicalize
 * to `git status` (verb `git`, args `[status]`). Backslash-newline line continuations are
 * collapsed into a single space before tokenization so `git \<LF>status` parses as
 * verb `git`, args `[status]`.
 */
export function parseBashCommand(command: string): RewriteContext {
  // Collapse `\<LF>` line continuations into a single space (bash semantics).
  const collapsed = command.replace(LINE_CONTINUATION_RE, " ");
  const trimmed = collapsed.slice(consumeExecutionPrefix(collapsed)).trim();
  const parts = trimmed.split(WHITESPACE_RE);
  const verb = parts[0] ?? "";
  const args = parts.slice(1);
  return { command: trimmed, verb, args };
}

/** Returns the index immediately after an env assignment value (start of the next token), or -1
 * if no whitespace boundary is found.
 *
 * Quote-, escape-, and subshell-aware: `FOO="a b"`, `FOO=a\ b`, `FOO=$(date)`, `FOO=\`date\``
 * all advance past the full value before returning the next-token offset. Returns -1 (no
 * boundary) when quotes/subshells are unclosed — caller should treat this as "do not strip".
 */
export function findEnvAssignmentEnd(s: string): number {
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0; // tracks `$(...)` (and nested) depth
  let inBacktick = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inSingle) {
      if (c === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (c === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (c === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (c === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (c === "`") inBacktick = false;
      continue;
    }
    if (parenDepth > 0) {
      if (c === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (c === "'") {
        inSingle = true;
        continue;
      }
      if (c === '"') {
        inDouble = true;
        continue;
      }
      if (c === "(") parenDepth++;
      else if (c === ")") parenDepth--;
      continue;
    }
    // Outside quotes/subshells.
    if (c === "\\" && i + 1 < s.length) {
      // Backslash escapes the next char (including space) — it stays part of the value.
      i++;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      continue;
    }
    if (c === "`") {
      inBacktick = true;
      continue;
    }
    if (c === "$" && s[i + 1] === "(") {
      parenDepth = 1;
      i++;
      continue;
    }
    if (c === " " || c === "\t") return i + 1;
  }
  return -1;
}

/** True if the command uses shell operators (`&&`, `||`, `|`, `;`), subshells, process
 * substitution, heredocs, control flow, or unbalanced quotes — these bypass single-filter matching.
 *
 * Quote-aware: `git log --grep='fix; pwd'` is atomic, not compound, because the `;` is inside
 * single quotes. Implemented via `splitTopLevelSegments`, which is the single source of truth
 * for what counts as a separable boundary. Any input the splitter refuses (returns `null`) or
 * splits into >1 segments is treated as compound. */
export function hasCompound(command: string): boolean {
  const segments = splitTopLevelSegments(command.trim());
  return segments === null || segments.length > 1;
}

/** Returns the env-assignment + leading-prefix + runner-prefix slice of a command
 * (e.g. `GIT_PAGER=cat sudo ` for `GIT_PAGER=cat sudo git log`, `poetry run ` for
 * `poetry run pytest`). Used by `maybeRewrite` to re-prepend the prefix onto the
 * rewritten verb so env overrides, `sudo` and runners are not silently dropped.
 * Shares `consumeExecutionPrefix` with `parseBashCommand` so the two stay in
 * lockstep. Always returns a string ending at a token boundary (or empty). */
export function extractCommandPrefix(command: string): string {
  const collapsed = command.replace(LINE_CONTINUATION_RE, " ");
  return collapsed.slice(0, consumeExecutionPrefix(collapsed));
}

// ---------------------------------------------------------------------------
// Command matching
// ---------------------------------------------------------------------------

/** Tests the canonicalized command against `matchCommand`, rejects compounds, and honours `matchCommandReject`. */
export function matchesCommand(filter: FilterSpec, command: string): boolean {
  if (hasCompound(command)) return false;
  return matchesAtomicCommand(filter, command);
}

/** Same as `matchesCommand` but skips the compound bypass — caller guarantees the input is a single atomic segment. */
export function matchesAtomicCommand(
  filter: FilterSpec,
  command: string,
): boolean {
  const ctx = parseBashCommand(command);
  // No verb means no command to match — pure env assignment, blank, or
  // similar. A greedy user filter (`/.*/`) would otherwise match the empty
  // string and try to rewrite a no-op.
  if (ctx.verb === "") return false;
  if (
    !filter.matchCommand.test(ctx.verb) &&
    !filter.matchCommand.test(ctx.command)
  )
    return false;
  if (filter.matchCommandReject?.test(ctx.command)) return false;
  return true;
}

const CONTROL_FLOW_VERBS = new Set([
  "then",
  "do",
  "done",
  "if",
  "fi",
  "while",
  "for",
  "case",
  "esac",
  "function",
  "elif",
  "else",
  "in",
  "select",
  "until",
]);

/**
 * Splits a compound command into atomic top-level segments separated by
 * `&&`, `||`, `;`, or unquoted newlines (bash treats `\n` as a statement
 * separator equivalent to `;`).
 *
 * Returns `null` when the command uses constructs we cannot safely split:
 * pipes (`|`), background (`&`), subshells (`$(...)`, backticks, `<()`, `>()`),
 * heredocs (`<<`), shell control-flow keywords, or unclosed quotes.
 *
 * Quote-aware so that `echo "a; b" && ls` splits cleanly into [`echo "a; b"`, `ls`].
 * Backslash-newline (`\<LF>`) is a line continuation and is consumed silently
 * (bash semantics — joins lines into a single command).
 * Whitespace around segments is trimmed; empty segments are dropped.
 *
 * Control-flow keywords are detected post-split by inspecting each segment's
 * verb (so `echo "; then ls"` keeps its quoted token and is not misclassified).
 */
export function splitTopLevelSegments(command: string): string[] | null {
  const segments: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (inSingle) {
      if (c === "'") inSingle = false;
      buf += c;
      continue;
    }
    if (inDouble) {
      // Track escapes so we don't exit the double-quoted region on \"
      if (c === "\\" && next) {
        buf += c + next;
        i++;
        continue;
      }
      if (c === '"') inDouble = false;
      buf += c;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      buf += c;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      buf += c;
      continue;
    }
    // Backslash escapes the next character (outside quotes). `\<LF>` is line
    // continuation — drop both. Any other `\X` keeps X verbatim (so `\&` does
    // not split, `\;` does not split). This matches bash's rules for unquoted
    // backslash.
    if (c === "\\" && next) {
      if (next === "\n") {
        i++;
        continue;
      }
      buf += next;
      i++;
      continue;
    }
    // Bail on constructs we cannot safely segment:
    if (c === "`") return null; // backtick subshell
    if (c === "$" && next === "(") return null; // $(...) subshell
    if ((c === "<" || c === ">") && next === "(") return null; // process substitution
    if (c === "<" && next === "<") return null; // heredoc — body would be split mid-text
    // `[[ ... ]]` test brackets and `(( ... ))` arithmetic eval can contain
    // `&&` / `||` operators that are NOT statement separators. Splitting
    // through them produces wrong segments, so bail conservatively.
    if (c === "[" && next === "[") return null;
    if (c === "(" && next === "(") return null;
    // `|&` (bash 4+ pipe-with-stderr) — same risk as a plain pipe.
    if (c === "|" && next === "&") return null;
    if (c === "|" && next === "|") {
      segments.push(buf);
      buf = "";
      i++;
      continue;
    }
    if (c === "|") return null; // single pipe — output is transformed, not concatenated
    if (c === "&" && next === "&") {
      segments.push(buf);
      buf = "";
      i++;
      continue;
    }
    // Redirection forms that contain `&` but are NOT command separators:
    //   - `N>&M` / `>&FILE` — dup or merge file descriptors (e.g. `cmd 2>&1`)
    //   - `&>FILE` / `&>>FILE` — bash shortcut for redirecting stdout+stderr
    // BashTool already merges stderr into stdout — the shell hands back a
    // single merged fd, which is why `execute` in BashTool.tsx passes `''` for
    // stderr everywhere. So users append `2>&1` out of habit; treating these
    // as compound was making the output filter skip otherwise-atomic commands.
    if (c === "&") {
      const lastBufChar = buf.length > 0 ? buf[buf.length - 1] : "";
      if (lastBufChar === ">" || next === ">") {
        buf += c;
        continue;
      }
      return null; // background — output ordering undefined
    }
    if (c === ";" || c === "\n") {
      segments.push(buf);
      buf = "";
      continue;
    }
    buf += c;
  }
  if (inSingle || inDouble) return null;
  segments.push(buf);
  const cleaned = segments.map((s) => s.trim()).filter((s) => s.length > 0);
  if (cleaned.length === 0) return null;
  // Reject if any segment begins with a control-flow keyword. Doing this on
  // the cleaned segment (rather than on raw input) keeps the check quote-aware
  // — `echo "; then ls"` stays as a single segment whose verb is `echo`.
  for (const seg of cleaned) {
    const verb = seg.split(WHITESPACE_RE, 1)[0] ?? "";
    if (CONTROL_FLOW_VERBS.has(verb)) return null;
  }
  return cleaned;
}

/**
 * `tail`/`cat` consume their entire stdin, so `BASE | tail -40` (or `| cat`) runs BASE
 * identically to BASE alone — the trailing pipe is a *manual* version of what the output
 * filter already does, only worse (a blind line cap can drop the failing line above it).
 *
 * `head` is deliberately excluded: it closes the pipe early (SIGPIPE), so stripping it would
 * turn an early-exit command (`grep -r`, `ls -R`, `find`) into a full scan — see plan D3.
 *
 * A "pure" reducer is `tail` with only count flags (`-N`, `-nN`, `-n N`, `-c N`) or bare `cat`
 * (no args). Anything else (`tail -f`, `tail file`, `cat -A`, `cat file`) disqualifies.
 */
const PURE_TAIL_ARGS_RE = /^(?:-n\s*\d+|-\d+|-c\s*\d+)?$/;
/** The line-count forms of the above: `-40`, `-n40`, `-n 40`. `-c N` counts
 * bytes, which we do not emulate. */
const TAIL_LINE_COUNT_RE = /^(?:-n\s*|-)(\d+)$/;
/** `tail` with no arguments keeps the last 10 lines. */
const BARE_TAIL_LINES = 10;

function isPureReducer(segment: string): boolean {
  const trimmed = segment.trim();
  const verb = trimmed.split(WHITESPACE_RE, 1)[0] ?? "";
  const rest = trimmed.slice(verb.length).trim();
  if (verb === "cat") return rest === "";
  if (verb === "tail") return PURE_TAIL_ARGS_RE.test(rest);
  return false;
}

/** How many lines the reducer would have let through, or null when it caps
 * nothing we can reproduce (`cat`, or `tail -c` counting bytes). Only ever
 * called on a segment `isPureReducer` accepted. */
function reducerLineCap(segment: string): number | null {
  const trimmed = segment.trim();
  const verb = trimmed.split(WHITESPACE_RE, 1)[0] ?? "";
  if (verb !== "tail") return null;
  const rest = trimmed.slice(verb.length).trim();
  if (rest === "") return BARE_TAIL_LINES;
  const match = TAIL_LINE_COUNT_RE.exec(rest);
  return match ? Number(match[1]) : null;
}

/**
 * Detects a command shaped exactly as `BASE | <pure reducer>` at the top level and returns
 * the command without the trailing reducer pipe plus what that reducer was, or `null`
 * otherwise. The caller needs the reducer back: dropping it changes both the exit status
 * of the pipeline and the number of lines the model asked for, and it has to make good on
 * each (see `exitCodeAfterRewrite` and the error path of `applyBashFilterToStdout`).
 *
 * Reuses the same quote-/escape-/redirection-aware scan as `splitTopLevelSegments` and bails
 * on every construct that function bails on. Unlike it, a *single* top-level `|` is captured
 * as a split point instead of aborting.
 *
 * ## Why a chain is allowed in front of it
 *
 * `&&`, `||`, `;` and newline START A NEW COMMAND rather than transforming output, and `|`
 * binds tighter than all of them — bash reads `a && b | tail -5` as `a && (b | tail -5)`.
 * So the reducer applies to the LAST command of the chain, and running `a && b` in its place
 * is the same execution. Refusing the whole shape (which is what this did until the chain
 * branches below were added) cost the registry every `cd X && CMD | tail -N`: the atomic
 * `CMD | tail -N` resolved to CMD's spec while the same command behind a `cd` resolved to
 * nothing, because `splitTopLevelSegments` bails on the `|` and this function bailed on the
 * `&&` — each refusing for the reason the other exists.
 *
 * A separator only counts while no pipe has been seen yet. Past one, the pipe was not the
 * trailing one (`a | tail -4 && b | tail -3`) and the shape is refused, as is a second pipe
 * inside the same command (`a | b | tail -5`). Background, subshells and the rest still
 * disqualify wherever they appear.
 *
 * That `pipeIndex >= 0` test in the three separator branches is DEFENCE IN DEPTH, not the
 * thing currently doing the work, and a test written against it passes with it deleted.
 * `reducer` is sliced to the END of the string, so a separator after the pipe always lands
 * inside the reducer text and `isPureReducer` rejects it — `tail -4 && b` is not `tail -4`.
 * It goes load-bearing the moment `isPureReducer` accepts anything laxer, which is exactly
 * the kind of change this file invites (`head` has been proposed for it more than once), so
 * the invariant stays local rather than borrowed from a function three screens away.
 *
 * The caller applies the returned `lines` cap to the output of the WHOLE chain, where the shell
 * applies it to the last command alone. The two agree while the steps before it print nothing,
 * as in `cd X &&`; `onlyLastStepPrints` tells, and `planBashFilter` asks it.
 *
 * `base` and `reducer` are sliced out of the ORIGINAL string rather than rebuilt from the
 * scanner's buffer: the buffer drops the backslash of an escaped character, so a rebuilt
 * `echo a\&b | tail -5` came back as `echo a&b` — which bash then reads as backgrounding
 * `echo a`, in a string this function's caller EXECUTES.
 */
export function splitTrailingReducerPipe(
  command: string,
): { base: string; reducer: DroppedReducer } | null {
  // Offset of the single top-level `|` inside the last command of the chain.
  let pipeIndex = -1;
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (inSingle) {
      if (c === "'") inSingle = false;
      buf += c;
      continue;
    }
    if (inDouble) {
      if (c === "\\" && next) {
        buf += c + next;
        i++;
        continue;
      }
      if (c === '"') inDouble = false;
      buf += c;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      buf += c;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      buf += c;
      continue;
    }
    if (c === "\\" && next) {
      if (next === "\n") {
        i++;
        continue;
      }
      buf += next;
      i++;
      continue;
    }
    // Same bail-outs as splitTopLevelSegments.
    if (c === "`") return null;
    if (c === "$" && next === "(") return null;
    if ((c === "<" || c === ">") && next === "(") return null;
    if (c === "<" && next === "<") return null;
    if (c === "[" && next === "[") return null;
    if (c === "(" && next === "(") return null;
    if (c === "|" && next === "&") return null;
    if (c === "|" && next === "|") {
      if (pipeIndex >= 0) return null; // the pipe was not the trailing one
      buf = "";
      i++;
      continue;
    }
    if (c === "|") {
      // Top-level single pipe — the split point. A second one disqualifies.
      if (pipeIndex >= 0) return null;
      pipeIndex = i;
      buf = "";
      continue;
    }
    if (c === "&" && next === "&") {
      if (pipeIndex >= 0) return null;
      buf = "";
      i++;
      continue;
    }
    if (c === "&") {
      const lastBufChar = buf.length > 0 ? buf[buf.length - 1] : "";
      if (lastBufChar === ">" || next === ">") {
        buf += c;
        continue;
      }
      return null; // background
    }
    if (c === ";" || c === "\n") {
      if (pipeIndex >= 0) return null;
      buf = "";
      continue;
    }
    buf += c;
  }
  if (inSingle || inDouble) return null;
  if (pipeIndex < 0) return null; // need exactly one top-level pipe
  const base = command.slice(0, pipeIndex).trim();
  const reducer = command.slice(pipeIndex + 1).trim();
  if (base === "" || reducer === "") return null;
  if (!isPureReducer(reducer)) return null;
  return { base, reducer: { text: reducer, lines: reducerLineCap(reducer) } };
}

/** A step that prints nothing: a move, a setting, an assignment. */
const SILENT_STEP_RE = /^(?:(?:cd|export|set|source|\.|mkdir)\s|[A-Za-z_]\w*=\S*$)/;

/**
 * Whether all the output of a chain is its last step's. Until 2026-12-31 a stripped `| tail -N`
 * cut the output of every step: `grep '^DONE' log; grep -o '[0-9]*%' log | tail -1` came back
 * without its DONE line, and nothing said so.
 */
export function onlyLastStepPrints(command: string): boolean {
  const steps = splitTopLevelSegments(command);
  return steps !== null && steps.slice(0, -1).every((step) => SILENT_STEP_RE.test(step.trim()));
}

// ---------------------------------------------------------------------------
// Rewrite
// ---------------------------------------------------------------------------

/** Invokes the filter's `rewriteCommand` and returns the rewrite pair, or null if unchanged / not applicable.
 *
 * Re-prepends any env-assignment / leading-prefix (sudo, time, …) that `parseBashCommand`
 * stripped before passing the command to the filter, so a rewrite like `git log` →
 * `git log --oneline` does not silently drop a user-supplied `GIT_PAGER=cat` or `sudo`.
 * Identity is checked against the canonicalized command (the form the filter sees), so a
 * filter returning its input unchanged correctly produces no marker. */
export function maybeRewrite(
  filter: FilterSpec,
  command: string,
): { rewritten: string; original: string } | null {
  if (!filter.rewriteCommand) return null;
  const ctx = parseBashCommand(command);
  const rewritten = filter.rewriteCommand(ctx);
  if (!rewritten || rewritten === ctx.command) return null;
  const prefix = extractCommandPrefix(command);
  return { rewritten: prefix + rewritten, original: command };
}

// ---------------------------------------------------------------------------
// Pipeline stages
// ---------------------------------------------------------------------------

const HEAD_TAIL_OMIT_MARKER = "…N lines omitted…";
const DEFAULT_HEAD_LINES = 15;
const DEFAULT_TAIL_LINES = 15;

/**
 * The fewest lines a head/tail cut may remove: a tenth of what it keeps (10
 * under the one cut's 40+60, 6 under `du`'s 30+30). Below it the cut costs a
 * re-fetch to save a few lines — the 12-01 census found 103 cuts of ten
 * lines or fewer since 09-01, each trading the whole result for a notice.
 */
function minimumCut(head: number, tail: number): number {
  return Math.ceil((head + tail) / 10);
}

/** What stands for the lines a cut took: how many, and the files they told of. */
function omitMarker(cut: readonly string[], keep: KeepLines | null): string {
  const marker = HEAD_TAIL_OMIT_MARKER.replace("N", String(cut.length));
  const files = new Set(cut.map((line) => keep?.fileOf?.(line) ?? null));
  files.delete(null);
  if (keep === null || files.size === 0) return marker;
  return `${marker} from ${files.size <= keep.max ? [...files].join(", ") : `${files.size} files`}`;
}

/**
 * The middle of a head/tail cut with the lines `keep` spares, and the error
 * windows `errors` marks, left in place. Each run of cut lines becomes one
 * marker, and a run of one line stays as it was, since the marker would be no
 * shorter. `keep` spares nothing when it would spare more than its `max`; null
 * when nothing is spared at all, which leaves the plain cut.
 */
function spareMiddle(
  middle: readonly string[],
  keep: KeepLines | null,
  errors: readonly boolean[] | null,
): { lines: string[]; cut: number } | null {
  const byKeep = keep ? middle.map((line) => keep.test(line)) : [];
  const kept = byKeep.filter(Boolean).length;
  const keepFits = keep !== null && kept <= keep.max;
  const spared = middle.map((_, i) => (keepFits && byKeep[i] === true) || errors?.[i] === true);
  if (!spared.some(Boolean)) return null;
  const out: string[] = [];
  let run: string[] = [];
  let cut = 0;
  const flush = (): void => {
    if (run.length === 1) out.push(run[0]!);
    else if (run.length > 1) {
      out.push(omitMarker(run, keep));
      cut += run.length;
    }
    run = [];
  };
  middle.forEach((line, i) => {
    if (!spared[i]) {
      run.push(line);
      return;
    }
    flush();
    out.push(line);
  });
  flush();
  return { lines: out, cut };
}

/** Counts lines for the marker's `lines="body/original"` evidence. Empty → 0; a single
 * trailing newline is not counted as an extra line so counts match what a human would say. */
function countLines(text: string): number {
  if (text === "") return 0;
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n").length;
}

// Hard cap on raw input size fed into the pipeline. Anything larger is passed
// through unchanged with a tail-truncation marker — the regex engine has no
// timeout, so an unbounded input combined with a marginally-greedy user regex
// is the realistic ReDoS path. 8 MiB covers any reasonable command output;
// anything bigger is almost always a corrupted binary or a runaway loop.
const PIPELINE_INPUT_MAX_BYTES = 8 * 1024 * 1024;

/** Runs the full filter pipeline (stripAnsi → matchOutput → replace → collapse → dedup → strip/keep → truncate → head/tail → regroup → onEmpty) and returns the result with applied-stage names and reduction percentage.
 *
 * `allowShortCircuit: false` skips the matchOutput stage — used for compound commands,
 * where the output interleaves several commands and a single-command sentinel
 * ("✓ already up to date") would swallow the other segments' output.
 *
 * `capLines` is the line cap of a reducer the plan stripped (`BASE | tail -N` → `BASE`).
 * It is the last cut, on what the filter selected: stripping the pipe is only defensible
 * because the filter trims better than a blind line count, and when the filter turns
 * out to trim nothing — a `make` failure has no `Entering directory` noise to strip —
 * the model would otherwise receive the whole output in place of the N lines it asked
 * for. Measured on a failing `make lint 2>&1 | tail -5`: 14 lines back, 0 stages applied. */
export function applyPipeline(
  filter: FilterSpec,
  raw: string,
  opts?: {
    allowShortCircuit?: boolean;
    capLines?: number | null;
    allowRenderBody?: boolean;
  },
): PipelineResult {
  const allowShortCircuit = opts?.allowShortCircuit ?? true;
  const allowRenderBody = opts?.allowRenderBody ?? true;
  const capLines = opts?.capLines ?? null;
  if (raw.length > PIPELINE_INPUT_MAX_BYTES) {
    debug("input exceeds cap, bypassing pipeline", {
      length: raw.length,
      cap: PIPELINE_INPUT_MAX_BYTES,
    });
    return {
      body: raw,
      applied: [],
      shortCircuited: false,
      reductionPct: 0,
      originalLines: countLines(raw),
      bodyLines: countLines(raw),
    };
  }
  const originalLength = raw.length;
  let text = raw;
  const applied: string[] = [];
  let shortCircuited = false;

  // 1. stripAnsi — must run first so matchOutput patterns match on clean text
  if (filter.stripAnsi) {
    const before = text.length;
    text = stripAnsi(text);
    if (text.length !== before) applied.push("stripAnsi");
  }

  // 2. matchOutput — short-circuit (atomic commands only, see doc comment).
  // A rule whose pattern names a `summary` group keeps that span on a line
  // under its message: a test runner's green collapse still says how many ran
  // ("28 pass", "3 passed in 0.01s"), the count RunTests used to report. A rule
  // without the group collapses to its message alone.
  if (filter.matchOutput && allowShortCircuit) {
    for (const rule of filter.matchOutput) {
      const match = rule.pattern.exec(text);
      if (match) {
        let skip = false;
        if (rule.unless?.test(text)) skip = true;
        if (!skip) {
          debug("matchOutput short-circuit", rule.message);
          shortCircuited = true;
          applied.push(`matchOutput:${rule.message}`);
          const summary = match.groups?.summary;
          text = summary ? `${rule.message}\n${summary}` : rule.message;
          break;
        }
      }
    }
  }

  if (!shortCircuited) {
    // 2b. renderBody — the whole-body reshape, before the line-oriented stages
    // get their hands on the text. Declining (null) is the normal outcome and
    // leaves the body untouched, so nothing is recorded as applied.
    if (filter.renderBody && allowRenderBody) {
      const rendered = filter.renderBody(text);
      if (rendered !== null && rendered !== text) {
        text = rendered;
        applied.push("renderBody");
      }
    }

    // 3. replace
    if (filter.replace) {
      for (const rule of filter.replace) {
        if (rule.unless?.test(text)) continue;
        const before = text;
        text = text.replace(rule.pattern, rule.replacement);
        if (text !== before)
          applied.push(`replace:${rule.pattern.source.slice(0, 30)}`);
      }
    }

    // Split into lines for line-oriented stages
    let lines = text.split("\n");

    // 4. collapseRuns
    if (filter.collapseRuns) {
      const before = lines.length;
      lines = collapseIdenticalRuns(lines);
      if (lines.length !== before) applied.push("collapseRuns");
    }

    // 5. collapseDigitTemplates
    if (filter.collapseDigitTemplates) {
      const before = lines.length;
      const minRun =
        typeof filter.collapseDigitTemplates === "object" &&
        filter.collapseDigitTemplates.minRun
          ? filter.collapseDigitTemplates.minRun
          : undefined;
      // The shared helper uses a fixed minRun of 5; if caller wants a different
      // threshold we apply our own thin wrapper. For the common case (true),
      // just delegate directly.
      if (minRun !== undefined) {
        // Custom threshold: inline a minimal digit-template collapser
        const out: string[] = [];
        let template: string | null = null;
        let runStart = 0;
        let runCount = 0;
        const emitRun = (endExclusive: number) => {
          if (runCount >= minRun) {
            out.push(`${lines[runStart] ?? ""} (${runCount} updates)`);
          } else {
            for (let i = runStart; i < endExclusive; i++)
              out.push(lines[i] ?? "");
          }
        };
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          const t = line.replaceAll(DIGIT_TEMPLATE_RE, "#");
          if (template !== null && t === template) {
            runCount++;
            continue;
          }
          if (template !== null) emitRun(i);
          template = t;
          runStart = i;
          runCount = 1;
        }
        if (template !== null) emitRun(lines.length);
        lines = out;
      } else {
        lines = collapseDigitTemplates(lines);
      }
      if (lines.length !== before) applied.push("collapseDigitTemplates");
    }

    // 6. dedupGlobal
    if (filter.dedupGlobal) {
      const before = lines.length;
      lines = dedupGlobal(lines);
      if (lines.length !== before) applied.push("dedupGlobal");
    }

    // 7. stripLinesMatching
    if (filter.stripLinesMatching) {
      const stripRes = filter.stripLinesMatching;
      const before = lines.length;
      lines = lines.filter((line) => !stripRes.some((re) => re.test(line)));
      if (lines.length !== before) applied.push("stripLinesMatching");
    }

    // 8. keepLinesMatching
    if (filter.keepLinesMatching) {
      const keepRes = filter.keepLinesMatching;
      const before = lines.length;
      lines = lines.filter((line) => keepRes.some((re) => re.test(line)));
      if (lines.length !== before) applied.push("keepLinesMatching");
    }

    // 9. truncateLineAt
    if (filter.truncateLineAt) {
      const limit = filter.truncateLineAt;
      let changed = false;
      lines = lines.map((line) => {
        if (line.length > limit) {
          changed = true;
          return `${line.slice(0, limit)}…`;
        }
        return line;
      });
      if (changed) applied.push("truncateLineAt");
    }

    // 10. maxLines (takes priority over headLines+tailLines). Neither cuts a
    // body that fits in `cutAboveChars`.
    const fits = filter.cutAboveChars !== undefined && lines.join("\n").length <= filter.cutAboveChars;
    if (!fits && filter.maxLines && lines.length > filter.maxLines) {
      const head = filter.headLines ?? DEFAULT_HEAD_LINES;
      const tail = filter.tailLines ?? DEFAULT_TAIL_LINES;
      const omitted = lines.length - head - tail;
      const slack = minimumCut(head, tail);
      if (omitted >= slack) {
        const headPart = head > 0 ? lines.slice(0, head) : [];
        const tailPart = tail > 0 ? lines.slice(-tail) : [];
        const errors = filter.spareErrors ? errorWindowMask(lines).slice(head, lines.length - tail) : null;
        const spared =
          filter.keepLines || errors
            ? spareMiddle(lines.slice(head, lines.length - tail), filter.keepLines ?? null, errors)
            : null;
        if (spared === null) {
          lines = [
            ...headPart,
            omitMarker(lines.slice(head, lines.length - tail), filter.keepLines ?? null),
            ...tailPart,
          ];
          applied.push("maxLines");
        } else if (spared.cut >= slack) {
          lines = [...headPart, ...spared.lines, ...tailPart];
          applied.push("maxLines", "keepLines");
        }
      }
    } else if (!fits && (filter.headLines || filter.tailLines)) {
      // 11. headLines + tailLines (when no maxLines or within maxLines)
      const head = filter.headLines ?? 0;
      const tail = filter.tailLines ?? 0;
      if (lines.length > head + tail + 1) {
        const omitted = lines.length - head - tail;
        const headPart = head > 0 ? lines.slice(0, head) : [];
        const tailPart = tail > 0 ? lines.slice(-tail) : [];
        lines = [
          ...headPart,
          HEAD_TAIL_OMIT_MARKER.replace("N", String(omitted)),
          ...tailPart,
        ];
        applied.push("headTailLines");
      }
    }

    // 11b. The stripped reducer's own cap, applied to whatever survived above.
    // A short-circuited body never reaches here, and it is two lines at most
    // (the sentinel and a runner's summary), so the cap could barely bite it.
    if (capLines !== null) {
      // `tail -N` counts newline-terminated lines, so the empty element a
      // trailing newline leaves behind is not one of them — counting it cost a
      // line (a `| tail -5` came back with 4) the first time this shipped.
      const trailingBlank = lines.at(-1) === "";
      const content = trailingBlank ? lines.slice(0, -1) : lines;
      if (content.length > capLines) {
        const kept = content.slice(-capLines);
        lines = trailingBlank ? [...kept, ""] : kept;
        applied.push(`reducerCap:${capLines}`);
      }
    }

    text = lines.join("\n");
  }

  // 12. onEmpty
  if (text.trim() === "" && filter.onEmpty) {
    text = filter.onEmpty;
    applied.push("onEmpty");
  }

  // 13. regroup — it drops no line, so it comes after everything that does, and
  // after the count: its headers are not lines the command printed.
  const bodyLines = countLines(text);
  const regrouped = filter.regroup?.(text) ?? null;
  if (regrouped !== null) {
    text = regrouped;
    applied.push("regroup");
  }

  // Clamped at 0: a matchOutput/onEmpty message can be longer than a tiny
  // original, and a negative percentage in the marker would only confuse.
  const reductionPct =
    originalLength > 0
      ? Math.max(
          0,
          Math.round(((originalLength - text.length) / originalLength) * 100),
        )
      : 0;

  debug("pipeline result", { applied, reductionPct, shortCircuited });

  return {
    body: text,
    applied,
    shortCircuited,
    reductionPct,
    originalLines: countLines(raw),
    bodyLines,
  };
}
