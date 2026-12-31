---
name: side-margin-measured-too-wide
description: "Verbose Grep output loses its last line: the layout measures a marginLeft box without taking the margin off"
type: project
paths:
  - "src/tools/GrepTool/UI.tsx"
  - "src/native-ts/yoga-layout/index.ts"
---

**Symptom:** with verbose on, the last line of a long Grep output turns blank once another message arrives. On the
first draw it is there, with no blank line under it.

**Where:** the layout port, `src/native-ts/yoga-layout/index.ts`. The height of a box with `marginLeft` is measured
at the width it would have without the margin. A line that wraps only at the narrower width then takes a row the
layout never gave it: the row lands on whatever comes next, and the next frame paints over it.
`SearchResultSummary` in `src/tools/GrepTool/UI.tsx` puts the content in `<Box marginLeft={4}>` inside
`MessageResponse`, so at 110 columns it is measured at 106 and drawn at 102. `paddingLeft={4}` measures right.

**Repro:** `renderToString` of this at 110 columns gives 3 rows, the last one `END     last`:

```tsx
<Box flexDirection="column" width={110}>
  <Box flexDirection="row">
    <Box flexShrink={0} width={4} />
    <Box flexShrink={1} flexGrow={1} flexDirection="column"><Box marginLeft={4}><Text>{`${'x'.repeat(103)}\nlast`}</Text></Box></Box>
  </Box>
  <Text>END</Text>
</Box>
```

In the app: verbose, a Grep with `output_mode: content`, one line of 103 to 106 or 205 to 212 characters. Bash output
is right at every length from 60 to 240.

**Status:** open, 2026-12-31. Seen in 2 of 24 real sessions, and the same before the rendering round
([[long-conversation-rendering]]).

**Why not fixed:** older than that round and outside it. Padding in place of the margin fixes Grep alone; a fix in the
layout changes the height of every box with a side margin, so it needs its own comparison with `main`.
