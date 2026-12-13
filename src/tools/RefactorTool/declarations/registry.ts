// The languages whose imports a declaration move rewrites. A language
// missing here still moves its code; the result lists who uses it.

import type { DeclarationAdapter } from 'src/tools/RefactorTool/declarations/types.js'
import { goDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/go.js'
import { kotlinDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/kotlin.js'
import { phpDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/php.js'
import { pythonDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/python.js'
import { rustDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/rust.js'
import { typescriptDeclarationAdapter } from 'src/tools/RefactorTool/declarations/adapters/typescript.js'

export const DECLARATION_ADAPTERS: readonly DeclarationAdapter[] = [
  typescriptDeclarationAdapter,
  pythonDeclarationAdapter,
  rustDeclarationAdapter,
  goDeclarationAdapter,
  kotlinDeclarationAdapter,
  phpDeclarationAdapter,
]
