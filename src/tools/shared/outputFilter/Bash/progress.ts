/**
 * What a command prints while it works: a line for each package it fetches,
 * each file it compiles, each test that passes. Once it has succeeded, the end
 * of its output says all that they did, so they leave the result.
 *
 * This table stands where 106 filters stood until 2027-01-01, each free to cut,
 * reword or put a verdict in place of its command's output. `docker ps -aq`
 * with three containers came back as `No matching containers.`, and a `make
 * test` that ran nothing as `make: ok`; `noiseOnly.test.ts` has the rest. A row
 * can only name lines to leave out.
 *
 * What stays, however long: an answer (the files `rsync` sent, a tree of
 * dependencies), what was skipped or not run, and where a build put its output.
 */
import stripAnsi from "strip-ansi";

import { splitTopLevelSegments } from "src/tools/shared/outputFilter/Bash/pipeline.js";
import { canonicalizeForMatching, isGlueSegment } from "src/tools/shared/outputFilter/Bash/registry.js";

/** A command, without what runs it (`npx`, `poetry run`, `CI=1`), and the lines that are its progress. */
type Row = readonly [command: RegExp, progress: readonly RegExp[]];

/** Exported for the scan of what each pattern costs on a long line (`scripts/verify/regex-redos-scan.test.ts`). */
export const PROGRESS_ROWS: readonly Row[] = [
  // Packages
  [
    /^npm (?:install|i|ci|add)\b/,
    [/^npm (?:http fetch|notice)\b/, /^\d+ packages? (?:is|are) looking for funding$/, /^ {2}run `npm fund` /],
  ],
  [/^pnpm (?:install|i|add)\b/, [/^Progress: resolved /, /^\++$/]],
  [/^yarn\b/, [/^\[\d\/\d\] (?:Resolving|Fetching|Linking|Building) /]],
  [
    /^(?:python3? -m )?pip3? install\b/,
    [
      /^\s*(?:Collecting|Downloading|Using cached|Building wheel for) /,
      // Of a package it was asked for, this is the answer.
      /^Requirement already satisfied: .*\(from (?!-r )/,
      /^\[notice\] /,
    ],
  ],
  [/^uv (?:sync|add|pip install)\b/, [/^\s*Download(?:ing|ed) /]],
  [/^bundle (?:install|update)\b/, [/^Fetching /]],
  [/^composer (?:install|update|require)\b/, [/^\s+- Downloading /]],

  // Builds
  [
    /^cargo (?:build|check|clippy|test|run|install)\b/,
    // A crate of the workspace has its path after the version, and stays. What
    // `cargo run` ran prints next, so the rest is word for word.
    [
      /^\s+(?:Compiling|Checking|Downloaded) \S+ v\S+$/,
      /^\s+Downloaded \d+ crates? \(/,
      /^\s+(?:Downloading crates \.\.\.|Updating (?:crates\.io index|git (?:repository|submodule) .*))$/,
      /^test \S+ \.\.\. ok$/,
    ],
  ],
  [/^go (?:build|vet|test|run|install|get)\b/, [/^go: (?:downloading|extracting|finding) /]],
  [
    /^(?:\.\/)?gradlew?\b/,
    [
      /^> (?:Resolving dependencies|Transform) /,
      /^Download(?:ing)? https?:/,
      // A test task that did not run again is an answer.
      /^> Task (?!\S*[Tt]est)\S+ (?:UP-TO-DATE|NO-SOURCE|FROM-CACHE)$/,
    ],
  ],
  [
    /^(?:\.\/)?mvnw?\b/,
    [/^\[INFO\]\s*$/, /^\[INFO\] -{3}/, /^\[INFO\] (?:Scanning for projects|Download(?:ing|ed) from |Progress \(|Copying \d+ resource)/],
  ],
  [/^swift (?:build|test)\b/, [/^(?:\[\d+\/\d+\] )?(?:Compiling|Emitting module) /]],
  [
    /^xcodebuild\b/,
    [
      /^(?:CompileC|CompileSwift|Ld|MkDir|ProcessInfoPlistFile|CodeSign|Touch|PhaseScriptExecution|CpResource|CpHeader|SetMode|Ditto) /,
      /^\s+(?:cd \/|export |\/Applications\/Xcode|\/usr\/bin\/|builtin-)/,
    ],
  ],
  [/^pio run\b/, [/^(?:Compiling|Archiving|Indexing) /]],
  [
    // Not what a container itself prints.
    /^(?:docker|podman)(?:-compose)? (?!.*\b(?:logs|run|exec|attach)\b)/,
    [
      /^#\d+ (?:DONE \d|CACHED|transferring |sha256:|extracting |resolve |reading from stdin|exporting layers)/,
      // Each ends as Created, Started or Healthy, which stays.
      /^\s*(?:Container|Image|Volume|Network) \S+\s+(?:Building|Creating|Starting|Stopping|Removing|Pulling|Waiting)\s*$/,
    ],
  ],
  [/^(?:terraform|tofu)\b/, [/^(?:Acquiring|Releasing) state lock\./, /^(?:\S.*: )?(?:Refreshing state|Still \w+)\.\.\. \[/]],

  // Tests and checks. A reporter the model chose is what it wants to read.
  [
    /^(?:jest|vitest|mocha|playwright test|bun test)\b(?!.* --(?:verbose|reporter)\b)/,
    // A test that passed ends in how long it took. What a test prints, `✓ migrated 3 of 9 rows`, does not.
    [/^\s*(?:[✓✔]|\(pass\)) .*\d ?m?s[)\]]?$/, /^PASS \S/, /^bun test v\d/],
  ],
  [/^(?:python3? -m )?pytest\b/, [/^(?:\S+\.py )?\.+ +\[ *\d+%\]$/]],
  [/^pre-commit run\b/, [/\.\.\.Passed$/]],
  [
    /^rubocop\b(?!.* --show-cops\b)/,
    [
      /^The following cops were added to RuboCop/,
      /^Please also note that you can opt-in/,
      /^[A-Z]\w+\/\w+: # new in /,
      /^\s+Enabled: (?:true|false|pending)$/,
    ],
  ],

  // Downloads
  [/^wget\b(?!.* (?:-\w*O ?|--output-document=)-(?:\s|$))/, [/^(?:Resolving|Connecting to|Loaded CA certificate) /, /^\s*\d+[KMG]? \.{2,}/]],
];

/**
 * The lines that are progress in what `command` prints. On a chain every step
 * has to have a row or print nothing but a label or the state of the shell: a
 * line of any other program may look like these and be its answer — `✓ parser:
 * 3 red`, or the last lines of a log a step before it wrote.
 */
function progressOf(command: string): readonly RegExp[] {
  const progress: RegExp[] = [];
  for (const segment of splitTopLevelSegments(canonicalizeForMatching(command)) ?? []) {
    const step = canonicalizeForMatching(segment);
    if (isGlueSegment(step)) continue;
    const row = PROGRESS_ROWS.find(([matches]) => matches.test(step));
    if (!row) return [];
    progress.push(...row[1]);
  }
  return progress;
}

/** What `command` printed without its progress; all of it when it printed nothing else. */
export function dropProgress(text: string, command: string): string {
  const progress = progressOf(command);
  if (progress.length === 0) return text;
  const left = stripAnsi(text)
    .split("\n")
    // A line the command spells out is a label: `bun test && echo '✓ done'`.
    .filter((line) => !progress.some((shape) => shape.test(line)) || command.includes(line.trim()))
    .join("\n");
  return left.trim() === "" ? text : left;
}
