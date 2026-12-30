---
name: firecrawl-ignores-the-proxy
description: Behind HTTPS_PROXY, WebSearch and WebFetch through Firecrawl connect directly and fail; open 12-30
type: project
paths:
  - "src/providers/transport/proxy.ts"
  - "src/tools/WebSearchTool/providers/firecrawl.ts"
  - "src/tools/WebFetchTool/WebFetchTool.ts"
---

**Symptom:** with `HTTPS_PROXY` set and Firecrawl in use (`FIRECRAWL_API_KEY`), its requests do not go through the proxy.
Where the proxy is the only way out, the search or the scrape fails with `ENOTFOUND` or a refused connection.

**Where:** `configureGlobalAgents` in `src/providers/transport/proxy.ts`. With a proxy it sets `axios.defaults.proxy =
false` and routes through a request interceptor on the global axios. Firecrawl makes its own instance with
`axios.create()`, which copies the defaults but not the interceptors, so axios's own proxy support is off and ours is
missing. Without a proxy the CA and mTLS agent does reach it, because there the agent is a default.

**Repro:** point `HTTPS_PROXY` and `HTTP_PROXY` at a local proxy that logs, call `configureGlobalAgents()`, then
`new FirecrawlClient({ apiKey, apiUrl: 'https://firecrawl.invalid' }).search('x')`. It fails with `ENOTFOUND` on Node 22
and `ECONNREFUSED` on Bun 1.3.11, and the proxy sees nothing.

**Status:** open, 2026-12-30, on `main` at `d6eed171` and after #442.

**Why not fixed:** it is older than the bump that turned it up. The client takes no axios instance and no agent, and a
plain default agent would lose the per-request `NO_PROXY` check that the interceptor does.
