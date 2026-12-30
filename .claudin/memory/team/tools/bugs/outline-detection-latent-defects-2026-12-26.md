---
name: outline-detection-latent-defects-2026-12-26
description: "Outline defects left open 12-26: Rust extern fns unlisted, C++ attribute names, odd last lines"
type: project
paths:
  - "src/tools/shared/codeOutline/clike/detectors.ts"
  - "src/tools/shared/codeOutline/clike/scan.ts"
---

**Symptom:** `Read(symbol=…)`, Grep's symbols mode and Refactor cannot find a declaration, know it by a wrong name, or cut it short. The same on main (v1.2.10) and on the final code of #439.

**Where:** what is found, and its name: the regexes in `clike/detectors.ts`. Except for TS, JS and Go they run on the masked line, where strings are blank. The last line: `layoutEnd` in `clike/scan.ts`.
Since #439 a line belongs to a declaration when it starts inside a bracket or a literal the declaration opened, is indented under it and declares nothing itself, or is joined by an operator. Only the loose `name(` match (a method in TS, Java or C#, a C function) ends by its brace.

**Repro:** `scanSymbols(source, lang)` on each of these.

Not found, or misnamed:
- What the outline does not list, Refactor refuses to move: `var x;` with no value, a destructured name, `exports.X = …`.
- Rust `pub unsafe extern "C" fn foo(…) {` is not listed: `RE_RUST_FN` asks for the quotes the mask blanked.
- An attribute on the declaration's own line hides it: Rust `#[cfg(feature = "x")] pub fn foo()`, PHP `#[Route('x')] function foo()`.
- Kotlin `val Any.hexAddress: String` is listed as `Any`, its receiver.
- C and C++ take the wrong word: `[[deprecated("…")]] int foo(…)` is the function `deprecated`, `struct __attribute__((…)) Foo` is `__attribute__`, `class SOME_MACRO Foo {` is `SOME_MACRO`.
- C `struct tm to_tm(…) {` and `enum kind kind_of(…) {` are listed as the struct and the enum. A pointer return (`struct X *f(…)`) is right since #439.
- C: a function inside `extern "C" { … }` is not listed.
- C: a function whose return type has its own line (`static int`, then `foo(…)`) starts at its name. A real Refactor move left `static int` behind.

Last line wrong:
- C++: a `template <…>` line stays behind, because the cut starts at the name.
- Python: a `def` inside a top-level `if` is cut out of it, and a body with a `\` continuation at column 0 is cut there.
- C++ `Foo::Foo(int a) : a_{a}`, with the body's `{` on the next line, ends at that first `}`.
- C `struct S { … }` with `__packed;` on the next line ends at the brace.
- TS `function f(): { a: string }`, with the body's `{` on the next line, ends at its first line.
- Kotlin `fun f() = xs.map { … }` over several lines leaves a `.filter { … }` at the margin behind.
- Shell: `foo()` with its `(` on the next line ends at the first line, and one with a `( … )` body takes a `. ./x` right below it.
- Fish: a function whose first statement is another function ends at its header. So does a Scala 3 class without braces.

Refactor's check for a second name (`declaredBeside` in `RefactorTool/declarations/blocks.ts`): `const a = class <T, U = X> { … }` is refused as if `U` were one, and `const a = i<n, b = i>m` takes `b` along unnamed.

**Status:** open, 2026-12-26. No test pins them.

**Why not fixed:** the first group is about what is found, and #439 was about where a declaration ends. The ends left are rare in the public projects measured, and more than once a rule for one language broke another.

Related: [[outline-truth-check-against-parsers]]
