---
name: token-savers-outside-evidence-2027-01
description: "Outside tests of token savers, 2026: most output compressors raise the bill; what paid, with links"
type: reference
expires: 2027-07-01
---

Gathered on 2027-01-01 for the question "what do people use to save tokens in a coding CLI". The short answer: cutting tool
output is a poor predictor of a lower bill, because the model asks again. Doing fewer steps, a cheaper model for part of the
work, and fewer tools loaded have the better evidence.

**Opened and checked at the source:**
- https://arxiv.org/html/2607.12161v5, 103 paired tasks on Claude Code: Headroom v0.27.0 +48.4% cost; RTK v0.44.1 −2.7%
  (−5.6 to −0.1); an RTK variant that cut 38.4% of the tool tokens cost 6.8% MORE.
- https://github.blog/ai-and-ml/github-copilot/how-we-make-ai-coding-more-cost-efficient-without-sacrificing-task-quality/
  (2026-09-02), Copilot CLI, online A/Bs. Shipped: no line numbers in file views (−5% offline, −3% a day), the result inside a
  background notice (−2.3%), half the sub-agent tool's prompt (−2.9% per active hour, after the first cut made agents run one
  by one). Dropped: `git diff` compression, and RTK, which raised cost in their harness.
- https://github.com/JetBrains/benjamin-plus-skill: five habits injected at session start, −10 to −18% median cost on 80 task
  pairs and −4.4% on 675 Java ones, by its own authors. As a skill the agent has to find it saved nothing (−0.5%).
- https://stet.sh/blog/gpt-56-token-saving-modes, 10 tasks run twice: context-mode +72% and +33%; a cheaper model at a higher
  effort −49% both times, with slightly worse reviews.
- https://code.claude.com/docs/en/model-config: `auto` compacts near 367k on 1M models; the settings reference has
  `idleCompaction`. https://github.com/anomalyco/opencode/releases/tag/v2.6.0 follows it.

**Only reported by a research agent, not opened:** Serena +5 to +34%; CodeGraph and Graphify near zero; Droid 1.0 −15% on
Opus 5.5 with tools called from code; Devin Fusion −31 to −39% with a lead and a sidekick, each with its cache; Claude Code
retiring its advisor on 2027-01-05 and moving Explore off Haiku in 2.1.198; Amp going back from handoff to compaction.

**How to apply:** when someone proposes one of these tools or its mechanism, start from the cost per finished task here, not
from the tokens its README says it saves. What Claudin itself measured is in
[[census-2027-01-01-context-blocks-and-levers]].
