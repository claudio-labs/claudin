---
name: devin-provider-port-halted
description: "Devin port halted, feat/devin-provider not merging: the chisel f31 attestation is a hard blocker"
type: project
scope: providers/devin
impact: rejected
---

**Decision:** `feat/devin-provider` (commit `ec607be` pushed to origin 2026-06-06) is **not landing**. The work is preserved as a reference for any future attempt; the wire-format fixes (OAuth at `api.devin.ai/auth/cli/token`, `devin-session-token$` Basic prefix, `swe-1-6-fast` default, tenant routing, catalog-skip for `default` sentinel, curl-transport fallback) are all correct, but Devin's tier is gated server-side by `metadata.f31`, a 366-byte per-request attestation generated locally by the closed-source `chisel` Rust binary.

**Why:** Cognition rolled out f31 enforcement on Devin tier sometime before 2026-06; previous third-party clients that didn't generate f31 stopped working. Without Ghidra (we're CLI-only here) we can't extract the embedded key or algorithm.

**What changes for a teammate:**
- Don't reopen this without a Ghidra/IDA budget and a willingness to maintain it across chisel releases.
- The wire-format commits on `feat/devin-provider` are reusable if Cognition ever publishes a tier-gate alternative (e.g., a proper REST API key for Devin chat).
- Plan B if someone insists: sidecar `devin` headless and lift f31 from its outbound request per call. Functional, no RE, but Cognition can kill headless mode in any release.
- See `docs/tech/devin-provider/README.md` for the full writeup committed to main (the old `docs/tech/devin-provider-blocker.md` path this line carried until 2026-09-21 no longer exists).
- The research notes stay as history: [[devin-shares-codeium-backend]] (operationally stale — the "planned /provider devin preset" is shelved), [[devin-oauth-quirks]], [[devin-port-works-quota-blocker]], [[devin-wire-ab-procedure]] and [[devin-f31-characterization]].

**Rejected:** none recorded.

**Evidence:** What we proved in-session:
- **f31 byte-replay is rejected.** Copying a real chisel-oficial f31 byte-for-byte into a claudin request → `permission_denied` even with UA spoofed to `chisel/2026.5.26-6`. So f31 is content-bound (likely seals a body hash + nonce + machine fingerprint with an embedded key) — not a tier-presence cookie.
- **Static RE from the CLI alone is insufficient.** The 124MB binary is static-PIE, stripped, no symtab; r2 xref analysis is swamped by 3.5MB of relocations and the "mangled" names it shows are placeholder prologue-hashes, not real Rust symbols. Crypto stack identified as `aws-lc-rs`; per-request entropy via `getrandom` — **corrected 2026-06-12: it is 32B ×6 per run; the `getrandom(16)` calls recorded here are Rust `HashMap`/`RandomState` DoS seeds, not crypto input** ([[devin-f31-characterization]]); MAC fingerprint via `ip -o addr show` + `/sys/class/net/$iface/address` (no machine-id, no DMI serial). Function wrapping the MAC shell pipeline at `fcn.04235523` in the 2026.5.26-6 build.
- **No prior art exists.** Web survey (WebResearcher 2026-06-06) found zero public RE of f31 or the chisel binary. `opencode-windsurf-auth` predates f31 enforcement; `pqhaz3925/windsurf-proxy` is MITM on top of the official binary; Exafunction OSS plugins shell out to the closed language-server. Architectural pattern across Cognition products: network-facing crypto stays in closed binaries.
- **Asymmetric replay**: omitting f31 from a captured chisel body and replaying via mitm → 200; claudin sending the same shape minus f31 → 403. So the gate is `(client_identity × field_set)`; client_identity is some combination of UA + JA3/HTTP2 + IP rep.

Estimated cost to crack remaining: 4–8h Ghidra + rust-symbol-recovery script, no guarantee, and brittle to chisel updates rotating keys.
