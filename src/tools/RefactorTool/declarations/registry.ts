// The languages whose imports a declaration move rewrites. A language
// missing here still moves its code; the result lists who uses it.

import type { DeclarationAdapter } from 'src/tools/RefactorTool/declarations/types.js'
import { goDeclarationAdapter } from 'src/tools/RefactorTool/references/symbols/go.js'
import { kotlinDeclarationAdapter } from 'src/tools/RefactorTool/references/symbols/kotlin.js'
import { phpDeclarationAdapter } from 'src/tools/RefactorTool/references/symbols/php.js'
import { pythonDeclarationAdapter } from 'src/tools/RefactorTool/references/symbols/python.js'
import { rustDeclarationAdapter } from 'src/tools/RefactorTool/references/symbols/rust.js'
import { typescriptAdapter } from 'src/tools/RefactorTool/references/symbols/typescript.js'

export const DECLARATION_ADAPTERS: readonly DeclarationAdapter[] = [
  typescriptAdapter,
  pythonDeclarationAdapter,
  rustDeclarationAdapter,
  goDeclarationAdapter,
  kotlinDeclarationAdapter,
  phpDeclarationAdapter,
]
