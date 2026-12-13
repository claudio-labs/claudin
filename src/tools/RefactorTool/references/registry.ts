// Every resolver a file move asks: the path resolver for every text file, and
// one name adapter per language that names modules by something derived from
// the path. A language is added by appending its adapter here.

import type { Resolvers } from 'src/tools/RefactorTool/references/index.js'
import { jvmAdapter } from 'src/tools/RefactorTool/references/names/jvm.js'
import { phpAdapter } from 'src/tools/RefactorTool/references/names/php.js'
import { pythonAdapter } from 'src/tools/RefactorTool/references/names/python.js'
import { rustAdapter } from 'src/tools/RefactorTool/references/names/rust.js'
import { pathReferences, pathSearchTerms } from 'src/tools/RefactorTool/references/paths.js'

export const DEFAULT_RESOLVERS: Resolvers = {
  path: { searchTerms: pathSearchTerms, references: pathReferences },
  names: [rustAdapter, pythonAdapter, jvmAdapter, phpAdapter],
}
