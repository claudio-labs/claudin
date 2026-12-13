// Shell: a stub at the old path sources the new file from the stub's own
// directory (`BASH_SOURCE`), so it reaches it whatever directory the sourcing
// script runs in. Bash only: POSIX sh has no way to name the sourced file.

import { relativeFromStub } from 'src/tools/RefactorTool/move/shims/relative.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const BASH_RE = /\.(?:sh|bash)$/

export const shellShim: ShimRow = {
  id: 'shell',

  appliesTo(path: string): boolean {
    return BASH_RE.test(path)
  },

  shim({ move }) {
    return {
      content: `source "$(dirname "\${BASH_SOURCE[0]}")/${relativeFromStub(move.from, move.to)}"\n`,
      says: 'sources',
    }
  },
}
