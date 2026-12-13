import { describe, expect, test } from 'bun:test'

import { fakeMove, ROOT } from 'src/tools/RefactorTool/references/__testutils__/moveContext.js'
import { jvmAdapter } from 'src/tools/RefactorTool/references/names/jvm.js'
import type { CandidateFile, FileReferences } from 'src/tools/RefactorTool/references/types.js'

const J = 'src/main/java/com/acme'

/** Every edit an adapter returns must splice where it says, and none may overlap. */
function expectWellFormed(file: CandidateFile, refs: FileReferences): void {
  let end = -1
  for (const edit of [...refs.edits].sort((a, b) => a.offset - b.offset || a.before.length - b.before.length)) {
    expect(edit.file).toBe(file.absPath)
    expect(file.source.slice(edit.offset, edit.offset + edit.before.length)).toBe(edit.before)
    expect(edit.offset).toBeGreaterThanOrEqual(end)
    if (edit.before === '') expect(edit.offset === 0 || file.source[edit.offset - 1] === '\n').toBe(true)
    end = edit.offset + edit.before.length
  }
}

function run(move: ReturnType<typeof fakeMove>, rel: string): { refs: FileReferences; text: string } {
  const file = move.candidate(rel)
  expect(jvmAdapter.appliesTo(file)).toBe(true)
  const refs = jvmAdapter.references(file, move.ctx)
  expectWellFormed(file, refs)
  return { refs, text: move.rewritten(rel, refs) }
}

describe('jvmAdapter: a Java class moved to another package', () => {
  const tree = {
    [`${J}/util/Strings.java`]: `package com.acme.util;

import java.util.List;

/** See com.acme.util.Strings#trim. */
public class Strings {
  private final Joiner joiner = new Joiner();
  public static String trim(String s) { return s.trim(); }
}
`,
    [`${J}/util/Joiner.java`]: `package com.acme.util;

public class Joiner {}
`,
    [`${J}/util/Padding.java`]: `package com.acme.util;

public class Padding {
  String pad(String s) { return Strings.trim(s); }
}
`,
    [`${J}/app/App.java`]: `package com.acme.app;

import com.acme.util.Strings;
import static com.acme.util.Strings.trim;

public class App {
  // trims through com.acme.util.Strings
  Object a = com.acme.util.Strings.trim(" x ");
  Class<?> c = Class.forName("com.acme.util.Strings");
}
`,
    [`${J}/web/Web.java`]: `package com.acme.web;

import com.acme.util.*;

public class Web {
  Joiner joiner;
  Strings strings;
}
`,
    'src/main/resources/beans.xml': `<bean id="strings" class="com.acme.util.Strings"/>
`,
  }
  const move = fakeMove(tree, [[`${J}/util/Strings.java`, `${J}/text/Strings.java`]])

  test('searchTerms name the moved type and its old package', () => {
    expect(jvmAdapter.searchTerms(move.ctx).sort()).toEqual(['Strings', 'com.acme.util'])
  })

  test('the moved file gets its new package and imports the old sibling it used bare', () => {
    const { refs, text } = run(move, `${J}/util/Strings.java`)
    expect(text).toBe(`package com.acme.text;

import java.util.List;
import com.acme.util.Joiner;

/** See com.acme.text.Strings#trim. */
public class Strings {
  private final Joiner joiner = new Joiner();
  public static String trim(String s) { return s.trim(); }
}
`)
    expect(refs.edits.find(edit => edit.kind === 'declaration')).toMatchObject({ before: 'com.acme.util', after: 'com.acme.text' })
    expect(refs.skipped).toEqual([])
  })

  test('imports, a static import, a qualified name in code, a string and a comment are rewritten', () => {
    const { refs, text } = run(move, `${J}/app/App.java`)
    expect(text).toBe(`package com.acme.app;

import com.acme.text.Strings;
import static com.acme.text.Strings.trim;

public class App {
  // trims through com.acme.text.Strings
  Object a = com.acme.text.Strings.trim(" x ");
  Class<?> c = Class.forName("com.acme.text.Strings");
}
`)
    expect(refs.edits.map(edit => edit.kind)).toEqual(['import', 'import', 'mention', 'import', 'path'])
    // `reexport` keeps a reference pointing at a shim when every file it follows got one.
    for (const edit of refs.edits) expect(edit.targets).toEqual([`${ROOT}/${J}/util/Strings.java`])
  })

  test('a class of the old package that used it bare gets an import', () => {
    const { text } = run(move, `${J}/util/Padding.java`)
    expect(text).toBe(`package com.acme.util;

import com.acme.text.Strings;

public class Padding {
  String pad(String s) { return Strings.trim(s); }
}
`)
  })

  test('a wildcard importer of the old package gets an explicit import for the moved type only', () => {
    const { text } = run(move, `${J}/web/Web.java`)
    expect(text).toContain('import com.acme.util.*;\nimport com.acme.text.Strings;\n')
    expect(text).not.toContain('com.acme.text.Joiner')
  })

  test('a class name in Spring XML is rewritten as a mention', () => {
    const { refs, text } = run(move, 'src/main/resources/beans.xml')
    expect(text).toBe('<bean id="strings" class="com.acme.text.Strings"/>\n')
    expect(refs.edits[0]!.kind).toBe('mention')
  })

  test('a sibling that does not use the moved type is left alone', () => {
    const { refs } = run(move, `${J}/util/Joiner.java`)
    expect(refs).toEqual({ edits: [], skipped: [] })
  })
})

describe('jvmAdapter: Kotlin', () => {
  const K = 'src/main/kotlin/com/acme'
  const move = fakeMove(
    {
      [`${K}/model/User.kt`]: `package com.acme.model

data class User(val id: Int)

fun newUser(id: Int) = User(id)
`,
      [`${K}/api/Api.kt`]: `package com.acme.api

import com.acme.model.User as Account
import com.acme.model.newUser

fun load(): Account = newUser(1)
`,
      [`${K}/model/Repo.kt`]: `package com.acme.model

class Repo {
    fun find(): User = newUser(2)
}
`,
    },
    [[`${K}/model/User.kt`, `${K}/domain/User.kt`]],
  )

  test('an aliased import and a top-level function import keep their form, with no semicolons', () => {
    expect(run(move, `${K}/api/Api.kt`).text).toBe(`package com.acme.api

import com.acme.domain.User as Account
import com.acme.domain.newUser

fun load(): Account = newUser(1)
`)
  })

  test('the package clause has no semicolon, and a same-package user imports both names', () => {
    expect(run(move, `${K}/model/User.kt`).text).toStartWith('package com.acme.domain\n')
    expect(run(move, `${K}/model/Repo.kt`).text).toBe(`package com.acme.model

import com.acme.domain.User
import com.acme.domain.newUser

class Repo {
    fun find(): User = newUser(2)
}
`)
  })
})

describe('jvmAdapter: a package directory moved', () => {
  const move = fakeMove(
    {
      [`${J}/util/Strings.java`]: 'package com.acme.util;\n\npublic class Strings {\n  Joiner joiner;\n}\n',
      [`${J}/util/Joiner.java`]: 'package com.acme.util;\n\npublic class Joiner {}\n',
      [`${J}/app/App.java`]: `package com.acme.app;

import com.acme.util.Strings;
import com.acme.util.*;

@ComponentScan("com.acme.util")
public class App {}
`,
    },
    [
      [`${J}/util/Strings.java`, `${J}/common/Strings.java`],
      [`${J}/util/Joiner.java`, `${J}/common/Joiner.java`],
    ],
    [[`${J}/util`, `${J}/common`]],
  )

  test('every moved file gets the new package, and siblings that moved together need no import', () => {
    expect(run(move, `${J}/util/Strings.java`).text).toBe('package com.acme.common;\n\npublic class Strings {\n  Joiner joiner;\n}\n')
    expect(run(move, `${J}/util/Joiner.java`).text).toBe('package com.acme.common;\n\npublic class Joiner {}\n')
  })

  test('the package prefix is rewritten in imports, a wildcard and a string', () => {
    expect(run(move, `${J}/app/App.java`).text).toBe(`package com.acme.app;

import com.acme.common.Strings;
import com.acme.common.*;

@ComponentScan("com.acme.common")
public class App {}
`)
  })
})

describe('jvmAdapter: refusals', () => {
  test('a destination outside the source root is skipped with no edits anywhere', () => {
    const move = fakeMove(
      {
        [`${J}/util/Strings.java`]: 'package com.acme.util;\n\npublic class Strings {}\n',
        [`${J}/app/App.java`]: 'package com.acme.app;\n\nimport com.acme.util.Strings;\n',
      },
      [[`${J}/util/Strings.java`, 'scripts/Strings.java']],
    )
    expect(jvmAdapter.searchTerms(move.ctx)).toEqual([])
    const own = run(move, `${J}/util/Strings.java`).refs
    expect(own.edits).toEqual([])
    expect(own.skipped).toEqual([
      {
        file: `${ROOT}/${J}/util/Strings.java`,
        offset: 'package '.length,
        text: 'com.acme.util',
        reason: 'the destination scripts is outside the source root src/main/java, so it has no package',
      },
    ])
    expect(run(move, `${J}/app/App.java`).refs).toEqual({ edits: [], skipped: [] })
  })

  test('a package that does not match its directory is skipped', () => {
    const move = fakeMove(
      { 'src/Strings.java': 'package com.acme.util;\n\npublic class Strings {}\n' },
      [['src/Strings.java', 'src/other/Strings.java']],
    )
    expect(run(move, 'src/Strings.java').refs.skipped[0]!.reason).toContain('does not match its directory src')
  })

  test('a Java file renamed while it moves is skipped: its public class is named after it', () => {
    const move = fakeMove(
      { [`${J}/util/Strings.java`]: 'package com.acme.util;\n\npublic class Strings {}\n' },
      [[`${J}/util/Strings.java`, `${J}/text/Text.java`]],
    )
    expect(run(move, `${J}/util/Strings.java`).refs.skipped[0]!.reason).toContain('move Strings under its own name')
  })

  test('a package-private sibling the moved class used is reported, not imported', () => {
    const move = fakeMove(
      {
        [`${J}/util/Strings.java`]: 'package com.acme.util;\n\npublic class Strings {\n  Hidden hidden;\n}\n',
        [`${J}/util/Hidden.java`]: 'package com.acme.util;\n\nclass Hidden {}\n',
      },
      [[`${J}/util/Strings.java`, `${J}/text/Strings.java`]],
    )
    const { refs, text } = run(move, `${J}/util/Strings.java`)
    expect(text).not.toContain('import com.acme.util.Hidden')
    expect(refs.skipped).toMatchObject([{ text: 'Hidden', reason: expect.stringContaining('not public in com.acme.util') }])
  })
})

describe('jvmAdapter: Scala selector groups', () => {
  test('a moved selector leaves the group for an import of its new package', () => {
    const S = 'src/main/scala/com/acme'
    const move = fakeMove(
      {
        [`${S}/util/Strings.scala`]: 'package com.acme.util\n\nobject Strings\n',
        [`${S}/app/App.scala`]: 'package com.acme.app\n\nimport com.acme.util.{Joiner, Strings => S}\n\nobject App\n',
      },
      [[`${S}/util/Strings.scala`, `${S}/text/Strings.scala`]],
    )
    expect(run(move, `${S}/app/App.scala`).text).toBe(
      'package com.acme.app\n\nimport com.acme.util.Joiner\nimport com.acme.text.{Strings => S}\n\nobject App\n',
    )
  })
})

describe('jvmAdapter: nothing to do', () => {
  test('no JVM file moved: no search terms, no edits', () => {
    const move = fakeMove(
      { 'src/a.ts': 'export {}\n', [`${J}/app/App.java`]: 'package com.acme.app;\n\npublic class App {}\n' },
      [['src/a.ts', 'src/b.ts']],
    )
    expect(jvmAdapter.searchTerms(move.ctx)).toEqual([])
    expect(run(move, `${J}/app/App.java`).refs).toEqual({ edits: [], skipped: [] })
  })

  test('a file in no JVM or class-naming language is not read', () => {
    const move = fakeMove({ 'README.md': 'com.acme.util.Strings\n' }, [])
    expect(jvmAdapter.appliesTo(move.candidate('README.md'))).toBe(false)
  })
})
