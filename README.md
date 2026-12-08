
<h1 align="center"><img src="https://www.claudiolabs.ai/img/icon.png" alt="" width="34" align="texttop" /> Claudin</h1>

<p align="center">
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22.19+-339933?style=flat-square&logo=node.js&logoColor=white" />
  <a href="https://github.com/claudio-labs/claudin/actions/workflows/pr-checks.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/claudio-labs/claudin/pr-checks.yml?branch=main&style=flat-square&label=CI" /></a>
  <img alt="release" src="https://img.shields.io/npm/v/@claudiolabs/claudin?style=flat-square&label=release&color=CB3837" />
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-see%20LICENSE-2563eb?style=flat-square" /></a>
  <a href="https://github.com/claudio-labs/claudin/issues"><img alt="Issues" src="https://img.shields.io/github/issues/claudio-labs/claudin?style=flat-square&color=f59e0b" /></a>
  <a href="https://github.com/claudio-labs/claudin/pulls"><img alt="Pull requests" src="https://img.shields.io/github/issues-pr/claudio-labs/claudin?style=flat-square&color=8b5cf6" /></a>
  <a href="SECURITY.md"><img alt="Security policy" src="https://img.shields.io/badge/security-policy-0ea5e9?style=flat-square" /></a>
</p>

**One coding agent CLI. Any LLM.**

Claudin brings a terminal-first agentic workflow — bash, file tools, grep, glob, agents, MCP, slash commands, streaming — to any model provider. Switch between OpenAI, Gemini, DeepSeek, Ollama, Mistral, GitHub Copilot, Bedrock, Vertex, and 200+ OpenAI-compatible endpoints without changing your workflow.

---

## Install

Install the native binary for your platform:

```bash
curl -fsSL https://claudiolabs.ai/install.sh | sh
```

Or install through npm (needs Node.js 22.19+):

```bash
npm install -g @claudiolabs/claudin@latest
```

On Arch Linux (and Omarchy), there is a pacman package. It installs the same
release binary — nothing is compiled from source:

```bash
git clone https://github.com/claudio-labs/claudin
cd claudin/packaging/aur/claudin-bin && makepkg -si
```

It is **not on the AUR yet** — new AUR account registration has been closed
since June 2026 — so `pacman -Syu` will not update it. Re-run `makepkg -si`
after a release, or stay on npm until `claudin-bin` is published.

If you already have Claudin from npm or Bun, remove it first so the two do not
fight over `$PATH`: `npm rm -g @claudiolabs/claudin`.

## Documentation

Full documentation lives at **[claudiolabs.ai/docs](https://www.claudiolabs.ai/docs/)**.

- [Install](https://www.claudiolabs.ai/install) — platform binaries, the Node fallback, and first run.
- [Providers](https://www.claudiolabs.ai/providers) — every preset, OAuth vs. API key, local endpoints.
- [Migrating from Claude Code](https://www.claudiolabs.ai/migrate-from-claude-code) — what carries over and what changes.
- [Configuration](https://www.claudiolabs.ai/docs/configuration) — settings, permissions, and interface options.
- [Agents](https://www.claudiolabs.ai/docs/agents) and [workflows](https://www.claudiolabs.ai/docs/workflows) — sub-agents, isolated worktrees, and the self-hosted background agent.
- [Skills](https://www.claudiolabs.ai/docs/skills), [plugins](https://www.claudiolabs.ai/docs/plugins), [MCP](https://www.claudiolabs.ai/docs/mcp), and [hooks](https://www.claudiolabs.ai/docs/hooks) — extend the agent.
- [Automation](https://www.claudiolabs.ai/docs/automation) — headless `claudin -p` for pipes and CI.
- [Cache policy](https://www.claudiolabs.ai/docs/cache-policy) and the [bash output filter](https://www.claudiolabs.ai/docs/bash-output-filter) — the token and cost behavior that ships on by default.

In this repository: [docs/playbook.md](docs/playbook.md) — a day-to-day guide to
running Claudin against a local model with Ollama.

Run `/help` inside the app for the full command list.

## Build from Source

```bash
bun install && bun run build && node dist/cli.mjs
```

### Dev binary (`claudindev`)

Local checkouts only produce a dev binary — the stable release is never
built locally, it comes from npm. To work with both:

```bash
npm install -g @claudiolabs/claudin@latest   # stable release → `claudin`
bun run link:dev                              # local build    → `claudindev`
```

`link:dev` symlinks `<repo>/bin/claudin` as `claudindev` in `~/.bun/bin` or
`~/.local/bin`, so `claudin` stays pinned to the published release while
`claudindev` picks up every `bun run build` from your checkout.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the build system, feature flags, and pre-PR checks.

## Screenshot

Launching Claudin shows the active provider, model, and effort in the banner and in
the footer, so you can tell at a glance which build and profile you are on:

![The Claudin welcome banner and footer, showing provider, model, effort, working directory, and git branch](docs/img/claudin-welcome.png)

## Sponsor

Claudin is independent and free, and stays that way. If it saves you time, you
can tip the project over Lightning at
[claudiolabs.ai/sponsor](https://www.claudiolabs.ai/sponsor) — entirely
optional, and it unlocks nothing.

## License

Claudin's own code is released under the MIT License. The repository also contains code derived from Anthropic's Claude Code, which is proprietary to Anthropic and not covered by that license, and code from OpenClaude under its MIT notice. See [LICENSE](LICENSE) for which terms apply to what. Claudin is an independent project and is not affiliated with or endorsed by any model provider.
