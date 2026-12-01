"""mitmdump addon that records the header block claudin sends to Antigravity's hosts.

The live counterpart of goHeaderBlock's offline check against header-blocks.json: run
`mitmdump -s <this> -p 8080`, start claudindev with HTTPS_PROXY=http://127.0.0.1:8080 and
NODE_EXTRA_CA_CERTS=~/.mitmproxy/mitmproxy-ca-cert.pem, and sign in / prompt as usual.
Everything passes through untouched — the login included, so the real account is used.

Each request to a Google host (googleapis.com, accounts.google.com) is appended to
$AGY_HEADER_LOG as one JSON line: method, HTTP version, host, path (no query) and the
headers in wire order, the Authorization value replaced by `Bearer <token>`. No body is
written: the token exchange carries the client secret and the code. Other hosts pass
silently.

scripts/bench/tokens/compare-antigravity-headers.ts diffs that file against agy's fixture.
Behind the proxy the ClientHello is the proxy agent's, not the Go-TLS agent's: that one
needs a direct capture (tcpdump on :443), which this addon cannot see.

With $AGY_BODY_LOG set, every `/v1internal:*` exchange also lands there as one JSON line
— {route, status, request (parsed), response (text, first 4 MiB; the models list is 200 KB
pretty-printed)} — in the response hook, so the answer is beside the body it answered. Only Code
Assist routes: the token exchange carries the client secret and the code, and is never written.
"""

import json
import os

from mitmproxy import http

LOG = os.environ.get("AGY_HEADER_LOG", "")
BODY_LOG = os.environ.get("AGY_BODY_LOG", "")
GOOGLE_HOSTS = ("googleapis.com", "accounts.google.com")
RESPONSE_CAP = 4 * 1024 * 1024


def _is_google(host: str) -> bool:
    return any(host == h or host.endswith("." + h) for h in GOOGLE_HOSTS)


def request(flow: http.HTTPFlow):
    if not LOG or not _is_google(flow.request.pretty_host):
        return
    headers = []
    for name, value in flow.request.headers.items(multi=True):
        if name.lower() == "authorization":
            value = "Bearer <token>"
        headers.append([name, value])
    rec = {
        "method": flow.request.method,
        "http_version": flow.request.http_version,
        "host": flow.request.pretty_host,
        "path": flow.request.path.split("?")[0],
        "headers": headers,
    }
    with open(LOG, "a") as f:
        f.write(json.dumps(rec) + "\n")


def response(flow: http.HTTPFlow):
    if not BODY_LOG or not flow.request.path.startswith("/v1internal:"):
        return
    response = flow.response
    text = response.text if response is not None else ""
    try:
        body = json.loads(flow.request.get_text() or "null")
    except ValueError:
        body = flow.request.get_text()
    rec = {
        "route": flow.request.path.split("?")[0],
        "status": response.status_code if response is not None else None,
        "request": body,
        "response": text[:RESPONSE_CAP],
    }
    with open(BODY_LOG, "a") as f:
        f.write(json.dumps(rec) + "\n")
