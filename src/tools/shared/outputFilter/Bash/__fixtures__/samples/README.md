# Bash output filter — sample corpus

143 real command outputs, and the **single** copy of them in this repo.

They used to exist twice: here and in
`docs/discovery/bash-output-filter/validation/samples/`. Each consumer read one
or the other, so a fixture added to one was invisible to half the suite, and
the two drifted a whole rebrand apart — 21 files differed, entirely on
`claudio` → `claudin` and on the gRPC service deleted in #22 (`find.txt` and
`npm-ls.txt` still listed `scripts/grpc-cli.ts` and `@grpc/grpc-js` on the docs
side).

Everything now reads this directory:

| Consumer | What it does |
|---|---|
| `src/tools/shared/outputFilter/Bash/reductionFloors.test.ts` | what the table of progress lines takes out of a capture, and what it leaves |
| `src/tools/shared/outputFilter/Bash/compoundBody.test.ts` | every line of every capture up to 15,000 characters comes back |
| `docs/archive/discovery/bash-output-filter/validation/validate.ts` | the original discovery runner, kept as a research artifact |

## Adding a sample

Capture straight into this directory:

```bash
<command> > src/tools/shared/outputFilter/Bash/__fixtures__/samples/<name>.txt 2>&1
```

`compoundBody.test.ts` reads the whole directory, so the capture is checked from
then on. Give it a row in `reductionFloors.test.ts` if its command has one in
`progress.ts`.

Two constraints before you edit an existing file:

- **Byte length is load-bearing.** `reductionFloors.test.ts` asserts a reduction
  *percentage* per sample, so scrubbing has to preserve length — that is why the usernames
  here read `devusr` rather than a shorter placeholder.
- **Non-`.txt` files are ignored**, which is what makes this README safe to keep
  beside the corpus.
