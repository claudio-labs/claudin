# Changelog

## v1.2.11 — 2026-12-28

### ✨ Features

- feat(tui): show running tools live and collapse bash, git and waits (#438) (f0333231)

### 🐛 Bug Fixes

- fix(tui): keep tab-indented diffs whole and stop repeating lines (#440) (da38d2be)
- fix(tools): cut whole declarations and edit long blocks by their ends (#439) (79851e25)
- fix(agent): count usage once and drop the stale result cache (#437) (fd920f2c)

### ⚡ Performance

- perf(tools): shrink Bash and Git results without hiding errors (#436) (643df365)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.10 — 2026-12-25

### ✨ Features

- feat(sessions): group /resume by topic, with suggestions (#433) (d484ce5b)
- feat(worktree): keep sessions in worktrees, support stacked PRs (#431) (cd18f56b)
- feat(providers): sign in to several Anthropic accounts (#429) (191b3f32)
- feat(providers): sign in to several accounts of one provider (#427) (945ab6f5)

### 🐛 Bug Fixes

- fix(agent): stop mid-turn sleep, cache rewrites and false git errors (#435) (22eb1888)
- fix(shell): make set -e hold and stop hiding errors from the model (#434) (e34e1b92)
- fix(test): count the WaitFor polls instead of timing them (#430) (06760043)
- fix(auth): keep the other logins when signing in to Anthropic (#426) (361a816a)

### 📚 Documentation

- docs(sessions): plan for grouping /resume by topic (#432) (e32402a4)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.9 — 2026-12-22

### 🐛 Bug Fixes

- fix(providers): return a promise from the vertex skip-auth stub (#425) (81090840)

### 📦 Dependencies

- chore(deps): bump the production-dependencies group across 1 directory with 16 updates (#423) (445102ad)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.8 — 2026-12-22

### ✨ Features

- feat(providers): register claude opus 5.6 and sonnet 5.6 as the latest tiers (#424) (7160bda3)

### 📦 Dependencies

- chore(deps): bump wrap-ansi from 10.0.2 to 11.0.0 (#421) (a9a4eceb)
- chore(deps): bump the dev-dependencies group with 4 updates (#419) (f6bc5f88)
- chore(deps): bump strip-ansi from 7.2.0 to 8.0.0 (#422) (aaa477b8)

### 👥 Contributors

- <a href="https://github.com/caielealdev"><img src="https://github.com/caielealdev.png?size=40" width="20" height="20" alt="@caielealdev"></a> <a href="https://github.com/caielealdev">@caielealdev</a>


## v1.2.7 — 2026-12-20

### ✨ Features

- feat(images): probe kitty graphics, animate gifs and the robot (#414) (49f2ebba)
- feat: port agy 1.6.0's wire and claude code 2.1.352's tool texts (#413) (e884e9cc)
- feat(mcp): add a /config switch for claude.ai connectors (#412) (996d37b3)

### 🐛 Bug Fixes

- fix(tools): cut the 12-18 census tool errors and park the check tools (#417) (32a0aaa0)
- fix(config): notify listeners when a test resets the global config (#415) (b230e11d)
- fix(tui): make the pane, Option and newline keys work on macOS (#408) (7354bce8)

### ⚡ Performance

- perf(tools): carry the follow-up step in the same tool call (#418) (58b6c5e1)
- perf(agent): stop five cache rewrites, trim context and tool calls (#416) (e3e9a451)

### ♻️ Refactoring

- refactor(arch): put files in their slices and split the hot giants (#407) (f40635e1)

### 📦 Dependencies

- chore(deps): bump the production-dependencies group across 1 directory with 18 updates (#410) (1cfacfcb)
- chore(deps): bump the dev-dependencies group with 2 updates (#405) (d9d28df7)

### 👷 CI/CD

- ci(tests): run the PR suite in parallel, sized by cores and memory (#411) (d2a04b50)

### 🧪 Tests

- test(refactor): give the cargo check tests the 120 s timeout (#409) (eed86727)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.6 — 2026-12-13

### ✨ Features

- feat(tools): refactor moves files and symbols and fixes their imports (#404) (1ff7a1c6)
- feat(tui): choose which edit tools fold into the collapsed group (#403) (d020e53d)

### 🐛 Bug Fixes

- fix(tools): stop file corruption, poisoned images and MCP resends (#402) (4ea86052)
- fix(scripts): kill a break-probe suite past 8 GB instead of the terminal (#401) (fac22307)
- fix(repl): stop killing a turn kept running across a session switch (#399) (908ecd2f)
- fix(tools): hint misplaced memory files, preview outline-less reads (#398) (a72b9133)

### 📚 Documentation

- docs(memory): bring team memories to the current format (#400) (b31c07d9)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.5 — 2026-12-09

### ✨ Features

- feat(platform): ask which harness to read in multi-agent projects (#396) (45f3ed94)
- feat(sessions): delete an inactive session from /resume (#395) (f04a2596)
- feat(mcp): turn claude.ai connectors back on by default (#394) (707c5e5b)
- feat(platform): read other agents' project config in place (#392) (993cbbf9)
- feat(memory): derive indexes, file team memory by subject, retire stale memory (#387) (49fc2d08)

### 🐛 Bug Fixes

- fix(terminal): stop useInput from running a stale handler (#397) (c3ff7bad)
- fix(test): clear the project dir memo the foreign-config suites leak (#393) (c68f5af5)
- fix(prompts,license): drop the Agent SDK identity and fix the license (#391) (9b03b740)
- fix(containers): restart the docker panel after an idle stop (#386) (f50e12eb)

### 📦 Dependencies

- chore(deps): bump the production-dependencies group with 11 updates (#389) (0dbf2166)
- chore(deps): bump cross-spawn from 7.0.6 to 8.0.0 (#390) (3d15c08b)
- chore(deps): bump knip from 6.48.0 to 6.51.1 in the dev-dependencies group (#388) (21ff309a)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.4 — 2026-12-02

### ✨ Features

- feat(providers): add z.ai coding plan login (#380) (58edf844)
- feat(providers): add google antigravity login (#377) (03c8c386)
- feat(providers): add responses, vendor messages and converse wires (#374) (093d1d27)
- feat(mcp): move to sdk v2 and negotiate protocol 2026-07-28 (#373) (0dcac8a9)
- feat(mcp): add login, per-server timeouts, resource templates (#372) (b18319e1)
- feat: port claude code 2.1.332 prompt rules and tool fixes (#368) (2266cc51)
- feat(ui): use the memory brain icon for the dream footer group (#366) (3e406488)
- feat(ui): nerd font icons, unmarked results, spinner names the work (#365) (29993ef2)
- feat(providers): load codex models per account, add gpt-6.x (#364) (f54dbe71)
- feat(providers): support z.ai glm-5.4 effort levels and 1m window (#363) (c48d8902)

### 🐛 Bug Fixes

- fix(test): give the WaitFor count-bound tests a 6 s budget (#385) (65fba31a)
- fix(tools): close the 12-01 tool census findings (#384) (5319ce1a)
- fix(providers): unblock the antigravity login, prompt and 429 loop (#383) (e36fb435)
- fix(providers): keep new antigravity logins and retry refresh blips (#382) (9106be7d)
- fix(providers): close the gemini gaps found against gemini-cli (#376) (698ac900)
- fix(agent): close the gaps the 11-28 census found (#375) (e5b09f8d)
- fix(tools): page git output past 30k and line-anchor WaitFor (#371) (ee797cd5)
- fix(tools): close the read gaps the 11-26 census found (#370) (0ee1fcfd)
- fix(ui): show tool icons on the headers of parallel agents and edits (#369) (43943fd8)
- fix: port openclaude bug fixes, fail closed on unevaluated prompt rules (#367) (51c2b0e2)
- fix(cache): cap codex keep-alive pings, skip them on copilot gpt-5 (#362) (1ba45bd8)

### 📦 Dependencies

- chore(deps): bump the production-dependencies group across 1 directory with 10 updates (#381) (de919db8)
- chore(deps): bump the dev-dependencies group with 4 updates (#378) (821411eb)
- chore(deps): bump the production-dependencies group with 5 updates (#359) (2ffc5cbe)
- chore(deps): bump the dev-dependencies group across 1 directory with 2 updates (#358) (4e16df86)
- chore(deps): bump type-fest from 5.10.0 to 6.0.3 (#360) (ed59857a)
- chore(deps): bump indent-string from 5.0.0 to 6.0.0 (#361) (d1bc9f45)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.3 — 2026-11-17

### 🐛 Bug Fixes

- fix(tools): close the bugs and cost leaks the 11-16 census found (#357) (513ce3f9)

### 📦 Dependencies

- chore(deps): bump wrap-ansi from 9.0.2 to 10.0.2 (#356) (5c613a7c)
- chore(deps): bump the production-dependencies group across 1 directory with 10 updates (#355) (d749f1c7)
- chore(deps): bump knip (#354) (47d7c2c3)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.2 — 2026-11-14

### ✨ Features

- feat(commands): add /fork, /subtask, /autocompact and /recap (#353) (5de73041)

### 🐛 Bug Fixes

- fix: port openclaude bug fixes and ask before reading .env (#352) (f97ad5c7)
- fix(context): reload context after /cd, add classifier cache levers (#350) (8fc999dc)

### ⚡ Performance

- perf(permissions): turn the classifier cache levers on by default (#351) (fffea434)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.1 — 2026-11-11

### 👷 CI/CD

- ci(release): build the darwin legs on macos-15 (#349) (d1a7c1be)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.2.0 — 2026-11-10

### ✨ Features

- feat(tools): port claude code 2.1.321 tool changes (#347) (a1659b18)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.52 — 2026-11-10

### ✨ Features

- feat(providers): register claude fable 5.2 as the latest fable (#348) (b6d9c03e)
- feat: elision guard, rewind conflicts, hunk revert, model fallback (#341) (9353b39a)

### 🐛 Bug Fixes

- fix(tools): expand piped ~ and settle esc before a queued prompt (#346) (e356d676)

### 📦 Dependencies

- docs(deps): correct two comments the 11-09 bumps made stale (#345) (f56fa0fa)
- chore(deps): bump the production-dependencies group across 1 directory with 11 updates (#343) (2e877df1)
- chore(deps): bump supports-hyperlinks from 4.6.0 to 5.0.0 (#344) (d939cae1)
- chore(deps): bump knip from 6.44.0 to 6.44.1 in the dev-dependencies group (#342) (a00789a1)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.51 — 2026-11-03

### ✨ Features

- feat(permissions): comment on any option in AskUserQuestion (#335) (f8d8b60a)

### 🐛 Bug Fixes

- fix(providers): put ?beta=true back on the beta endpoints (#340) (01ad9260)
- fix(tools): stream monitor output and correct stale tool texts (#337) (60fcc49d)
- fix(providers): keep the sign-in url copyable inside padded panes (#334) (e243a09d)

### 📦 Dependencies

- chore(deps): bump the dev-dependencies group with 2 updates (#338) (0c984d59)
- chore(deps): bump the production-dependencies group with 7 updates (#339) (164bd959)

### 📚 Documentation

- docs(memory): correct stale facts in ten team memories (#336) (82a322dd)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.50 — 2026-11-01

### ✨ Features

- feat(memory): clean memory up instead of only growing it (#333) (5db043ea)
- feat(providers): load tools on demand for openai-compatible providers (#332) (2336c690)
- feat(providers): talk to gemini natively, like gemini-cli (#327) (d0adb52a)

### 🐛 Bug Fixes

- fix(tools): close the tool gaps the 10-30 census found (#329) (1cdd7437)
- fix(agent): record the real version, let auto mode see earlier calls (#328) (9b5b8e3d)

### ⚡ Performance

- perf(tools): cut repeated waits, retries and ToolSearch loads (#331) (406131f4)
- perf(tools): call deferred tools directly, cache -p runs at 5m (#330) (18a4a063)

### 📦 Dependencies

- chore(deps): bump @​anthropic-ai/sdk from 0.135.0 to 1.2.0 (#326) (d82ac0ac)
- chore(deps): bump @​anthropic-ai/bedrock-sdk from 0.35.0 to 1.1.0 (#325) (da55bc47)
- chore(deps): bump chokidar from 5.0.0 to 6.0.0 (#324) (87708bd0)
- chore(deps): bump the production-dependencies group with 6 updates (#323) (22191e6b)
- chore(deps): bump the dev-dependencies group with 3 updates (#322) (4a918718)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.49 — 2026-10-25

### ✨ Features

- feat(memory): audit links and hidden text, escape memory envelopes (#320) (2ed4ad56)

### 🐛 Bug Fixes

- fix(agent): close inherited bugs in providers, shell, MCP, frontmatter (#319) (b221c408)

### ⚡ Performance

- perf(permissions): cache the classifier transcript with a stable cut (#321) (0693458c)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.48 — 2026-10-23

### 👷 CI/CD

- ci(release): drop the win32-arm64 binary (#317) (d69e4626)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.47 — 2026-10-23

### 💥 Breaking Changes

- chore(deps)!: bump production deps, raise node floor to 22.19 (#310) (4ab69d98)

### ✨ Features

- feat(usage): group /usage by provider, provider-first limit alerts (#316) (8022db37)
- feat(tools): opt-in lean patch, soft batching and sed -n read credit (#314) (6f1420ae)

### 🐛 Bug Fixes

- fix(agent): keep the scratchpad path and context counts consistent (#315) (bb3c9045)
- fix(agent): attribute file changes to the tool call that made them (#313) (65720b0e)
- fix(agent): close the gaps the 10-19 census found (#312) (9ba263c9)
- fix(build): bundle @​opentelemetry/api so the compiled binary starts (#311) (4d838391)

### 📦 Dependencies

- chore(deps): bump @​types/bun (#309) (869a2f03)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.46 — 2026-10-17

### ✨ Features

- feat(providers): talk to codex over websocket like the codex cli (#308) (890b4575)
- feat(providers): replay codex reasoning items like the codex cli (#307) (d57d5fef)
- feat(providers): offer the codex cli login before the browser (#306) (6909f72a)
- feat(memory): fit over-cap indexes, frame team memory, add expires: and memory audit (#305) (468a90a4)

### 🐛 Bug Fixes

- fix(tui): stop the @​ list leaving ghost rows in inline mode (#304) (5a07fd0f)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.45 — 2026-10-16

### ✨ Features

- feat(agent): collapse git tool calls with their commits and prs (#300) (b1fff758)

### 🐛 Bug Fixes

- fix(cache): stop image blocks from pinning the cache marker (#302) (140cf15e)
- fix(agent): remove the phantom agent-launch warning (#301) (bc944af2)
- fix(agents): run a sub-agent's background agents inline (#299) (ba69562a)
- fix(tools): close the harness errors the 10-15 census found (#298) (b749d186)
- fix(bash): capture &>, &>>, >| and <> targets after shell-quote 1.12 (#297) (c36a6e99)

### ⚡ Performance

- perf(compact): a relief clip frees every old result it rewrites (#303) (79b0382c)

### 📦 Dependencies

- chore(deps): bump the dev-dependencies group with 3 updates (#295) (b590e43a)
- chore(deps): bump the production-dependencies group with 12 updates (#296) (1a077be5)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.44 — 2026-10-13

### ✨ Features

- feat(skills): add /skill-doctor and hook/plugin types to /create (#294) (6fbb9c61)
- feat(commands): add /statusline and its statusline-setup agent (#293) (bbc6d942)
- feat(tools): show collapsed writes on one updating line (#291) (6e30da1a)

### 🐛 Bug Fixes

- fix(tools): give Edit the read rule Patch has and stop false read refusals (#292) (ddab7d5c)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.43 — 2026-10-12

### ✨ Features

- feat(tools): color log output with the active theme (#290) (18efdc56)
- feat(mcp): show mcp calls as server.tool({json}) in detail and hint (#289) (24d814b0)

### 🐛 Bug Fixes

- fix(tools): close the harness bugs the dev-tool error census found (#288) (06245600)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.42 — 2026-10-11

### ✨ Features

- feat(memory): sync the navigation map at the end of a turn, add /map (#287) (ac0302c2)
- feat(mcp): show elapsed time on collapsed mcp calls (#284) (a55ca1cb)
- feat(memory): add a global memory shared by every project (#281) (e4691b74)
- feat(providers): register claude haiku 5.5 as the default haiku tier (#279) (fcd9093a)
- feat(tui): show up to 12 rows in the suggestion menu (#278) (248c532e)

### 🐛 Bug Fixes

- fix(diff): keep the checklist in the chat column beside the panel (#285) (9e15eeb1)

### ⚡ Performance

- perf(memory): measure the memory extraction on haiku 5.5, rejected (#286) (37ea7bde)
- perf(tool-results): compact tool results, never cut them (#283) (cf78225f)
- perf(bash): show model-directed reads whole and cut bash output once (#282) (d87510f0)
- perf(cache): stop the rewrites the 10-09 census found (#280) (39e5cfa3)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.41 — 2026-10-07

### 📦 Dependencies

- fix(deps): close the shell-quote 1.11 bash bypass, keep the mcp issuer (#277) (13dbef9f)
- chore(deps): bump the dev-dependencies group across 1 directory with 3 updates (#275) (2f648296)
- chore(deps): bump the production-dependencies group with 12 updates (#276) (69d13cc6)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.40 — 2026-10-01

### 🐛 Bug Fixes

- fix(cache): guard the prompt-cache prefix and fix the breaks it found (#274) (6db71b82)
- fix(cache): render skill attachments the same in-turn and next turn (#273) (7f2760bc)

### 📚 Documentation

- docs(memory): record two open bugs, #268 and the model-launch doc (#272) (6cd81577)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.39 — 2026-09-30

### ✨ Features

- feat(patch): apply every hunk that matches and report the rest (#269) (ec848f3c)

### 🐛 Bug Fixes

- fix(prompts): ajust system and tool prompts  (#270) (6209ab39)

### ⚡ Performance

- perf(prompts): dedup the first request and drop the v2 killswitches (#271) (1325367b)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.38 — 2026-09-29

### ✨ Features

- feat(sessions): keep a running turn going across /new and /resume (#268) (#268) (0dc5f216)
- feat(providers): register claude sonnet 5.5 as the default sonnet tier (#267) (accf40ee)
- feat(agents): point claudin-guide at the claudiolabs.ai docs (#262) (d614834f)

### 🐛 Bug Fixes

- fix(providers): align NO_PROXY matching with undici 8.11 (#265) (6c127ba6)

### ⚡ Performance

- perf(agents): step sub-agent effort down and fix relief over-clip (#266) (06abe257)

### 📦 Dependencies

- chore(deps): bump the dev-dependencies group with 2 updates (#263) (90ba7825)
- chore(deps): bump the production-dependencies group with 13 updates (#264) (a883f9f2)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.37 — 2026-09-28

### ✨ Features

- feat(sessions): rebuild /resume as a live, fullscreen session table (#261) (624c2742)
- feat(tui): polish the spinner, token row, prompt rule and frame rate (#259) (d7ff9aed)
- feat(tui): show /diff and /explorer fullscreen from inline sessions (#258) (3922ed5f)
- feat(agents): let agents ask each other and wait for the answer (#257) (519c3b57)

### 🐛 Bug Fixes

- fix(tui): keep chat text off the /diff side panel seam (#260) (f18657ee)
- fix(agents): reach a finished inline agent by name (#256) (0deeed69)
- fix(containers): show stacks brought up below a monorepo root (#255) (9186fae2)

### 📚 Documentation

- docs(memory): catch up team memory and prune notes the rules hold (#254) (5b197ef4)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.36 — 2026-09-25

### ✨ Features

- feat(tui): show the project name and a worktree pill in the footer (#253) (3f258fb3)
- feat(agents): bring back the Explore search agent, on by default (#247) (40ccd2e1)

### 🐛 Bug Fixes

- fix(agent): draw progress updates as replies and let sub-agents think (#248) (0aa048a2)

### ⚡ Performance

- perf(tools): keep model-bounded Bash reads whole under the cap (#252) (3fb464ab)
- perf(tools): run checks inside edits and keep paths in the Bash cap (#250) (24484384)
- perf(tools): treat path globs in Bash read commands as read-only (#249) (71f12a8a)

### ♻️ Refactoring

- refactor(flags): remove upstream flag gates (#251) (27c85f20)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.35 — 2026-09-24

### ✨ Features

- feat(tools): defer dev tools and make Bash redirects advisory (#244) (86d9a7f6)
- feat(tools): cross-session SendMessage and ListAgents (#243) (543a01be)

### 🐛 Bug Fixes

- fix(cli): globs, lsp diagnostics, sigterm, chunk gc and batched keys (#245) (c5fc6051)

### ⚡ Performance

- perf(tools): read several files in one Read call, with per-file hooks (#246) (5cc698bb)
- perf(session): default to v2 prompts and medium effort, cut re-reads (#242) (096dbf97)
- perf(session): trim the prompt prefix and keep resume byte-stable (#240) (4288861a)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.34 — 2026-09-23

### ✨ Features

- feat(providers): adopt first-party betas and thinking display updates (#238) (08e06ef5)
- feat(providers): register claude opus 5.5 as the default opus tier (#237) (e93a66cc)
- feat(tui): report recalled memories as a Loaded line, like the rules (#236) (802a2f07)

### ⚡ Performance

- perf(cache): keep the cache on resume and stop deferring the marker (#239) (ba16fc2d)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.33 — 2026-09-21

### ✨ Features

- feat(memory): replace the team sync with git, add categories and path-scoped on-demand loading (#235) (c246e846)

### 🐛 Bug Fixes

- fix(agent): stop session-owned attachment state leaking into sub-agents (#233) (0149475f)
- fix(tui): tighten the side panel and fill the Log tab to the bottom (#228) (8fadd52e)

### ♻️ Refactoring

- refactor(arch): move misfiled code into its slice and gate the leaks (#232) (af151874)

### 📦 Dependencies

- chore(deps): bump the dev-dependencies group across 1 directory with 2 updates (#229) (e37686bd)
- chore(deps): bump the production-dependencies group with 13 updates (#230) (7db56a83)
- chore(deps): bump emoji-regex from 10.6.0 to 11.0.0 (#231) (c44ae67b)

### 📚 Documentation

- docs(memory): fix stale citations and retire three outdated memories (#234) (5931501a)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.32 — 2026-09-20

### ✨ Features

- feat(providers): make reasoning effort reach OpenAI-compatible APIs (#225) (675efb54)
- feat(tui): show the MEMORY.md indexes loading, like the rules line (#223) (b86e30c0)
- feat(tips): advertise the /diff and /explorer keys the tips missed (#222) (47e6a46a)

### 🐛 Bug Fixes

- fix(agent): stop parent mode reminders leaking into sub-agents (#226) (9a5a04f9)
- fix(tui): size the fullscreen resume picker to the pane it lives in (#221) (927c469b)
- fix(tui): drop the side-panel divider where the theme tints the panel (#220) (8f637b23)
- fix(tools): keep readFileState in sync and serve the region a refusal needs (#219) (cf7cc097)
- fix(providers): name the discovery failure and stop pre-filling the preset default (#209) (f0026037)

### ⚡ Performance

- perf(cache): clip tool_use inputs, fix 1M relief, cut two refusal lanes (#218) (a7f3d91c)

### ♻️ Refactoring

- refactor(tools): split four more giants into barrels and siblings (#217) (49647f0a)
- refactor: split the ten remaining giant files, tests first (#216) (a72074a2)
- refactor(permissions): correct slice ownership, split four giants (#215) (0347e54d)

### 🔧 Miscellaneous

- chore(dead-code): remove 4.2k unreachable lines and fix two defects (#214) (aa6f2aaf)
- chore(dead-code): remove the inert bash AST layer and gate unused exports (#213) (d7e8e54b)
- chore(dead-code): remove 7.7k unreachable lines and gate the class in CI (#212) (76a61870)
- chore(dead-code): remove 9.4k provably unreachable lines (#211) (fe50dd2d)
- chore(dead-code): remove the unreachable ULTRAPLAN cluster (#210) (2dedbdab)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.31 — 2026-09-17

### ✨ Features

- feat(tui): show 6 rows in the suggestion menu (#208) (8a3e9114)
- feat(providers): send x-opencode-session to the opencode zen gateway (#205) (9243cecd)
- feat(mcp): show servers in the footer panel with per-state groups (#201) (4c34040c)

### 🐛 Bug Fixes

- fix(providers): adding a provider no longer changes the active one (#207) (d1737aab)
- fix(grep): report search-wide totals and sort count mode (#206) (2a8d91ff)
- fix(tui): correct emoji cell width and the footer dead x hint (#203) (099b1469)

### ♻️ Refactoring

- refactor(deadcode): remove the analytics stack and dead-flag code (#204) (6d46ec9c)
- refactor(arch): split five giant modules into barrels over siblings (#202) (cb28ca9f)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>
- <a href="https://github.com/caielealdev"><img src="https://github.com/caielealdev.png?size=40" width="20" height="20" alt="@caielealdev"></a> <a href="https://github.com/caielealdev">@caielealdev</a>


## v1.1.30 — 2026-09-14

### ✨ Features

- feat(providers): unify rate-limit messages, add countdown and resume (#200) (276f1c4b)
- feat(tui): tint the Nerd Font file icons by file type (#194) (1fc06ffc)
- feat(diff): open the reviewer with ctrl+g and keep the chat running beside it (#191) (e61bde32)
- feat(explorer): borderless panes, tinted file side, ctrl+←/→ focus (#190) (645ef54e)
- feat(diff): review in a side panel and attach lines to the prompt (#188) (d8e17604)

### 🐛 Bug Fixes

- fix(prompts): correct four defects in the assembled system prompt (#196) (fa101bb0)
- fix(tui): stop the side-panel divider rendering as a checkerboard (#195) (14873939)
- fix(prompts): remove four contradictions and trim the git protocol (#193) (b4caa4f2)
- fix(repl): scroll the whole timeline instead of the last 200 messages (#192) (1f826b0a)
- fix(cache): keep a lagging breakpoint so the lookback window finds the last write (#189) (5a82ccff)

### ♻️ Refactoring

- refactor(code-review): pin the review scope and batch verify by file (#199) (6652e08d)

### 📦 Dependencies

- chore(deps): bump the production-dependencies group across 1 directory with 11 updates (#198) (505251f4)
- chore(deps): bump the dev-dependencies group with 3 updates (#197) (2d2fe70d)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.29 — 2026-09-11

### ✨ Features

- feat(providers): send x-grok-conv-id on the xAI lane (#183) (084a6245)

### 🐛 Bug Fixes

- fix(tui,compact): anchor the frame, compact only on the context window (#182) (fb6c93b6)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.28 — 2026-09-11

### ✨ Features

- feat(rules): draw the module map up to four directory levels deep (#181) (29cac8a6)
- feat(tui): cap the task checklist at 7 visible rows (#180) (a1c2c3c1)
- feat(cache): prompt-cache keep-alive pings behind CLAUDIN_CACHE_KEEPALIVE (#179) (8cf02450)
- feat(agent): slim Code agent, readOnly briefs, fork gate at 150k (#177) (d6e49884)
- feat(git): cwd parameter and the cd-and-git redirect (#178) (53823c7e)
- feat(read): diff outline, plain-text preview, no plan echo (#176) (f6278e11)
- feat(memory): browse, read and prune the memory dirs from /memory (#173) (2365c9f6)
- feat(agent): default delegation to a fresh Code agent, fork only for conversation-bound work (#170) (b7e6913b)
- feat(cache,tools): attribute cache breaks, add WaitFor, trim the Read reminder (#169) (be218f55)

### 🐛 Bug Fixes

- fix: four inherited-code defects found by a cross-fork audit (#174) (e58d3ead)
- fix(tui): anchor every repaint at the bottom and stop resurrecting the banner (#172) (1ea4e2c3)
- fix(tui): render the WaitFor tool header as "Wait" (#171) (313df3f0)

### 📚 Documentation

- docs(memory): correct the team memories the reorg and later PRs made wrong (286fcb90)

### 🔧 Miscellaneous

- chore(memory): merge three duplicate team memories into their survivors (#175) (2d2953fc)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.27 — 2026-09-08

### 🐛 Bug Fixes

- fix(tui): stop ctrl+o crashing the TUI with a React hook-order error (#168) (7f876cf5)
- fix(tui): stop a finished collapsed read group blinking forever (#167) (e11bc927)
- fix(test): stop two cross-file state leaks failing the full suite (#166) (28f76b6d)
- fix(tui): stop resetting the screen for rows already in scrollback (#163) (4bd0ec2c)

### 📦 Dependencies

- chore(deps): bump the dev-dependencies group with 2 updates (#161) (61777350)
- chore(deps): bump the production-dependencies group with 6 updates (#162) (d4a18bdc)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.26 — 2026-09-06

### 🐛 Bug Fixes

- fix(tui): stop full repaints duplicating the frame head in scrollback (#160) (50a946dc)
- fix(tui): stop a running container from crashing the tasks dialog (#159) (5473e354)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>
- <a href="https://github.com/caielealdev"><img src="https://github.com/caielealdev.png?size=40" width="20" height="20" alt="@caielealdev"></a> <a href="https://github.com/caielealdev">@caielealdev</a>


## v1.1.25 — 2026-09-04

### ✨ Features

- feat(tui): move /stats into the settings dialog as a tab (#154) (14867dc2)

### 🐛 Bug Fixes

- fix(test): gate the RSS bench ratio on the signed first-half slope (#158) (97952ad4)
- fix(tools): stop three false read-before-edit refusals (#157) (91027707)

### ⚡ Performance

- perf(cache): unify context relief into one usage-driven policy (#156) (17161fff)
- perf(cache): keep deferred tools in the prefix and name every context-relief mechanism (#155) (0300ee1d)

### 📚 Documentation

- docs(memory): record the unified context-relief A/B and its false re-reads column (27d82ed2)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.24 — 2026-09-02

### ✨ Features

- feat(tui): name updates and renames apart in the collapsed group (#153) (0e319b79)
- feat(tui): collapse consecutive rule loads into one line (#152) (702a0a62)
- feat(commands): add /import to bring config in from other coding agents (#151) (e86fb486)
- feat(commands): add /cd to move the session to another directory (#150) (35689029)
- feat(providers): add claude fable 5.1 and correct sonnet 5 pricing (#149) (dc5ea9a6)

### 📦 Dependencies

- chore(deps): bump the dev-dependencies group with 2 updates (#147) (10104dd5)
- chore(deps): bump the production-dependencies group with 10 updates (#148) (fad55fbc)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.23 — 2026-08-31

### ✨ Features

- feat(tui): add search and favorites to the model and provider pickers (#146) (c1cd427e)
- feat(containers): add the Container tool and a docker panel in the footer (#145) (355b545b)
- feat(bash-filter): match tools behind execution wrappers and path-prefixed binaries (#144) (2fa3be5c)
- feat(tui): add a status totals row under the task list (#143) (9d7f3e04)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.22 — 2026-08-28

### 🐛 Bug Fixes

- fix(tools): re-seed readFileState when a Read is served from cache (#142) (f602749d)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.21 — 2026-08-26

### ✨ Features

- feat(outline): surface nested members and drop phantom symbols (#141) (e051adcb)

### 🐛 Bug Fixes

- fix(outline): mask template interpolations, regexes and JSX contractions (#140) (dfe7f70a)
- fix(tui): drop the zero side from the collapsed group's +/− badge (#139) (5b8dbb30)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.20 — 2026-08-25

### ✨ Features

- feat(packaging): publish claudin-bin to the AUR (#134) (2e3d8dae)

### 🐛 Bug Fixes

- fix(bash-filter): route a trailing reducer across a command chain, and filter background task output (#138) (5eaa6f5f)

### 📦 Dependencies

- chore(deps): bump the production-dependencies group with 7 updates (#137) (8d6978f7)
- chore(deps): bump @​types/bun in the dev-dependencies group (#136) (c278a13b)

### 📚 Documentation

- docs(packaging): fix the AUR gate description left behind by AUR_PUBLISH (#135) (56e357cf)
- docs(memory): record the AUR packaging state and why it is blocked (969b298c)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.19 — 2026-08-23

### ✨ Features

- feat(bash-filter): claim docker compose and bun run, and the timeout execution prefix (#133) (da99d6c7)
- feat(bash-filter): route compound commands and cap unmatched output (#132) (233e4b46)

### 🐛 Bug Fixes

- fix(agent): strip inline thinking tags from the away summary (#131) (f88020df)
- fix(permissions): keep plan mode inside forks and across permission choices (#130) (2f930739)
- fix: stop tool calls stalling with no dialog on screen (#128) (cdc87dc4)

### ⚡ Performance

- perf(permissions): skip the auto-mode classifier for read-only Git calls (#126) (f070c59e)

### 📚 Documentation

- docs(memory): record the BashTool split and the false DCE-cliff constraint (1e5f7b88)
- docs(cache): research native prompt caching on xAI, Codex and OpenAI (#127) (d72d9301)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.18 — 2026-08-20

### ✨ Features

- feat(diff): drill from a Log commit file into its per-file diff (#123) (a1289e76)

### 🐛 Bug Fixes

- fix(bridge): connect remote control in repos the GitHub App cannot see (#125) (1e323448)
- fix(tui): keep wrapped ReportFindings lines under their marker (#122) (88f964b3)

### ♻️ Refactoring

- refactor(identity): rename the remaining Claude Code strings to Claudin (#121) (d6afd6e8)

### 🧪 Tests

- test(bench): census the Sonnet 5 no-op placeholder call and A/B a guard clause (#124) (eb9762f9)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>
- <a href="https://github.com/caielealdev"><img src="https://github.com/caielealdev.png?size=40" width="20" height="20" alt="@caielealdev"></a> <a href="https://github.com/caielealdev">@caielealdev</a>


## v1.1.17 — 2026-08-18

### ✨ Features

- feat(tui): fold the footer task panel into a one-line icon summary (#116) (b581ac5d)
- feat(permissions): add /auto-mode-setup to generate auto mode rules (#115) (aac61054)

### 🐛 Bug Fixes

- fix(bridge): retry remote control session creation before failing (#120) (81cc5487)

### ♻️ Refactoring

- refactor(agents): remove the built-in Explore subagent (#119) (10dc4d18)
- refactor(tui): drop the main row from the footer agent panel (#118) (d98c534d)

### 🧪 Tests

- test(providers): confirm the model-select is listening before Enter (#117) (4fcdd032)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.16 — 2026-08-18

### ✨ Features

- feat(tui): repaint the startup banner blue and unify its model name (#114) (86c8250a)
- feat(tui): wrap slash-command descriptions over two rows (#112) (86ba19b4)
- feat(rules): keep a navigation map claims true, and create one in every project (#111) (fbe934c1)

### 🐛 Bug Fixes

- fix(tui): drop the blank leading row from the startup banner (#113) (e4f8b018)

### 📦 Dependencies

- chore(deps): bump the dev-dependencies group with 2 updates (#109) (9cab6cbf)
- chore(deps): bump the production-dependencies group with 6 updates (#110) (f5d2e7a6)

### 📚 Documentation

- docs(memory): record the 2026-08-17 dependabot audit, no code changes needed (0f15cb89)
- docs(memory): rename two memories whose filenames contradicted their own bodies (5fe615e6)
- docs(repo-map): close the repo-map study, no index of any shape survives (#108) (069df04a)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.15 — 2026-08-16

### ✨ Features

- feat(explore): give the report an output contract, and a reading order to match (#105) (36ab72a2)
- feat(glob): teach Glob what find is reached for, and convert find with it (#104) (9e2e28c9)
- feat(bash-redirect): widen the redirect where the corpus says it pays (#103) (07039e7b)

### ⚡ Performance

- perf: cut a duplicate markdown lex per frame and fix the no-op GC hint (#107) (8a7e68ae)

### 📚 Documentation

- docs(rules): pin the commit and PR title format the release notes depend on (85b20727)
- docs(readme): offer the install script alongside the npm install (bff26498)

### 🧪 Tests

- test(bash): put the Bash validators under test, verified by mutation (#101) (a13cf36b)

### 🔧 Miscellaneous

- chore(funding): point a Sponsor button at the project's own tip jar (#106) (6f453b70)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.14 — 2026-08-16

### 🧪 Tests

- test(bash): put the Bash validators under test, verified by mutation (#101) (a13cf36b)

### 🔧 Miscellaneous

- Point a Sponsor button at the project's own tip jar. (#106) (e74cdead)
- Give the Explore report an output contract, and a reading order to match (#105) (b19be669)
- Teach Glob what find is reached for, and convert find with it (#104) (3d514739)
- Widen the Bash→tool redirect where the corpus says it pays (#103) (71f2e727)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.13 — 2026-08-16

### ✨ Features

- feat(bridge): turn Remote Control back on, credential-gated (cbfbed0a)
- feat(bash-redirect): translate BRE to ERE, add Glob -i, fold `cat F | grep` (#96) (bfb2e933)

### 🐛 Bug Fixes

- fix(bash-filter): a stripped `| tail -N` must keep the promise it makes (#98) (401db339)
- fix(build-redirect): stop refusing non-build targets like `make lint` (#97) (aa57c8a6)
- fix(read-gate): carry seen ranges across reads, re-read changed files in full (#95) (cc888d9b)
- fix(apply_patch): repair four unambiguous parse failures instead of rejecting the patch (#94) (4a0af3f9)
- fix(build): stop baselining test fixture strings as missing imports (#89) (7b620924)
- fix(typecheck): take tsc --noEmit to zero (#87) (7241b101)

### ♻️ Refactoring

- refactor(reorg): screaming architecture — retire the seven catch-all directories (#93) (cf0a5bbb)
- refactor(read): split FileReadTool.ts into sibling modules (#92) (7e2c7c76)
- refactor(outline): split scanSymbols.ts into a package (#91) (885a3d1e)
- refactor: move the subsystems out of src/utils into their own domains (#88) (d5220e1c)

### 📚 Documentation

- docs(memory): cite the /create skill by commit — its (#98) is the retired remote's numbering, not GitHub's (8a437b37)
- docs(rules): add code-design rule — read before you edit, SOLID/Clean Code as this tree spells them (34894400)

### 🔧 Miscellaneous

- chore(scripts): give scripts/ a shape, and fix the release lane it was hiding (#100) (6af3126f)
- Remove upstream identity from wire, bundle, help and env vars (#99) (b8631a81)
- chore(license): make LICENSE a plain MIT file (0c37342e)
- chore(ide): drop the bundled VS Code extension and its build wiring (#90) (fcbcbc11)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.12 — 2026-08-13

### ✨ Features

- feat(read-gate): a range read no longer authorizes a write outside it (#86) (853dcf9)
- feat(search+read): honest empty results, and one encoding label that reaches all three tools (#84) (736048a)
- feat(prompt): sub-agent authority/report guards + a prompt dump that matches the build (#81) (2bdc1c8)
- feat(tui): fold file writes into the collapsed read/search group (#79) (73b9d0e)
- feat(prompt): runtime killswitches for the work-contract and anti-narration steering, plus the A/B that measures them (#77) (3c1e05d)

### 🐛 Bug Fixes

- fix(outline): emit object-literal members, not just class methods (#85) (88369f5)
- fix(glob): rank matches newest-first and page past the 100-path cap (#82) (7396ff0)
- fix(apply-patch): treat @​@​ as a search cursor, and say where a hunk diverges (#80) (9fdfb66)
- fix(git-tool): redirect git reads whose operators live inside quotes (#78) (92d2437)

### 🧪 Tests

- test(profile): a graded claudin-vs-claude A/B on one search-edit-build task (#83) (a3acb20)
- test(profile): A/B the lean tool-prompt tier that #82 deferred (#76) (0724ed5)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.11 — 2026-08-11

### ✨ Features

- feat(git-tool): run gh watch commands with a live elapsed clock (#74) (b8b75c1)
- feat(prompt): show session and git diff totals on the input top rule (#71) (457b8c2)
- feat(bash): fold a trailing head/sed into the Grep the redirect suggests (#66) (d7308e6)

### 🐛 Bug Fixes

- fix(runtests): stop refusing the raw-output escalation after a RunTests run (#75) (c1b349c)
- fix(tui): make /diff and /explorer scrollable outside fullscreen (#72) (121c02e)
- fix(git-tool): stop refusing a commit message for the punctuation in its prose (#70) (aae42b2)
- fix(read): point the auto-outline pivot footer at view='full' instead of a no-op (#69) (9b2ee92)
- fix(read): stop the auto-outline pivot from claiming a read cap it never hit (#68) (71893cd)

### 📦 Dependencies

- chore(deps): bump the production-dependencies group with 3 updates (#73) (6e36a7c)

### 📚 Documentation

- docs(memory): record the 2026-08-10 dependabot audit (0d38198)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>


## v1.1.10 — 2026-08-08

### ✨ Features

- feat(spinner): replace the orbit-then-brand-C cycle with a dense braille orb (#63) (fb38624)
- feat(prompt): let bash mode read from the prompt frame instead of a footer hint (#62) (fafc169)
- feat(git-tool): take a multi-line message, and make `full: true` mean whole (#60) (74a8cef)

### 🐛 Bug Fixes

- fix(build): report a verdict, and stop dropping the duration on the way to the TUI (#65) (fec479f)
- fix(theme): follow the terminal palette for Tokyo Night's stalled spinner (#64) (fadaa01)
- fix(theme): take Tokyo Night brand orange from the dark-ansi theme (f2fb7fb)
- fix(theme): align Tokyo Night brand orange and stalled spinner with the other themes (#61) (e692f16)

### 📚 Documentation

- docs(memory): date the typecheck snapshots and fix the stale claims (4abb1b7)

### 👥 Contributors

- <a href="https://github.com/andersonviudes"><img src="https://github.com/andersonviudes.png?size=40" width="20" height="20" alt="@andersonviudes"></a> <a href="https://github.com/andersonviudes">@andersonviudes</a>

