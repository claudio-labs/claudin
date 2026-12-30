---
name: claudiolabs-docs-site
description: claudiolabs.ai is built from the sibling repo claudin-site; link absolute, extensionless URLs
type: reference
verified: 2026-12-30
---

**Doc:** The public site/docs for Claudin is **https://claudiolabs.ai/** and its source is **not tracked in this repo**. It lives in the sibling repo **claudio-labs/claudin-site** (checked out at `~/projects/claudin-site`): hand-written static HTML under `site/`, deployed to Cloudflare Pages by `.github/workflows/deploy.yml` on every push to its `main`.

**Covers:** consequences (hit on 2026-07-29):
- The README title used `<img src="site/img/icon.png">`, which 404s on `raw.githubusercontent.com`, so the header image rendered broken on GitHub. Use the hosted asset `https://www.claudiolabs.ai/img/icon.png` instead. Any other `site/...` relative reference in repo docs is equally dead.
- The server **strips `.html`**: `…/docs/agents.html` 308s to `…/docs/agents`. Link the extensionless form so links don't redirect.
- `www` and apex both serve 200; `sitemap.xml` lists the canonical apex form.

**The agent-facing copy (since 2026-09-27, claudin-site#1):** at deploy time, `scripts/build-llms.js` writes `/llms.txt` (grouped like the docs sidebar) and a `.md` mirror of every sidebar page (`/docs/<page>.md`, `/install.md`, …). `CHANGELOG.md` is published as `/changelog.md`. These files are gitignored in that repo, and all of them are served as `text/markdown`. The `claudin-guide` agent (`src/tools/AgentTool/built-in/claudeCodeGuideAgent.ts`) starts from `llms.txt`, and `claudiolabs.ai` is in WebFetch's `PREAPPROVED_HOSTS`. That combination is what makes WebFetch return the pages verbatim instead of summarizing them. It also keeps the guide from being denied under its `dontAsk` mode.

**The curl installer** (`curl -fsSL https://claudiolabs.ai/install.sh | sh`) is claudin-site's `site/install.sh`. Since 2026-12-07 it reads the Node floor from the published `engines.node` (fallback `22.19.0`; it said 20 for months while the package needed 22.19) and installs the latest Node with nvm. That nvm path needs `| bash`: on Debian/Ubuntu `sh` is dash, which nvm's installer refuses, so until then it never worked there. Its macOS branches (Rosetta → `npm -g --cpu=arm64`, creating `~/.zshrc` so nvm persists, a root-owned `/usr/local` prefix → nvm instead of sudo) were never run on a Mac; the Linux paths were tested in containers. The site pages state the floor too ("Node.js 22.19+" in `install.html`, `index.html`, `migrate-from-claude-code.html`) — bump them with `engines`.

**Start here when:** linking or documenting anything the site covers:
- For the page inventory, fetch `https://claudiolabs.ai/llms.txt`; don't keep a list here.
- To document a feature, add a page to claudin-site's sidebar. The generator picks it up with no other change.
- Stale site docs now become stale guide answers, so fix a wrong page on the site, not in the guide's prompt.
- In the README, link the site page instead of re-describing the feature. The README's Features list was deleted on 2026-07-29 because it drifted. Curl the URL for a 200 before committing.
- Watch `/changelog.md`: it was 79 KB on 2026-09-27. Above WebFetch's `MAX_MARKDOWN_LENGTH` (100k chars), it stops coming back raw and gets truncated and summarized instead.

**Kept in sync by:** none recorded.
