// The languages whose imports a declaration move rewrites. A language
// missing here still moves its code; the result lists who uses it.

import type { DeclarationAdapter } from 'src/tools/RefactorTool/declarations/types.js'

export const DECLARATION_ADAPTERS: readonly DeclarationAdapter[] = []
