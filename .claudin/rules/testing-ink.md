---
paths:
  - "**/*.test.tsx"
---
# Testing — Ink/React component tests (split from testing.md)

## Mocking — Boundary Only

### Ink/React components load under `bun test`

They used not to: a chain reaching `src/terminal/ink.js` died on
`Cannot find module '@growthbook/growthbook'`, a package that existed only as a
build-time stub. Nothing imports it any more, and components are rendered in
tests through `renderToString` (`src/terminal/render/staticRender.tsx`) —
`src/agent/ui/messages/CollapsedReadSearchContent.test.tsx` is a worked example.
Pure logic (tree building, parsing, formatting, selection math) still tests
more cheaply in its own module re-exported from the `.tsx` (e.g.
`src/vcs/diff/ui/fileTree.ts` split out of `DiffFileList.tsx`).

