"""mitmdump addon for scripts/bench/tokens/extract-antigravity-prompt.ts.

agy (the Antigravity CLI) has no base-URL override: daily-cloudcode-pa.googleapis.com
is compiled in. Run as `mitmdump -s <this>` between agy and the network, this addon
retargets the Code Assist host at the local stub the script started ($AGY_STUB_URL,
plain HTTP), lets the OAuth hosts through so an expired login can still refresh, and
answers every other host (telemetry) with 599, so nothing else leaves the machine.

$AGY_PASSTHROUGH_ROUTES (comma-separated paths, e.g. /v1internal:listExperiments) are
the Code Assist calls that go upstream with the login's token instead: config calls
whose real answers decide what the prompt carries. Each such exchange is appended to
$AGY_PROXY_LOG as one JSON line — path, status, both bodies — never a header.

Changing `request.host` rewrites the Host header, so the original one travels to the
stub as X-Agy-Original-Host.
"""

import json
import os
from urllib.parse import urlsplit

from mitmproxy import http

STUB_URL = os.environ.get("AGY_STUB_URL", "")
STUB_HOSTS = {h for h in os.environ.get("AGY_STUB_HOSTS", "daily-cloudcode-pa.googleapis.com").split(",") if h}
PASS_HOSTS = {"oauth2.googleapis.com", "www.googleapis.com", "accounts.google.com"}
PASSTHROUGH = tuple(p for p in os.environ.get("AGY_PASSTHROUGH_ROUTES", "").split(",") if p)
LOG = os.environ.get("AGY_PROXY_LOG", "")


def _passthrough(flow: http.HTTPFlow) -> bool:
    path = flow.request.path.split("?")[0]
    return flow.request.pretty_host in STUB_HOSTS and any(path == p for p in PASSTHROUGH)


def request(flow: http.HTTPFlow):
    host = flow.request.pretty_host
    if _passthrough(flow):
        return
    if host in STUB_HOSTS:
        if not STUB_URL:
            flow.response = http.Response.make(599, b"AGY_STUB_URL is not set", {"Content-Type": "text/plain"})
            return
        target = urlsplit(STUB_URL)
        flow.request.headers["X-Agy-Original-Host"] = flow.request.host_header or host
        flow.request.scheme = target.scheme
        flow.request.host = target.hostname
        flow.request.port = target.port
    elif host not in PASS_HOSTS:
        flow.response = http.Response.make(599, b"blocked by the agy extraction stub", {"Content-Type": "text/plain"})


def response(flow: http.HTTPFlow):
    if not LOG or not _passthrough(flow):
        return
    rec = {
        "path": flow.request.path.split("?")[0],
        "status": flow.response.status_code,
        "req_body": flow.request.get_text(strict=False) or "",
        "resp_body": flow.response.get_text(strict=False) or "",
    }
    with open(LOG, "a") as f:
        f.write(json.dumps(rec) + "\n")
