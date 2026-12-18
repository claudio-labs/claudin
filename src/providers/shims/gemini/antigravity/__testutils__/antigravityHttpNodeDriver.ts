/**
 * Run under node by antigravityHttp.node.test.ts: Bun's node:http does not
 * write headers the way Node's does, and `bin/claudin` runs on Node. A local
 * TCP server records the raw request heads; the last stdout line is the
 * report.
 */
import { Agent, request } from 'node:http'
import { createServer, type Socket } from 'node:net'
import { gzipSync } from 'node:zlib'
import { antigravityFetch } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'

const heads: string[] = []
const bodies: string[] = []
const sockets = new Set<Socket>()
const gzipped = gzipSync(Buffer.from('{"cloudaicompanionProject":"p"}'))
let served = 0

const server = createServer(sock => {
  sockets.add(sock)
  let buf = Buffer.alloc(0)
  sock.on('data', (data: Buffer) => {
    buf = Buffer.concat([buf, data])
    let end = buf.indexOf('\r\n\r\n')
    while (end !== -1) {
      const head = buf.subarray(0, end).toString('latin1')
      const length = Number(/\r\nContent-Length: (\d+)/i.exec(head)?.[1] ?? 0)
      if (buf.length < end + 4 + length) return
      heads.push(head)
      bodies.push(buf.subarray(end + 4, end + 4 + length).toString('base64'))
      buf = buf.subarray(end + 4 + length)
      served++
      if (served === 1) {
        sock.write(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: ${gzipped.length}\r\n\r\n`,
        )
        sock.write(gzipped)
      } else {
        const event = 'data: {"response":{"candidates":[]}}\r\n\r\n'
        sock.write(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${event.length.toString(16)}\r\n${event}\r\n0\r\n\r\n`,
        )
      }
      end = buf.indexOf('\r\n\r\n')
    }
  })
})

await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
const port = typeof address === 'object' && address ? address.port : 0
const agent = new Agent({ keepAlive: true })
const deps = { request, agentFor: () => agent }
const userAgent = 'antigravity/cli/1.6.0 (aidev_client; os_type=linux; arch=amd64; cl=1046865824; auth_method=consumer)'
// Past the 1 KB agy gzips from, as a model call always is.
const modelCall = JSON.stringify({ request: { contents: 'x'.repeat(2048) } })

const first = await antigravityFetch(
  {
    method: 'POST',
    url: `http://127.0.0.1:${port}/v1internal:loadCodeAssist`,
    userAgent,
    authorization: 'Bearer t0k',
    body: '{"metadata":{"ideType":"ANTIGRAVITY"}}',
  },
  deps,
)
const firstBody = await first.text()
const firstEncoding = first.headers.get('content-encoding')
const firstLength = first.headers.get('content-length')

const second = await antigravityFetch(
  {
    method: 'POST',
    url: `http://127.0.0.1:${port}/v1internal:streamGenerateContent?alt=sse`,
    userAgent,
    authorization: 'Bearer t0k',
    body: modelCall,
  },
  deps,
)
const secondBody = await second.text()

agent.destroy()
server.close()
console.log(
  JSON.stringify({
    heads,
    bodies,
    modelCall,
    sockets: sockets.size,
    firstStatus: first.status,
    firstBody,
    firstEncoding,
    firstLength,
    secondStatus: second.status,
    secondType: second.headers.get('content-type'),
    secondBody,
  }),
)
