import { describe, expect, test } from 'bun:test'
import { lsLa } from 'src/tools/shared/outputFilter/Bash/filters/ls.js'

// `ls -l` prints a device's size column as `major, minor` (`1, 3`). Read as
// a size followed by the month, the comma shifted every later column by one
// and the row came out as `[c] 10:00 null`.
function rewrite(row: string): string {
  const rule = lsLa.replace![0]!
  return row.replace(new RegExp(rule.pattern.source, 'gm'), rule.replacement)
}

describe('ls-la spec on device rows', () => {
  test('a character device keeps its own name', () => {
    expect(rewrite('crw-rw-rw- 1 root root 1, 3 Dec  2 10:00 null')).toBe('[c] null')
  })

  test('a block device keeps its own name', () => {
    expect(rewrite('brw-rw---- 1 root disk 259, 0 Dec  2 10:00 nvme0n1')).toBe('[b] nvme0n1')
  })

  test('control: a size with a decimal comma, a point or thousands separators', () => {
    expect(rewrite('-rw-r--r-- 1 u g 4,0K Dec  2 10:00 a.txt')).toBe('[-] a.txt')
    expect(rewrite('-rw-r--r-- 1 u g 1.5M Dec  2 10:00 b.bin')).toBe('[-] b.bin')
    expect(rewrite('-rw-r--r-- 1 u g 1,234,567 Dec  2 10:00 c.bin')).toBe('[-] c.bin')
  })
})
