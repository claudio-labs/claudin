/**
 * What the table of progress lines (`progress.ts`) takes out of each real
 * capture, and what it must leave.
 *
 * A floor was measured first and set below what was measured, never guessed
 * upward. It fails when a row stops matching what its tool prints; `kept`
 * fails when a row takes more than progress.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { dropProgress } from "src/tools/shared/outputFilter/Bash/progress.js";

type Row = readonly [command: string, printed: string, floor: number, kept: readonly string[]];

const capture = (name: string): string => readFileSync(join(import.meta.dir, "__fixtures__", "samples", `${name}.txt`), "utf8");

const ROWS: readonly Row[] = [
  ["npm install", capture("npm-install"), 40, ["added 66 packages", "found 0 vulnerabilities"]],
  ["npm ci", capture("npm-install-warn"), 5, ["deprecated"]],
  ["pnpm install", capture("pnpm-install"), 20, ["+ express 5.2.1"]],
  ["yarn add express", capture("yarn-install"), 5, ["success Saved 47 new dependencies.", "accepts@2.0.0"]],
  ["pip install requests", capture("pip-install"), 60, ["Successfully installed"]],
  ["bundle install", capture("bundle-install"), 35, ["Installing rspec 3.13.2", "7 gems now installed."]],
  ["cargo build", capture("cargo-build"), 50, ["Compiling rtk v0.38.0 (/home", "warning: ", "Finished `dev` profile"]],
  ["cargo check", capture("cargo-check"), 55, ["Compiling rtk v0.38.0 (/home", "warning: ", "Finished `dev` profile"]],
  ["go build ./...", capture("go-build"), 65, ["go: found github.com/spf13/cobra in github.com/spf13/cobra v1.10.2"]],
  ["go test -v ./...", capture("go-test"), 25, ["--- PASS: TestTwo", "ok  \texample.com/m\t0.001s"]],
  ["./gradlew build", capture("gradle-build-cold"), 35, ["> Task :app:test", "BUILD SUCCESSFUL in 45s"]],
  ["gradle clean build", capture("gradle-clean-build"), 45, ["BUILD SUCCESSFUL"]],
  ["mvn package", capture("mvn-build-success"), 80, ["[INFO] BUILD SUCCESS"]],
  ["mvn clean install", capture("mvn-clean-install"), 60, ["Tests run: 23, Failures: 0", "Building jar: /home/user/projects/myapp/myapp-core/target/myapp-core-1.0-SNAPSHOT.jar"]],
  ["docker compose up -d --build", capture("docker-compose-up"), 8, ["#14 [builder 7/9] RUN", "Container legendarr-legendarr-1 Started"]],
  ["terraform apply", capture("terraform-apply-creating"), 20, ["Creation complete after 45s", 'instance_id = "i-0abc123def4567890"']],
  ["terraform plan", capture("terraform-plan-nochanges"), 70, ["No changes."]],
  ["npx jest", capture("jest-clean"), 55, ["Tests:"]],
  ["vitest run", capture("vitest-clean"), 80, ["Tests"]],
  ["mocha", capture("mocha-clean"), 80, ["32 passing (456ms)"]],
  ["npx playwright test", capture("playwright-clean"), 90, ["24 passed"]],
  ["pre-commit run --all-files", capture("pre-commit"), 50, ["Failed"]],
  ["bundle exec rubocop", capture("rubocop"), 75, ["11 offenses detected"]],
  ["wget https://releases.example.com/dist/big-package-1.2.3.tar.gz", capture("wget"), 90, ["200 OK", "Saving to: 'big-package-1.2.3.tar.gz'"]],
  ["pytest", "tests/test_a.py ....                     [ 50%]\ntests/test_b.py ..s.                     [100%]\n\n7 passed, 1 skipped in 0.12s\n", 30, ["tests/test_b.py ..s.", "1 skipped"]],
  ["uv sync", "Resolved 5 packages in 12ms\nDownloading numpy (5.1MiB)\n Downloaded numpy\nInstalled 5 packages in 23ms\n + numpy==2.1.0\n", 30, ["Installed 5 packages in 23ms", " + numpy==2.1.0"]],
  ["composer install", "Installing dependencies from lock file\n  - Downloading symfony/console (v6.4.1)\n  - Installing symfony/console (v6.4.1): Extracting archive\n", 20, ["Installing symfony/console (v6.4.1)"]],
  ["swift build", "[1/3] Compiling App main.swift\n[2/3] Emitting module App\n[3/3] Linking App\nBuild complete! (2.31s)\n", 50, ["Linking App", "Build complete!"]],
  [
    "xcodebuild -scheme App",
    "CompileSwift normal arm64 /Users/dev/App/Model.swift\n    cd /Users/dev/App\n    /Applications/Xcode.app/Contents/Developer/usr/bin/swift-frontend -c\n/Users/dev/App/Model.swift:4:7: warning: never used\n** BUILD SUCCEEDED **\n",
    50,
    ["warning: never used", "** BUILD SUCCEEDED **"],
  ],
  ["pio run", "Compiling .pio/build/esp32dev/src/main.cpp.o\nLinking .pio/build/esp32dev/firmware.elf\nRAM:   [=         ]   8.5% (used 27796 bytes)\n", 25, ["firmware.elf", "RAM:"]],
];

describe("what the table takes out of a capture", () => {
  test.each(ROWS)("%s", (command, printed, floor, kept) => {
    const shown = dropProgress(printed, command);
    for (const line of kept) expect(shown).toContain(line);
    expect(100 * (1 - shown.length / printed.length)).toBeGreaterThanOrEqual(floor);
  });
});
