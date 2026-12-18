---
name: kitty-graphics-probe-and-terminal-animation
description: Inline images need the terminal to answer the Kitty probe (WezTerm out); the terminal animates
type: project
scope: inline images, banner robot (terminal/ink, terminal/image, terminal/logo)
impact: functional
paths:
  - "src/terminal/ink/terminalProbe.ts"
  - "src/terminal/ink/terminal.ts"
  - "src/terminal/image/InlineImage.tsx"
  - "src/terminal/logo/bannerRobot.ts"
---

**Decision:** inline images draw only when the terminal answers the Kitty graphics query
(`terminalProbe.ts`, sent once at startup behind the XTVERSION DA1) and either echoes `U=1` or
is kitty or Ghostty. Animation (GIF frames, the banner robot's loops) is sent with `a=f` + `a=a`
and played by the terminal.

**Why:**
- The name allowlist let WezTerm in. WezTerm answers the graphics query but cannot draw Unicode
  placeholders (wezterm#986), so it showed a grid of U+10EEEE. Konsole is in the same position.
- Ghostty 1.4.0 answered `i=31;OK` to the query, `EINVAL` to the `e=T,U=1` echo (ghostty#14843)
  and to `e=f`/`e=a`, and a 10×21 px cell. That is why identity stays in the rule, and why frames
  go to every placeholder terminal (one that cannot animate shows the first frame).
- A spike on the user's Ghostty 1.4.0 showed placeholder cells playing an animation by
  themselves, in the scrollback too, so nothing on our side repaints.

**What changes for a teammate:**
- Don't add a terminal by name. It has to answer the probe.
- Don't animate pixels with a timer and re-renders. Send frames once and let the terminal loop
  them.
- Never delete the banner robot's image. It keeps playing in the scrollback, and its naps re-send
  a loop under the same id, which swaps every copy.

**Rejected:**
- **Detection by the `a=q` reply alone:** WezTerm and Konsole pass it.
- **A text-frame robot on non-Kitty terminals:** the banner is frame row 0, and repainting it
  risks a full reset when it leaves the viewport. The user kept the static text robot there.
- **The Kitty keyboard protocol by probe, in the same round:** it carries a different risk
  (typing stops on some terminals). Left for its own PR.

**Evidence:** PR #414 (`feat/kitty-graphics-probe`), plan `.claudin/plans/moonlit-dreaming-kay.md`.
Break-probe specs `kittyGraphicsProbe.json` (30), `reducedMotion.json` (12),
`kittyInlineImageCover.json`, `terminalDetectionCover.json`, `animationsCover.json`, all red.
