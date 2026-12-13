import { dirname, relative, sep } from 'path'

/** `to` from the directory of the stub at `stub`, with forward slashes: what an include or a require writes. */
export function relativeFromStub(stub: string, to: string): string {
  return relative(dirname(stub), to).split(sep).join('/')
}
