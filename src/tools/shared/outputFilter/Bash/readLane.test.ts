import { describe, expect, test } from "bun:test";
import {
  MIXED_READS_2026_10_09,
  PURE_READS_2026_10_09,
} from "src/tools/shared/outputFilter/Bash/__fixtures__/reads20261009.js";
import { isModelDirectedRead, modelDirectedRead } from "src/tools/shared/outputFilter/Bash/readLane.js";

describe("isModelDirectedRead — what the model asked to read", () => {
  test.each(PURE_READS_2026_10_09)("a pure read of 10-09: %s", (command) => {
    expect(isModelDirectedRead(command)).toBe(true);
  });

  test.each(MIXED_READS_2026_10_09)("a mixed read of 10-09: %s", (command) => {
    expect(isModelDirectedRead(command)).toBe(true);
  });

  test.each([
    ["a loop over a glob", 'for f in src/*.ts; do echo "=== $f"; cat -n $f; done'],
    ["a loop over words, sliced", "for f in a.ts b.ts; do sed -n 1,20p $f; done"],
    ["a search over named files", 'grep -n -i -B2 -A4 "shipping" README.md docs/a.md'],
    ["a search in a loop over its variable", "for f in a.ts b.ts; do grep -n export $f; done"],
    ["a recursive search into a bound", 'grep -rn "TODO" src | head -20'],
    ["a file into a bound and a line filter", "cat data/catalog.json | head -40 | cut -c1-80"],
    ["a count among the prints", "wc -l src/*.ts; grep -c export src/a.ts; cat src/a.ts"],
    ["an alternative that prints nothing", "cat src/optional.ts || true"],
    ["head by bytes", "head -c 600 data/catalog.json"],
  ])("%s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(true);
  });

  // The two shapes the lane refused in 10-25..30, each cut and then read again
  // (team memory `census-2026-10-30-cache-tools-context`).
  test.each([
    [
      "a cd under home by tilde, then named-file searches",
      'cd ~/.cache/ferrous-review/wt-e && grep -n "fn sql_now" -A12 crates/infrastructure/src/repositories/mod.rs; grep -n "fn hours_ago_cutoff" -A8 crates/infrastructure/src/repositories/query.rs',
    ],
    ["a print of a file under home", "cat ~/notes/a.md"],
    ["a search of a file under home", 'grep -n "port" ~/.config/app/config.toml'],
    ["a listing under home beside a read", "ls ~/proj && head -20 ~/proj/README.md"],
    [
      "a loop over literal ranges into one sed script",
      'for r in 486,512 572,582 1286,1300; do echo "=== $r"; sed -n "${r}p" docs/api.md; done',
    ],
    ["a loop over single lines into one sed script", 'for n in 12 40; do sed -n "${n}p" a.ts; done'],
  ])("the 10-30 census: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(true);
  });

  test.each([
    ["another user's home", "cd ~bob/src && cat a.ts"],
    ["a loop word that is not a range", 'for r in 1,3 x; do sed -n "${r}p" f.md; done'],
    ["a loop over a variable into sed", 'for r in $R; do sed -n "${r}p" f.md; done'],
    ["a sed script that also prints by pattern", 'for r in 1,3; do sed -n "${r}p;/x/p" f.md; done'],
    ["a sed script naming a variable no loop sets", 'sed -n "${r}p" f.md'],
  ])("still not a read: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(false);
  });

  // Explore's caps of 11-22..26 (team memory `census-2026-11-26-cache-clean-explore-caps`):
  // a diff limited to paths the model named, cut to 100 lines while it had
  // asked for 150. Verbatim but for the sibling checkout made relative.
  test.each([
    ["a commit's diff of one file into a bound", "cd ../openclaude && git show 766d48db -- src/services/api/withRetry.ts | head -150"],
    [
      "a commit's diff of several files into a bound",
      "cd ../openclaude && git show 766d48db -- src/services/api/withRetry.ts src/hooks/useIdleCompaction.ts src/services/compact/idleCompaction.ts | head -400",
    ],
    ["a branch diff behind the pager guard", "git --no-pager diff main...HEAD -- src/tools/BashTool/bashPermissions/decide.ts | cat"],
    ["the changed lines of a diff into a bound", "cd ../openclaude && git show 3beebbfd -- src/services/mcp/auth.ts | grep -n '^[-+]' | head -150"],
    [
      "a diff sliced by sed beside a file slice",
      "sed -n 284,320p src/agent/compact/compact.ts; echo ----OC; cd ../openclaude && git show 766d48db -- src/services/compact/compact.ts | sed -n 118,235p",
    ],
    [
      "a diff of another checkout, without its header",
      "git -C ../openclaude show c61b6b58 --format= -- src/utils/execFileNoThrow.ts src/utils/execFileNoThrowPortable.ts",
    ],
    [
      "a range diff beside a file print",
      "cat src/agent/input/pastedContent.display.test.tsx; git diff 51c2b0e2..HEAD -- src/agent/handlePromptSubmit.test.ts src/shared/text/displayTags.test.ts | head -150",
    ],
    [
      "a working-tree diff between prints",
      "cat .claudin/memory/team/tool-row-drawn-in-two-places.md; git diff -- .claudin/memory/team/MEMORY.md | cat; cat src/agent/ui/messages/toolRowIcons.ts src/agent/ui/ToolStatusIcon.tsx",
    ],
    [
      "a pathspec glob the model wrote",
      "cd ../openclaude && git show 439d7534 -- src/tools/ExitWorktreeTool/ExitWorktreeTool.ts; echo ====; git show 439d7534 -- '*ExitWorktreeTool.test.ts' | head -120",
    ],
    ["a range diff of one file", "git diff main~30..HEAD -- src/a.ts | head -150"],
    ["a file in the parent directory", "git -C sub diff -- ../other/a.ts"],
  ])("the 11-26 census: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(true);
  });

  // The 12-01 census (F2): reads refused over one segment, each cut and then
  // fetched again after 60% of such cuts. Verbatim from calls-0901.jsonl.
  test.each([
    ["a slice capped by bytes", "sed -n '1,400p' .claudin/rules/testing.md | head -c 20000"],
    ["a byte cap glued to its flag", "sed -n 1,40p src/a.ts | head -c20000"],
    ["the branch name before a read", "git branch --show-current && cat .claudin/rules/testing.md | head -200"],
    ["the branch by rev-parse", "git rev-parse --abbrev-ref HEAD; sed -n 1,40p src/a.ts"],
    ["the short status beside a read", "git status --short && cat src/a.ts"],
    ["the porcelain status with its branch line", "git status --porcelain -b; cat src/a.ts"],
    ["stderr merged into a bounded read", "cat .claudin/rules/testing.md 2>&1 | head -150"],
    ["a listing cut by head beside a slice", "ls -la src/providers/ | head -40; sed -n 1,60p src/providers/presets/providerConfig.ts"],
    ["a listing cut by tail beside a read", "git ls-files src | tail -20; cat src/a.ts"],
  ])("the 12-01 census: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(true);
  });

  // One status-glue list for the lane and the registry (`isStatusGlue`): what
  // lets `pwd && du -h src` keep du's spec lets `pwd && sed …` be a read.
  test.each([
    ["the directory before a slice", "pwd && sed -n 1,80p src/a.ts"],
    ["a test before a print", "test -f src/a.ts && cat src/a.ts"],
    ["a bracket test before a print", "[ -f src/a.ts ] && cat src/a.ts"],
  ])("status glue: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(true);
  });

  test("status glue alone reads nothing", () => {
    expect(isModelDirectedRead("pwd")).toBe(false);
    expect(isModelDirectedRead("pwd && git status --short")).toBe(false);
  });

  // Each opening stays as narrow as the census shape that asked for it.
  test.each([
    ["a byte cap over a file of its own", "cat src/a.ts | head -c 100 src/b.ts"],
    ["a tail by bytes", "cat src/a.ts | tail -c 100"],
    ["the long status", "git status; cat src/a.ts"],
    ["a status that lists untracked files whole", "git status -s -uall; cat src/a.ts"],
    ["a branch listing", "git branch -a; cat src/a.ts"],
    ["a merge beside a write", "cat src/a.ts 2>&1 > /tmp/out"],
    ["stdout sent to stderr", "cat src/a.ts 1>&2"],
    ["a test run with stderr merged", "bun test 2>&1 | tail -5"],
    ["a listing from line N on", "ls -la src | tail -n +40; cat src/a.ts"],
    ["a listing into a filter", "ls -la src | grep ts; cat src/a.ts"],
    ["a find cut by head", "find . -name '*.ts' | head -40; cat src/a.ts"],
    ["a listing cut by head, alone", "ls -la src | head -40"],
  ])("still not a read: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(false);
  });

  test("a bare cat at the end of a pipeline is the identity", () => {
    expect(isModelDirectedRead("cat src/a.ts | cat")).toBe(true);
    // What a loop pipes into is still a pipeline of its own.
    expect(isModelDirectedRead("for f in a.ts b.ts; do cat $f; done | cat")).toBe(false);
    expect(isModelDirectedRead("echo hi | cat")).toBe(false);
  });

  // Any diff that prints hunks is one the model asked to read, with or without
  // a path: the lane's size is what bounds it. In 12-07..01-01 a table of counts
  // stood in for 65 of them and was asked again 50 times.
  test.each([
    ["the working tree", "git diff"],
    ["a branch", "git diff main...HEAD"],
    ["a whole commit", "cd ../openclaude && git show 9b92b89c | head -300"],
    ["the whole tree as the path", "git diff main...HEAD -- . | head -150"],
    ["the whole tree as a pathspec glob", "git --no-pager diff main...HEAD -- '*'"],
    ["a pathspec with magic", "git show 63a6ffc2 -- src/utils/sliceAnsi.ts ':!*.test.ts'"],
    ["the parent directory", "git -C sub diff -- .."],
    ["no path after the separator", "git diff main --"],
    ["a range shown commit by commit", "git --no-pager show main~30..HEAD -- src/a.ts"],
    ["the staged changes behind the pager guard", "git diff --staged | cat"],
    ["a diff beside matches", "grep -n export src/a.ts src/b.ts; git diff main -- src/a.ts"],
    ["a diff into a bound", "git show 3beebbfd -- src/a.ts | grep -n '^[-+]' | head -150"],
  ])("a diff: %s", (_, command) => {
    expect(modelDirectedRead(command)).toBe("diff");
  });

  // What the lane still leaves to the cut: a git that could run or write
  // something else, and one that prints no hunks.
  test.each([
    ["a commit's file list", "git show HEAD~1 --stat | head"],
    ["a diffstat", "git diff --stat main...HEAD"],
    ["the names of the files that changed", "git diff --name-only main"],
    ["a commit message", "git show -s --format='%b' 3beebbfd | head -70"],
    ["a diff written to a file", "git diff --output=/tmp/d.patch -- src/a.ts"],
    ["an external diff driver", "git diff --ext-diff -- src/a.ts"],
    ["a text conversion filter", "git show --textconv HEAD -- src/a.ts"],
    ["a diff of files outside the repository", "git diff --no-index -- a.ts b.ts"],
    ["a config override", "git -c core.pager=less diff -- src/a.ts"],
    ["a substituted revision", "git show $(git rev-parse HEAD) -- src/a.ts"],
    ["a variable revision", "git show $REV -- src/a.ts"],
    ["a log", "git log -p -- src/a.ts"],
    ["a diff into a filter with no bound", "git show 3beebbfd -- src/utils/memoize.ts | grep '^[-+]'"],
  ])("still cut by size: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(false);
  });

  // The surviving surface: none of these is something the model asked to read,
  // and the cut exists for exactly them.
  test.each([
    ["a test run", "bun test"],
    ["a test run into a bound", "bun test 2>&1 | grep -B15 error | head -40"],
    ["a build", "bun run build"],
    ["a recursive search with no bound", 'grep -rn "TODO" src'],
    ["a recursive search by long flag", 'grep --recursive -n "TODO" src/a.ts'],
    ["rg, which recurses by default", 'rg -n "TODO" src/a.ts'],
    ["a search with no file (stdin)", 'grep -n "TODO"'],
    ["a find", "find . -name '*.ts'"],
    ["a listing alone", "ls -R src"],
    ["echo alone", "echo hello"],
    ["git state beside a read", "git status && cat src/a.ts"],
    ["a file piped into a filter with no bound", "cat src/a.ts | grep export"],
    ["a loop piped onward", "for f in a.ts b.ts; do cat $f; done | head -50"],
    ["a write", "cat src/a.ts > /tmp/copy.ts"],
    ["a substitution", "cat $(git ls-files)"],
    ["an in-place edit", "sed -i 's/a/b/' src/a.ts"],
    ["a sed that prints every line", "sed 's/a/b/' src/a.ts"],
    ["a follow", "tail -f server.log"],
    ["any other program", "python3 -c 'print(1)'"],
    ["any other program beside a read", "make && cat src/a.ts"],
    ["a substitution in glue beside a read", 'echo "$(touch /tmp/x)"; cat src/a.ts'],
    ["a cd inside a loop body", "for f in a.ts b.ts; do cd src; cat $f; done"],
    ["a heredoc edit then a read", "python3 - <<'E'\nprint(1)\nE\ncat src/a.ts"],
  ])("not a read: %s", (_, command) => {
    expect(isModelDirectedRead(command)).toBe(false);
  });
});

describe("modelDirectedRead — a file's own text, a diff, or only matches", () => {
  test.each([
    ["searches over named files", "grep -n export src/a.ts src/b.ts; grep -n import src/c.ts"],
    ["a recursive search into a bound", "cd sub && grep -rn TODO src | head -20"],
    ["rg into a bound and a line filter", "rg -n TODO src | head -20 | cut -c1-160"],
    ["a search beside a header, a listing and a count", 'echo "== a"; ls src; wc -l src/a.ts; grep -n x src/a.ts src/b.ts'],
    ["a search in a loop over its variable", "for f in a.ts b.ts; do grep -n export $f; done"],
    ["a search whose matches another one thins out", "grep -rn TODO src | grep -v test | head -40"],
    ["the number asked for in full", "grep --line-number TODO src/a.ts src/b.ts"],
  ])("matches: %s", (_, command) => {
    expect(modelDirectedRead(command)).toBe("matches");
  });

  test.each([
    ["a print", "cat src/a.ts"],
    ["a print after a search", "grep -n x src/a.ts src/b.ts; sed -n 1,20p src/a.ts"],
    ["a print before a search", "cat src/a.ts; grep -n x src/a.ts src/b.ts"],
    ["a print in a loop with a search", "for f in a.ts b.ts; do cat $f; grep -n x $f; done"],
    ["a file searched through a pipe", "cat src/a.ts | grep -n x | head -20"],
    ["a file printed behind a search", "grep -n x src/a.ts | cat src/b.ts | head -20"],
    ["a slice printed behind a search", "grep -n x src/a.ts | sed -n 1,9p src/b.ts | head -20"],
    ["a file as a revision had it", "git show HEAD~3:src/a.ts"],
    ["the start of a file as a revision had it", "git show HEAD~3:fix.patch | head -40"],
    ["a file beside a diff of it", "git diff -- src/a.ts; cat src/a.ts"],
    // `path:12:` in what these print is the file's own text: grep adds it only under -n.
    ["a file less its blank lines", "grep -v '^$' notes.md | head -50"],
    ["two files with no names", "grep -h . a.md b.md | head -50"],
    ["a file through an empty pattern", 'cd docs && grep "" notes.md'],
    ["rg passing a file through", "rg --passthru x notes.md | head -50"],
  ])("files: %s", (_, command) => {
    expect(modelDirectedRead(command)).toBe("files");
  });

  test("neither, when the command is no read", () => {
    expect(modelDirectedRead("bun test")).toBeNull();
    expect(modelDirectedRead("ls src")).toBeNull();
  });
});
