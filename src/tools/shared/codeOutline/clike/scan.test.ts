import { describe, expect, test } from 'bun:test'

import { scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'

describe('scanSymbols — Go', () => {
  test('a nested no-body type decl is clamped to its enclosing block', () => {
    const src = [
      'func outer() {',
      '\ttype localID int',
      '}',
      '',
      'func next() {',
      '\treturn',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'go')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    // Pre-spec scanner leaked localID's endLine past outer's `}` (line 4).
    expect(byName.localID).toMatchObject({ startLine: 2, endLine: 2 })
    expect(byName.outer).toMatchObject({ startLine: 1, endLine: 3 })
  })

  test('func, method with a receiver, and a struct type', () => {
    const src = [
      'type Server struct {',
      '\tAddr string',
      '}',
      '',
      'func New() *Server {',
      '\treturn &Server{}',
      '}',
      '',
      'func (s *Server) Start() error {',
      '\treturn nil',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'go')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Server).toMatchObject({ kind: 'struct', startLine: 1, endLine: 3 })
    expect(byName.New).toMatchObject({ kind: 'function', startLine: 5, endLine: 7 })
    expect(byName.Start).toMatchObject({
      kind: 'function',
      startLine: 9,
      endLine: 11,
    })
  })
})

describe('scanSymbols — Java', () => {
  test('class with constructor, methods, and a nested static class', () => {
    const src = [
      'package com.example;',
      '',
      '/** A widget. */',
      'public class Widget {',
      '  private final int id;',
      '',
      '  public Widget(int id) {',
      '    this.id = id;',
      '  }',
      '',
      '  @Override',
      '  public String render() {',
      '    return "w" + id;',
      '  }',
      '',
      '  public static class Builder {',
      '    public Widget build() {',
      '      return new Widget(1);',
      '    }',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'java')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    // The constructor shares the class name — look the class up by kind.
    expect(syms.find(s => s.kind === 'class' && s.name === 'Widget')).toMatchObject({
      startLine: 4,
      endLine: 21,
      docLine: 3,
    })
    expect(
      syms.find(s => s.kind === 'method' && s.name === 'Widget'),
    ).toMatchObject({ startLine: 7, endLine: 9, depth: 1 })
    expect(byName.render).toMatchObject({
      kind: 'method',
      startLine: 12,
      endLine: 14,
      docLine: 11, // the @Override annotation
    })
    expect(byName.Builder).toMatchObject({ kind: 'class', depth: 1 })
    expect(byName.build).toMatchObject({ kind: 'method', depth: 2 })
    expect(syms.map(s => s.name)).not.toContain('id')
  })

  test('statements, field initializers, and anonymous classes are not methods', () => {
    const src = [
      'public class Svc {',
      '  private final Runnable r = new Runnable() {',
      '    public void run() {',
      '      tick();',
      '    }',
      '  };',
      '',
      '  public void start() {',
      '    if (ready()) {',
      '      r.run();',
      '    }',
      '    return helper(1);',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'java')

    // `run` lives two levels deep (anonymous class) — strict depth drops it;
    // `if (...)`, `r.run()`, `return helper(1)` are statements, not decls.
    expect(syms.map(s => s.name).sort()).toEqual(['Svc', 'start'])
  })

  test('commented-out declarations and text-block braces are ignored', () => {
    const src = [
      'public class Cfg {',
      '  /*',
      '  public void dead() {',
      '  }',
      '  */',
      '  private static final String Q = """',
      '      select { weird } braces',
      '      """;',
      '',
      '  public int live() {',
      '    return 1;',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'java')

    expect(syms.map(s => s.name).sort()).toEqual(['Cfg', 'live'])
    expect(syms.find(s => s.name === 'Cfg')).toMatchObject({ endLine: 13 })
  })

  test('interface and record declarations', () => {
    const src = [
      'public interface Shape {',
      '  double area();',
      '}',
      '',
      'public record Point(int x, int y) {',
      '  public double norm() {',
      '    return Math.sqrt(x * x + y * y);',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'java')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Shape).toMatchObject({ kind: 'interface' })
    expect(byName.Point).toMatchObject({ kind: 'record' })
    expect(byName.norm).toMatchObject({ kind: 'method', depth: 1 })
    // `double area();` has no body — heuristic method detection drops it.
    expect(byName.area).toBeUndefined()
  })
})

describe('scanSymbols — Kotlin', () => {
  test('class, expression-body fun, extension fun, object, and val', () => {
    const src = [
      'val retries = 3',
      '',
      'data class User(val name: String)',
      '',
      'class Repo {',
      '  fun save(u: User) {',
      '    persist(u)',
      '  }',
      '  fun count() = cache.size',
      '}',
      '',
      'fun String.titlecase(): String = replaceFirstChar { it.uppercase() }',
      '',
      'object Registry {',
      '  fun lookup(id: Int): User? {',
      '    return null',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'kotlin')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.retries).toMatchObject({ kind: 'const', startLine: 1 })
    expect(byName.User).toMatchObject({ kind: 'class', startLine: 3 })
    expect(byName.Repo).toMatchObject({ kind: 'class' })
    expect(byName.save).toMatchObject({ kind: 'method', depth: 1 })
    // Expression-bodied member — no braces, still kept.
    expect(byName.count).toMatchObject({ kind: 'method', startLine: 9 })
    expect(byName.titlecase).toMatchObject({ kind: 'function', depth: 0 })
    expect(byName.Registry).toMatchObject({ kind: 'object' })
    expect(byName.lookup).toMatchObject({ kind: 'method', depth: 1 })
  })

  test('companion object and raw-string braces', () => {
    const src = [
      'class Parser {',
      '  companion object {',
      '    fun default(): Parser {',
      '      return Parser()',
      '    }',
      '  }',
      '  val pattern = """\\d+ { not code }"""',
      '  fun parse(s: String) {',
      '    consume(s)',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'kotlin')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Parser).toMatchObject({ kind: 'class', endLine: 11 })
    expect(byName.companion).toMatchObject({ kind: 'object', depth: 1 })
    expect(byName.parse).toMatchObject({ kind: 'method', depth: 1 })
    // `default` sits inside the companion object (an allowed container).
    expect(byName.default).toMatchObject({ kind: 'method', depth: 2 })
  })
})

describe('scanSymbols — C#', () => {
  test('block namespace is depth-transparent for types and methods', () => {
    const src = [
      'namespace App.Core',
      '{',
      '  public class Service',
      '  {',
      '    public int Count { get; set; }',
      '',
      '    public string Render()',
      '    {',
      '      return "ok";',
      '    }',
      '',
      '    public int Total() => Count * 2;',
      '  }',
      '',
      '  public record Point(int X, int Y);',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'csharp')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName['App.Core']).toMatchObject({ kind: 'module', startLine: 1 })
    expect(byName.Service).toMatchObject({ kind: 'class', depth: 1 })
    expect(byName.Render).toMatchObject({ kind: 'method', depth: 2 })
    // Expression-bodied method — no braces, still kept.
    expect(byName.Total).toMatchObject({ kind: 'method', startLine: 12 })
    expect(byName.Point).toMatchObject({ kind: 'record' })
    // The auto-property has no parentheses — never a method candidate.
    expect(byName.Count).toBeUndefined()
  })

  test('file-scoped namespace adds no depth', () => {
    const src = [
      'namespace App.Tools;',
      '',
      'public struct Span',
      '{',
      '  public int Length()',
      '  {',
      '    return 1;',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'csharp')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName['App.Tools']).toMatchObject({ kind: 'module', endLine: 1 })
    expect(byName.Span).toMatchObject({ kind: 'struct', depth: 0 })
    expect(byName.Length).toMatchObject({ kind: 'method', depth: 1 })
  })

  test('conversion operators are not phantom methods', () => {
    const src = [
      'public class Money',
      '{',
      '  public static implicit operator int(Money m) => m.Cents;',
      '  public static explicit operator string(Money m) => m.ToString();',
      '',
      '  public int Cents()',
      '  {',
      '    return 100;',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'csharp')

    // The operator's "method name" would be the target type — rejected.
    expect(syms.map(s => s.name).sort()).toEqual(['Cents', 'Money'])
  })

  test('verbatim string braces and attributes do not corrupt the table', () => {
    const src = [
      'public class Db',
      '{',
      '  private const string Sql = @"select { from } where ""x""";',
      '',
      '  [Obsolete("use QueryAsync")]',
      '  public int Query()',
      '  {',
      '    return 0;',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'csharp')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Db).toMatchObject({ kind: 'class', endLine: 10 })
    expect(byName.Query).toMatchObject({
      kind: 'method',
      startLine: 6,
      docLine: 5, // the [Obsolete] attribute
    })
    expect(byName.Obsolete).toBeUndefined()
  })
})

describe('scanSymbols — Rust', () => {
  test('struct, trait, impl blocks, and methods', () => {
    const src = [
      '/// A counter.',
      '#[derive(Debug)]',
      'pub struct Counter {',
      '    count: u32,',
      '}',
      '',
      'pub trait Describe {',
      '    fn describe(&self) -> String;',
      '}',
      '',
      'impl Counter {',
      '    pub fn new() -> Self {',
      '        Counter { count: 0 }',
      '    }',
      '}',
      '',
      'impl Describe for Counter {',
      '    fn describe(&self) -> String {',
      '        format!("{}", self.count)',
      '    }',
      '}',
      '',
      'pub fn standalone() -> u32 {',
      '    42',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'rust')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    // Two impl blocks share the struct's name — look the struct up by kind.
    expect(syms.find(s => s.kind === 'struct')).toMatchObject({
      name: 'Counter',
      startLine: 3,
      docLine: 1, // doc comment + attribute block
    })
    expect(byName.Describe).toMatchObject({ kind: 'trait', startLine: 7 })
    expect(byName.new).toMatchObject({ kind: 'method', startLine: 12 })
    expect(byName.standalone).toMatchObject({ kind: 'function', depth: 0 })
    // Both impl blocks resolve to the target type's name.
    const impls = syms.filter(s => s.kind === 'impl')
    expect(impls.map(s => s.name)).toEqual(['Counter', 'Counter'])
    // The trait's bodyless signature and the impl's body both survive.
    const describes = syms.filter(s => s.name === 'describe')
    expect(describes).toHaveLength(2)
  })

  test('lifetimes, raw strings, and nested comments do not corrupt masking', () => {
    const src = [
      "pub fn longest<'a>(x: &'a str, y: &'a str) -> &'a str {",
      '    let re = r#"braces { in } raw"#;',
      '    /* outer /* nested } */ still comment */',
      "    let c = '}';",
      '    if x.len() > y.len() { x } else { y }',
      '}',
      '',
      'pub fn after() -> u8 {',
      '    1',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'rust')

    expect(syms.map(s => s.name)).toEqual(['longest', 'after'])
    expect(syms[0]).toMatchObject({ startLine: 1, endLine: 6 })
  })

  test('inline mod is depth-transparent; mod decl without body is one line', () => {
    const src = [
      'mod io;',
      '',
      'pub mod util {',
      '    pub fn helper() -> u8 {',
      '        0',
      '    }',
      '',
      '    pub struct Buf {',
      '        data: Vec<u8>,',
      '    }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'rust')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.io).toMatchObject({ kind: 'module', endLine: 1 })
    expect(byName.util).toMatchObject({ kind: 'module', endLine: 11 })
    // Inside the mod these still gate as top-level declarations.
    expect(byName.helper).toMatchObject({ kind: 'function' })
    expect(byName.Buf).toMatchObject({ kind: 'struct' })
  })
})

describe('scanSymbols — C / C++', () => {
  test('functions, struct/enum members, #define, and a typedef alias', () => {
    const src = [
      '#define MAX_ITEMS 100',
      '',
      '/* a point */',
      'struct Point {',
      '  int x;',
      '  int y;',
      '};',
      '',
      'enum Color { RED, GREEN, BLUE };',
      '',
      'int add(int a, int b) {',
      '  return a + b;',
      '}',
      '',
      'typedef struct Point Vec;',
    ].join('\n')
    const syms = scanSymbols(src, 'c')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    // A no-body `#define` (like a Kotlin `val`) has no `;` to bound it, so its
    // endLine extends to just before the next symbol — only startLine/kind are
    // asserted here.
    expect(byName.MAX_ITEMS).toMatchObject({ kind: 'const', startLine: 1 })
    expect(byName.Point).toMatchObject({
      kind: 'struct',
      startLine: 4,
      endLine: 7,
    })
    expect(byName.Color).toMatchObject({ kind: 'enum', startLine: 9 })
    expect(byName.add).toMatchObject({
      kind: 'function',
      startLine: 11,
      endLine: 13,
      depth: 0,
    })
    // A one-line typedef names the alias, not the underlying tag.
    expect(byName.Vec).toMatchObject({ kind: 'type', startLine: 15 })
  })
  test('one-line anonymous-struct typedef names the alias, not a field', () => {
    // `typedef struct { int x; } Foo;` — the alias is `Foo`, NOT the field `x`.
    // The greedy regex backtracks to the final `ident;` before `;`.
    const src = 'typedef struct { int x; } Foo;\n'
    const syms = scanSymbols(src, 'c')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))
    expect(byName.Foo).toMatchObject({ kind: 'type', startLine: 1 })
    expect(byName.x).toBeUndefined()
  })

  test('C++ class method sits at depth 1 inside its class', () => {
    const src = [
      'class Widget {',
      'public:',
      '  int render() {',
      '    return 1;',
      '  }',
      '};',
    ].join('\n')
    const syms = scanSymbols(src, 'c')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Widget).toMatchObject({ kind: 'class', depth: 0 })
    expect(byName.render).toMatchObject({
      kind: 'method',
      depth: 1,
      startLine: 3,
      endLine: 5,
    })
  })

  test('commented-out and string-literal declarations are not symbols', () => {
    const src = [
      '// int ghost() { return 0; }',
      '/* struct Fake { int z; }; */',
      'const char *s = "int notReal(void) {";',
      'int live(void) {',
      '  return 1;',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'c')

    expect(syms.map(s => s.name)).toEqual(['live'])
  })

  test('control-keyword shapes are not reported as functions', () => {
    const src = [
      'int run(void) {',
      '  if (ready()) {',
      '    work();',
      '  }',
      '  while (more()) {',
      '    step();',
      '  }',
      '  return 0;',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'c')

    expect(syms.map(s => s.name)).toEqual(['run'])
  })

  test('a doc comment directly above is attached as docLine; blank-separated is not', () => {
    const src = [
      '/** Adds two integers. */',
      'int add(int a, int b) {',
      '  return a + b;',
      '}',
      '',
      '// This is far away.',
      '',
      'int sub(int a, int b) {',
      '  return a - b;',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'c')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    // C has docPrefixes: [] but RE_DOC_LINE still matches /** and //.
    expect(byName.add).toMatchObject({ startLine: 2, docLine: 1 })
    // Blank line between the // comment and `sub` breaks the doc chain.
    expect(byName.sub?.docLine).toBeUndefined()
  })

  test('empty and minified inputs fail open', () => {
    expect(scanSymbols('', 'c')).toEqual([])
    expect(scanSymbols('   \n\t\n', 'c')).toEqual([])
    expect(scanSymbols('int a=1;int b=2;', 'c')).toEqual([])
  })
})

describe('scanSymbols — PHP', () => {
  test('class with a method, standalone function, and heredoc braces', () => {
    const src = [
      '<?php',
      '',
      'class Widget {',
      '  public function render() {',
      '    $sql = <<<SQL',
      '      SELECT { weird } braces',
      '    SQL;',
      '    return $sql;',
      '  }',
      '  private $id = 1;',
      '}',
      '',
      'function helper($a) {',
      '  return $a;',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'php')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Widget).toMatchObject({ kind: 'class', startLine: 3 })
    expect(byName.render).toMatchObject({
      kind: 'method',
      depth: 1,
      startLine: 4,
      endLine: 9,
    })
    expect(byName.helper).toMatchObject({
      kind: 'function',
      depth: 0,
      startLine: 13,
    })
    // The `$id` property is not a method (no parentheses).
    expect(byName.id).toBeUndefined()
  })

  test('interface, trait, and a PHPDoc / attribute docLine', () => {
    const src = [
      '<?php',
      'interface Shape {',
      '  public function area(): float;',
      '}',
      '',
      'trait Loggable {',
      '  public function log() {',
      '    echo "x";',
      '  }',
      '}',
      '',
      '/** A service. */',
      'class Svc {',
      '  #[Route("/x")]',
      '  public function handle() {',
      '    return 1;',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'php')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Shape).toMatchObject({ kind: 'interface' })
    // Interface methods have no body → dropped by the brace-body filter.
    expect(byName.area).toBeUndefined()
    expect(byName.Loggable).toMatchObject({ kind: 'trait' })
    expect(byName.log).toMatchObject({ kind: 'method', depth: 1 })
    expect(byName.Svc).toMatchObject({ kind: 'class', docLine: 12 })
    expect(byName.handle).toMatchObject({ kind: 'method', docLine: 14 })
  })

  test('declarations inside comments and strings are ignored', () => {
    const src = [
      '<?php',
      '// function ghost() {}',
      '# class Fake {}',
      '$s = "function notReal() {";',
      'function live() {',
      '  return 1;',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'php')

    expect(syms.map(s => s.name)).toEqual(['live'])
  })

  test('empty and degenerate PHP fails open', () => {
    expect(scanSymbols('', 'php')).toEqual([])
    expect(scanSymbols('<?php $x = 1; echo $x;', 'php')).toEqual([])
  })
})

describe('scanSymbols — Swift', () => {
  test('class, struct, protocol, extension, and functions', () => {
    const src = [
      'protocol Describable {',
      '  func describe() -> String',
      '}',
      '',
      'class Repo {',
      '  func save(_ u: User) {',
      '    persist(u)',
      '  }',
      '  var count = 0',
      '}',
      '',
      'struct Point { }',
      '',
      'extension Repo {',
      '  func reset() {',
      '    count = 0',
      '  }',
      '}',
      '',
      'func standalone() -> Int {',
      '  return 1',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'swift')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Describable).toMatchObject({ kind: 'interface' })
    // `extension Repo` shares the class's name — look the class up by kind.
    expect(syms.find(s => s.kind === 'class' && s.name === 'Repo')).toMatchObject(
      { startLine: 5 },
    )
    expect(byName.save).toMatchObject({
      kind: 'method',
      depth: 1,
      startLine: 6,
      endLine: 8,
    })
    expect(byName.Point).toMatchObject({ kind: 'struct' })
    // `reset` lives inside an extension — kept as a method.
    expect(byName.reset).toMatchObject({ kind: 'method', depth: 1 })
    expect(byName.standalone).toMatchObject({ kind: 'function', depth: 0 })
  })

  test('attribute docLine and string/comment noise rejection', () => {
    const src = [
      '@objc',
      'func exported() {',
      '  let s = "func notReal() {"',
      '  // func ghost() {}',
      '  return',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'swift')

    expect(syms.map(s => s.name)).toEqual(['exported'])
    expect(syms[0]).toMatchObject({ docLine: 1 })
  })

  test('empty Swift fails open', () => {
    expect(scanSymbols('', 'swift')).toEqual([])
    expect(scanSymbols('let x = 1\nprint(x)\n', 'swift')).toEqual([])
  })
})

describe('scanSymbols — Scala', () => {
  test('class, object, trait, def (expression + block bodies), val', () => {
    const src = [
      'val retries = 3',
      '',
      'class Repo {',
      '  def save(u: User): Unit = {',
      '    persist(u)',
      '  }',
      '  def count = cache.size',
      '}',
      '',
      'object Registry {',
      '  def lookup(id: Int) = None',
      '}',
      '',
      'trait Describe {',
      '  def describe: String',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'scala')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.retries).toMatchObject({ kind: 'const', startLine: 1 })
    expect(byName.Repo).toMatchObject({ kind: 'class' })
    expect(byName.save).toMatchObject({
      kind: 'method',
      depth: 1,
      startLine: 4,
      endLine: 6,
    })
    // Expression-bodied member — no braces, still kept.
    expect(byName.count).toMatchObject({ kind: 'method', startLine: 7 })
    expect(byName.Registry).toMatchObject({ kind: 'object' })
    expect(byName.lookup).toMatchObject({ kind: 'method', depth: 1 })
    expect(byName.Describe).toMatchObject({ kind: 'trait' })
  })

  test('case class and comment/string rejection', () => {
    const src = [
      'case class User(name: String)',
      '',
      'object Svc {',
      '  // def ghost() = 1',
      '  val q = "def notReal = {"',
      '  def real() = {',
      '    1',
      '  }',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'scala')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.User).toMatchObject({ kind: 'class' })
    expect(syms.map(s => s.name).sort()).toEqual(['Svc', 'User', 'real'])
  })

  test('Scaladoc block and @annotation are attached as docLine; blank-separated is not', () => {
    const src = [
      '/**',
      ' * Processes an item.',
      ' */',
      'def process(item: Item): Unit = {',
      '  println(item)',
      '}',
      '',
      '@deprecated("use newApi")',
      'def oldApi(): Int = 1',
      '// This is separated by a blank line.',
      '',
      'def fresh(): Int = 1',
    ].join('\n')
    const syms = scanSymbols(src, 'scala')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    // Scaladoc /** ... */ block directly above → docLine points to the opening line.
    expect(byName.process).toMatchObject({ startLine: 4, docLine: 1 })
    // @annotation directly above → docLine points to the annotation line.
    expect(byName.oldApi).toMatchObject({ startLine: 9, docLine: 8 })
    // A blank line between the comment and the def breaks the doc chain.
    expect(byName.fresh?.docLine).toBeUndefined()
  })

  test('empty Scala fails open', () => {
    expect(scanSymbols('', 'scala')).toEqual([])
  })
})

// A decorator is part of what it decorates however many lines its call takes:
// left behind by a move, it decorates the next declaration.
describe('scanSymbols — decorators and attributes over several lines', () => {
  const cases = [
    ['typescript', ["@Component({", "  selector: 'x',", '})', 'export class Foo {}']],
    ['typescript', ['@Injectable()', '/** Doc. */', 'export class Foo {}']],
    ['typescript', ['/** Doc. */', '@Component({', "  selector: 'x',", '})', '@Other()', 'export class Foo {}']],
    ['typescript', ['@A @B<T>({', '  x: 1,', '}) @c.d', 'export class Foo {}']],
    ['typescript', ['@connect(mapState)(Foo)', 'export class Foo {}']],
    ['typescript', ['@Foo<() => void, U>() export', 'class Foo {}']],
    ['scala', ['@throws[IOException]("x")', 'class Foo']],
    ['kotlin', ['@RequestMapping(', '    "/x",', ')', 'class Foo']],
    ['kotlin', ['@Suppress ("x") @Bar<Map<String, () -> Unit>>(1)', 'class Foo']],
    ['csharp', ['[Route(', '    "x"', ')]', 'public class Foo { }']],
    ['rust', ['#[derive(', '    Debug,', '    Clone,', ')]', '/// Doc.', 'pub struct Foo;']],
    ['rust', ['# [derive(Debug)]', 'pub struct Foo;']],
    ['swift', ['@available(', '    iOS 17,', '    *', ')', 'final class Foo {}']],
    ['swift', ['@objc public', 'final class Foo {}']],
    ['php', ['#[Route(', "    '/x',", ')]', 'class Foo {}']],
  ] as const

  test.each(cases)('%s: %j', (lang, lines) => {
    const source = [...(lang === 'php' ? ['<?php', ''] : []), 'let_nothing_touch_this();', '', ...lines].join('\n')
    const first = source.split('\n').length - lines.length + 1

    expect(scanSymbols(source, lang).find(s => s.name === 'Foo')).toMatchObject({
      startLine: first + lines.length - 1,
      docLine: first,
    })
  })

  test('a call right above a declaration is not a decorator', () => {
    for (const lang of ['typescript', 'swift'] as const) {
      const [symbol] = scanSymbols('run(\n  1,\n)\nclass Foo {\n}', lang)
      expect(symbol).toMatchObject({ name: 'Foo', startLine: 4 })
      expect(symbol!.docLine).toBeUndefined()
    }
    for (const above of ['[1, 2].forEach(run)', '(() => {\n  run()\n})()']) {
      expect(scanSymbols(`${above}\nclass Foo {\n}`, 'typescript')[0]!.docLine).toBeUndefined()
    }
  })

  // Read as Foo's decorator, a move of Foo took A along without naming it.
  test.each([
    ['rust', ['#[derive(Debug)] pub struct A {', '    x: i32,', '}', 'pub struct Foo;']],
    ['rust', ['#[derive(Debug)] pub struct A;', 'pub struct Foo;']],
    ['kotlin', ['@Serializable data class A(val x: Int)', 'data class Foo(val y: Int)']],
    ['swift', ['@MainActor func a() {', '}', 'final class Foo {}']],
    ['java', ['@interface A {', '  String value();', '}', 'class Foo {}']],
    ['typescript', ['@dec({', '  x: 1,', '}) export class A {}', 'export class Foo {}']],
  ] as const)('a decorated declaration above is no decorator, %s: %j', (lang, lines) => {
    expect(scanSymbols(lines.join('\n'), lang).find(s => s.name === 'Foo')!.docLine).toBeUndefined()
  })

  // Taken line by line, only the `*/` went with the declaration: a move left
  // an unclosed `/*` behind and commented the rest of the source out.
  test('a block comment is one unit, whatever its lines start with', () => {
    const comment = ['/*', 'Plain text, matching src/*.ts', '', '  - indented', '*/']
    for (const [lang, declaration] of [['c', 'int run(void) {\n}'], ['typescript', 'const run = 1'], ['go', 'func run() {\n}']] as const) {
      const [symbol] = scanSymbols(['/* other */', '', ...comment, declaration].join('\n'), lang)
      expect(symbol).toMatchObject({ name: 'run', docLine: 3 })
    }
    const [afterCode] = scanSymbols('/* other */\nint a; /* not\n   its doc */\nint run(void) {\n}', 'c')
    expect(afterCode!.docLine).toBeUndefined()
  })

  test('a comment ends where its own syntax says, and a string is none', () => {
    const docOf = (...lines: string[]) => scanSymbols([...lines, 'const run = 1'].join('\n'), 'typescript').find(s => s.name === 'run')!.docLine
    // Read as the end of a block comment, the `*/` took the licence along.
    expect(docOf('/* License */', '', '// src/*/')).toBe(3)
    expect(docOf('import x from "x"', '/**', ' * Doc.', ' */ // eslint-disable-line')).toBe(2)
    expect(docOf('/* License */', '', '/*', '', '/* was here', '*/')).toBe(3)
    // Ragged, and still one comment; left to the body above when it opens on it.
    expect(docOf('// Doc:', '  // - one', '  // - two', '// end')).toBe(1)
    expect(docOf('const a =', '  1', '  // last word', '// Doc.')).toBe(4)
    expect(docOf('const usage = `', '// run it`')).toBeUndefined()
    // Up from the one that starts beside code there is no comment to find.
    expect(docOf('const css = `', '/* a', '`', 'run() /* note', 'more */')).toBeUndefined()
    expect(scanSymbols('val css = """\n/* header */\n"""\nfun run() {\n}', 'kotlin').at(-1)!.docLine).toBeUndefined()
  })

  test('a comment before a declaration on its own line does not hide it', () => {
    for (const [lang, line] of [['java', '/* package */ class Foo {'], ['c', '/* static */ int Foo(int a) {'], ['rust', '/* old */ pub struct Foo {']] as const) {
      expect(scanSymbols(`${line}\n}`, lang).map(s => s.name)).toEqual(['Foo'])
    }
    // Nor is it left open above one that starts where it ends.
    expect(scanSymbols('/* The old\n   one. */ pub struct Foo {\n}', 'rust')).toMatchObject([{ name: 'Foo', docLine: 1, startLine: 2 }])
  })

  test('a block comment holds another in Kotlin, Scala and Swift, not in Java', () => {
    const sample = ['/**', ' * run { /* work */ }', ' */', 'class Foo {', '}'].join('\n')
    for (const lang of ['kotlin', 'scala', 'swift'] as const) {
      expect(scanSymbols(sample, lang)).toMatchObject([{ name: 'Foo', docLine: 1, startLine: 4, endLine: 5 }])
    }
    expect(scanSymbols('/** Matches src/*.java */\nclass Foo {\n}', 'java')).toMatchObject([{ name: 'Foo', docLine: 1, endLine: 3 }])
  })

  test('a heredoc directly above a shell function is no comment of it', () => {
    const src = ['cat > .gitignore <<EOF', '/*.log', 'EOF', 'run() {', '  go', '}'].join('\n')
    expect(scanSymbols(src, 'bash')[0]!.docLine).toBeUndefined()
  })

  // In a shell script the `a)` of a `case` closes nothing, and the walk went to the top of the file for each function.
  test('where a decorator opens is looked for in the 1,000 lines above', () => {
    const above = (rows: number): string => ['@each([', ...Array.from({ length: rows }, () => '  1,'), '])', 'class A {}'].join('\n')
    expect(scanSymbols(above(900), 'typescript')[0]!.docLine).toBe(1)
    expect(scanSymbols(above(1100), 'typescript')[0]!.docLine).toBeUndefined()
  })

  test("the line that opens a file for its interpreter or crate is no one's doc", () => {
    for (const [lang, source] of [['bash', '#!/usr/bin/env bash\nrun() {\n}'], ['rust', '#![allow(dead_code)]\npub fn run() {}'], ['rust', '#![allow(\n    dead_code\n)]\npub fn run() {}'], ['python', '#!/usr/bin/env python3\ndef run():\n    pass']] as const) {
      const [symbol] = scanSymbols(source, lang)
      expect(symbol).toMatchObject({ name: 'run' })
      expect(symbol!.docLine).toBeUndefined()
    }
  })
})

describe('scanSymbols — a brace in the parameter list is not the body', () => {
  test.each([
    ['kotlin', ['fun build(', '    done: () -> Unit = { log() },', '    name: String,', '): Report {', '    return Report(name)', '}']],
    ['go', ['func build(', '\to struct{ A int; B int },', '\tname string,', ') error {', '\treturn nil', '}']],
    // The bounds' own parentheses are no parameter list, and neither a nested
    // `>` nor the one of a `->` ends the generics: the `;` in `[u8; 32]` cut
    // the function.
    ['rust', ['pub fn build<T: Into<u8>, F: Fn(u8) -> (u8, u8)>(', '    key: [u8; 32],', '    f: F,', ') -> u8 {', '    key[0]', '}']],
    ['rust', ["pub fn build<'a, F: FnOnce(u8)>(", '    Point { x, y }: Point,', '    f: F,', ') -> u8 {', '    x + y', '}']],
  ] as const)('%s', (lang, lines) => {
    expect(scanSymbols([...lines, ''].join('\n'), lang)).toMatchObject([{ name: 'build', startLine: 1, endLine: 6 }])
  })
})

describe('scanSymbols — where a declaration ends, beyond TypeScript', () => {
  test.each([
    // `type Color int` ran on over the const block it is declared for.
    ['go', ['type Color int'], ['const (', '\tRed Color = iota', '\tBlue', ')', '', 'func Name() {}']],
    ['go', ['func usage() string {', '\treturn `\\`', '}'], ['func Name() {}']],
    ['rust', ['pub fn hash(data: &[u8]) -> [u8; 32] {', '    todo!()', '}'], ['pub struct Next;']],
    ['rust', ['pub fn hash<T>(data: T) -> u8', 'where', '    T: AsRef<[u8]>,', '{', '    0', '}'], ['pub struct Next;']],
    ['rust', ['const TABLE: [[u8; 2]; 2] = [', '    [0; 2],', '    [1; 2],', '];'], ['pub struct Next;']],
    ['kotlin', ['val HELP = """', 'usage: x', '', 'options:', '"""'], ['class Next']],
    ['kotlin', ['data class S(', '    val f: () -> Unit = {},', '    val n: Int,', ') : Base()'], ['class Next']],
    ['kotlin', ['val file = path("x")'], ['if (file.exists()) {', '    load(file)', '}']],
    ['kotlin', ['class S', 'internal constructor(', '    val n: Int,', ') : Base() {', '    fun f() = 1', '}'], ['class Next']],
    ['kotlin', ['class S', '@Inject', 'constructor(', '    val n: Int,', ')'], ['@Inject', 'lateinit var next: Next']],
    ['kotlin', ['class S', '@Inject constructor(', '    val n: Int,', ') : Base()'], ['class Next']],
    ['kotlin', ['class S', '@Deprecated("no way")', 'constructor(', '    val n: Int,', ')'], ['class Next']],
    ['kotlin', ['class S'], ['@Module', '@Named(', '    "next",', ')', 'class Next']],
    ['kotlin', ['fun pick(a: Boolean) = if (a) one()', 'else two()'], ['class Next']],
    ['kotlin', ['val size = measure()'], ['with(size) {', '    print()', '}']],
    ['scala', ['class S', 'extends Base', 'with Next {', '  def f = 1', '}'], ['class T']],
    ['scala', ['def f(x: Any): Unit = x match', '  case s: S => go(s)', '  case _ =>'], ['def g = 1']],
    ['scala', ['def f = try go()', 'catch handler', 'finally done()'], ['class T']],
    ['scala', ['def f =', '  go()', 'end f'], ['end S']],
    // The brace of an `if` in the expression is not the one of a body.
    ['scala', ['def f =', '  if (a) {', '    1', '  }', '  else {', '    2', '  }'], ['class T']],
    ['scala', ['def f = if (a) {', '    1', '  }', '  else 2'], ['class T']],
    ['scala', ['def f: Int = ???'], ['@inline', 'def g = 1']],
    // Header words on a line of their own, at the margin.
    ['scala', ['case class S(x: Int)', 'derives Eq {', '  def f = 1', '}'], ['class T']],
    ['java', ['public sealed interface S', 'permits A, B {', '  int f();', '}'], ['class T {}']],
    ['swift', ['func load(', '    id: Int', ')', 'async throws -> Int {', '    1', '}'], ['struct T {}']],
    ['kotlin', ['class S(a: Int) :', 'Base(a) {', '    fun f() = 1', '}'], ['class T']],
    ['graphql', ['scalar Time', '  @specifiedBy(url: "x")'], ['type T {', '  a: Int', '}']],
    ['swift', ['func f() {', '    go()', '}'], ['#if DEBUG', '    var level = 1', '#endif']],
    ['c', ['#define PAIR(a, b) \\', '\ta,'], ['typedef enum Kind', '{', '\tONE', '} Kind;']],
    ['c', ['class Ref', '#if OLD', '  : public Base', '#endif', '{', '  int x;', '};'], ['int y;']],
    ['c', ['struct is_same<A, enable_if_t <', 'has_size<A>::value>> : std::true_type', '{', '};'], ['int y;']],
    // What a macro opens is not open for the declaration above it.
    ['c', ['typedef struct Set', '{', '\tint time;', '} Set;'], ['#define SET_SIZE (offsetof(Set, time) + \\', '\t\tsizeof(int))', '', 'struct Next;']],
    ['c', ['typedef unsigned long Word;'], ['#define BEGIN extern "C" {', '#define END }', '', 'struct Next;']],
    ['c', ['enum Mode { A, B };'], ['#define USAGE "usage: x\\n\\', '  -h help"', '', 'struct Next;']],
    ['c', ['enum Mode { A, B };'], ["#error Don't include this", '', 'int b;', "char c = 'x';"]],
    ['c', ['#define CANTSEEK "no" /* tell the caller', '                         to try something else */'], ['typedef int seek;']],
    ['typescript', ['const a = 1 /* one', '  two */'], ['const b = 2']],
    ['typescript', ['const a = 1 /* one */'], ['const b = 2 /* two */']],
    ['typescript', ['const a = 1 // see /* below'], ['const b = 2 /* two */']],
    ['bash', ['release() (', '  exit 0', ')'], ['release']],
    // A sign that carries an expression on starts a command, a tag or a block here.
    ['bash', ['fail() { echo "$1"; exit 1; }'], ['. ./lib.sh']],
    ['bash', ['fail() {', '  exit 1', '}'], [': "${OUT:=out}"', '> "$OUT"']],
    ['bash', ['fail() {', '  echo "$1"', '} >&2'], ['. ./lib.sh']],
    ['bash', ['fail() { echo no >&2', '  exit 1; }'], ['. ./lib.sh']],
    ['bash', ['fail() {', '  exit 1', '} && export -f fail'], ['. ./lib.sh']],
    // Fish, which this reads too.
    ['bash', ['function greet', '    if true', '        echo hi', '    end', 'end'], ['function bye', '    echo bye', 'end']],
    ['bash', ['    function greet', '        echo hi', '    end'], ['end']],
    ['php', ['function f() {', '  return 1;', '}'], ['?>', '<html>', '<body>']],
    ['php', ['function f() {', '  return 1;', '}'], ['  ?>', '<html>']],
    ['php', ['class A', '    extends B {', '    public $x;', '}'], ['?>', '<html>']],
    ['php', ['function f() { ?>', '  <p>Hi</p>', '<?php } ?>'], ['  <div>', '  </div>']],
    ['php', ['function f() { ?>', '  <p>Hi</p>', '  <?php }?>'], ['<div>', '</div>']],
    ['javascript', ['class A {', '}'], ['{', '  let x = 1', '}']],
    ['javascript', ['function f() {', '}'], ['+function () {', '}()']],
  ] as const)('%s: %j', (lang, lines, next) => {
    const [symbol] = scanSymbols([...lines, '', ...next, ''].join('\n'), lang)
    expect(symbol).toMatchObject({ startLine: 1, endLine: lines.length })
  })

  test('a last line that the mask takes for a string with no end is still the declaration\'s', () => {
    expect(scanSymbols("def f(using Quotes): Expr[A] =\n  '{ ??? }\n", 'scala')).toMatchObject([{ name: 'f', endLine: 2 }])
  })

  test('a macro at column 0 leaves the members below it to their class', () => {
    const src = ['class A {', '#define CHECK(x) \\', '  do(x)', '  int size() {', '    return 1;', '  }', '};'].join('\n')
    expect(scanSymbols(src, 'c').map(s => [s.name, s.startLine, s.endLine])).toEqual([['A', 1, 7], ['CHECK', 2, 3], ['size', 4, 6]])
  })

  test('a macro calls functions, it declares none', () => {
    const src = ['#define INIT(a) \\', '  exe_init((a), \\', '           __LINE__)', '', 'int main(void) {', '  return 0;', '}'].join('\n')
    expect(scanSymbols(src, 'c').map(s => [s.name, s.startLine, s.endLine])).toEqual([['INIT', 1, 3], ['main', 5, 7]])
  })

  test('a function that returns a struct is a function', () => {
    const symbolsOf = (...head: string[]) => scanSymbols([...head, '{', '  return 0;', '}'].join('\n'), 'c').map(s => [s.kind, s.name, s.startLine, s.endLine])
    expect(symbolsOf('static struct Cookie *add(int a)')).toEqual([['function', 'add', 1, 4]])
    expect(symbolsOf('struct Cookie *', 'add(int a)')).toEqual([['function', 'add', 2, 5]])
    expect(symbolsOf('struct Cookie', '*add(int a)')).toContainEqual(['function', 'add', 2, 5])
  })

  test('a Groovy test named by a string is a method', () => {
    const src = ['class SumSpec {', "  def 'adds up'() {", '    expect:', '    sum(1, 1) == 2', '  }', '}'].join('\n')
    expect(scanSymbols(src, 'groovy').map(s => [s.kind, s.startLine, s.endLine])).toEqual([['class', 1, 6], ['method', 2, 5]])
  })

  test('a constructor under a Kotlin method is another member', () => {
    const src = ['class A(val n: Int) {', '    fun size() = n', '    constructor(s: String) : this(s.length)', '}'].join('\n')
    expect(scanSymbols(src, 'kotlin').map(s => [s.name, s.startLine, s.endLine])).toEqual([['A', 1, 4], ['size', 2, 2]])
  })

  test('a Scala type is listed with its members, however it is qualified or quoted', () => {
    for (const head of ['sealed abstract private[data] class A {', 'object `package` extends A {']) {
      const symbols = scanSymbols([head, '  def size = 1', '}'].join('\n'), 'scala')
      expect(symbols.map(s => [s.kind, s.startLine, s.endLine])).toEqual([[head.includes('class') ? 'class' : 'object', 1, 3], ['method', 2, 2]])
    }
  })

  test('a Scala class without braces keeps its members', () => {
    const src = ['class A:', '  import b.*', '  def size = 1', '  def next = 2'].join('\n')
    expect(scanSymbols(src, 'scala').map(s => [s.name, s.startLine, s.endLine])).toEqual([['A', 1, 2], ['size', 3, 3], ['next', 4, 4]])
  })

  // A member with no brace of its own ran on to the next one's, over its comment.
  test.each([
    ['rust', 'impl Key {', [['    pub fn sign(', '        &self,', '        nonce: [u8; 12],', '    ) -> [u8; 64] {', '        todo!()', '    }']]],
    ['kotlin', 'interface A {', [['    fun a(): Int?'], ['    fun b() = 1'], ['    fun c() =', '        listOf(1)'], ['    fun d() = flow {', '        emit(1)', '    }', '        .cached()'], ['    fun e(): Int?']]],
    ['scala', 'class A {', [['  def a = 1'], ['  def b(x: Int)(', '    implicit y: Int', '  ): Int =', '    x + y'], ['  def c = {', '    1', '  }'], ['  def d: Int = ???']]],
    ['swift', 'protocol A {', [['    func a() -> Int?'], ['    func b() -> Int {', '        1', '    }'], ['    #if os(Linux)'], ['        func c()'], ['    #endif'], ['    func d() -> Int?']]],
  ] as const)('%s: the members of %s', (lang, head, members) => {
    const lines: string[] = [head]
    const expected: Array<[number, number]> = []
    for (const member of members) {
      const from = lines.length + 1
      lines.push(...member)
      if (!member[0]!.includes('#')) expected.push([from, lines.length])
      lines.push('', '    // about the next one')
    }
    expect(scanSymbols([...lines, '}', ''].join('\n'), lang).slice(1).map(s => [s.startLine, s.endLine])).toEqual(expected)
  })
})

describe('scanSymbols — Bash', () => {
  test('an escaped quote opens no string', () => {
    const src = ['strip() {', '  [[ $1 == \\"* ]] && echo it', '}', '', 'say() { echo "done"; }', ''].join('\n')
    expect(scanSymbols(src, 'bash').map(s => [s.name, s.startLine, s.endLine])).toEqual([['strip', 1, 3], ['say', 5, 5]])
  })

  test('both function syntaxes, with braces in strings and heredocs', () => {
    const src = [
      '#!/bin/bash',
      '',
      'greet() {',
      '  echo "hi { there }"',
      '}',
      '',
      'function deploy {',
      '  cat <<MANIFEST',
      '  { not: code }',
      'MANIFEST',
      '  run',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'bash')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.greet).toMatchObject({
      kind: 'function',
      startLine: 3,
      endLine: 5,
    })
    expect(byName.deploy).toMatchObject({
      kind: 'function',
      startLine: 7,
      endLine: 12,
    })
  })

  test('a commented function definition is not a symbol', () => {
    const src = [
      '# ghost() {',
      '#   echo hi',
      '# }',
      'live() {',
      '  echo yes',
      '}',
    ].join('\n')
    const syms = scanSymbols(src, 'bash')

    expect(syms.map(s => s.name)).toEqual(['live'])
  })

  test('empty Bash fails open', () => {
    expect(scanSymbols('', 'bash')).toEqual([])
    expect(scanSymbols('echo hi\nls -la\n', 'bash')).toEqual([])
  })
})
