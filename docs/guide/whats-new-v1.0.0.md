# What's New in v1.0.0

**Release date:** 2026-12-11

`v1.0.0` is the first major release of `@nogoo9/mcp-server-cloud-fs`, completing the security, durability, and CLI hardening roadmap tracked in [Design Record 16](/designs/16-hardening-and-v1-architecture).

---

## Highlights

- **OAuth 2.1 Resource Server (`--auth external`)** — Per-request JWKS JWT verification across Bun HTTP, Node HTTP, and Bun WebSocket; RFC 9728 protected-resource metadata (`/.well-known/oauth-protected-resource` and `/mcp`); multi-IdP scope extraction (`scope`, `scp`, `permissions`); and `Mcp-Session-Id` binding to `(subject, scopeHash)`.
- **Per-session `AppKernel` & `McpServer` isolation** — Shared immutable startup state (`VirtualFS`, `StorageProvider`, compiled DLP patterns, `AuditLogger`, pre-loaded UI HTML) creates isolated per-session `McpServer` instances filtered to each client's OAuth scopes with `maxSessions` (`503`) and idle session TTL eviction (`30m`).
- **Transport preflight hardening** — Unified Host validation on loopback binds (DNS rebinding protection via `--allowed-hosts`), strict default-deny CORS and WebSocket `Origin` checks, bounded LRU `InMemoryRateLimiter` (`DEFAULT_MAX_BUCKETS = 10_000`) with `--trust-proxy`, and WebSocket `Sec-WebSocket-Protocol: mcp, bearer.<token>` auth + per-message expiry (`4401`) and rate-limit throttling (`-32029` / `1008`).
- **Stateless `--no-cache` VFS & debounced metadata** — `PassThroughCache` mode operates with zero VFS overlays (`inodes`, `dirIndex`, `tombstones`), cached writes debounce metadata persistence (`250 ms`), and tombstones automatically prune after 5 minutes.
- **Tool & CLI improvements** — `patch_file` `dryRun` preview, SHA-256 `etag` returned by `write_file` and `get_file_info`, expanded 11-pattern DLP defaults (`Private Key`, `Generic Secret`), and `--help`, `--version`, `--health-check`, `--trust-proxy`, `--allowed-hosts`, and `--max-body-bytes` CLI flags.
- **Runtime dependency upgrades** — Upgraded `zod@^4.6.6`, `minimatch@^11.0.1`, and `@modelcontextprotocol/sdk@^1.32.0`, with `"engines": { "node": ">=20" }`.

---

## Breaking Changes & Migration Guide

1. **Removed self-hosted & stub auth flags:**
   - `--auth builtin`, `--auth-client-credentials`, `--auth-enterprise-idp`, `EnterpriseAuthVerifier`, and `EnterpriseAuthOptions` have been removed. Passing those CLI flags now exits immediately with an explicit migration error.
   - **Migration:** Point clients to an external OAuth 2.1 / OIDC Identity Provider and pass `--auth external --auth-issuer <url> --auth-jwks-uri <url>` (and optionally `--auth-audience <aud>`). Use `ExternalTokenVerifier` (`verifyContext()` / `buildAuthContext()`) programmatically.
2. **Strict default-deny CORS and WebSocket `Origin` policy:**
   - When `--cors-origin` is omitted, cross-origin requests from outside `localhost` / `127.0.0.1` / `[::1]` now return `403 Forbidden` on both HTTP and WebSocket upgrades (requests with no `Origin` header still pass).
   - **Migration:** Pass repeatable `--cors-origin <origin>` flags for remote browser clients.
3. **Loopback DNS rebinding `Host` validation:**
   - When binding to `127.0.0.1`, `localhost`, or `::1`, non-loopback `Host` headers are rejected with `403` (`/healthz` and `/readyz` exempt).
   - **Migration:** Pass `--allowed-hosts <host[,host...]>` when tunneling to a local server under a custom hostname.
4. **`move_file` gated behind `--enable-delete` and dual OAuth scope:**
   - `move_file` deletes its source object and is now only registered when `--enable-delete` is enabled (matching `delete_file` and shell `rm`/`mv`), and requires **both** `cloud-fs:write` and `cloud-fs:delete`.
5. **Least-privilege OAuth scopes on `presigned`, `resources`, and `shell`:**
   - `get_presigned_url(operation="put")` requires `cloud-fs:write` (or `cloud-fs:admin`).
   - `resources/read` requires `cloud-fs:read` for objects and `cloud-fs:search` for directory/root listings.
   - `shell` enforces per-command scopes across all 19 commands and `<` / `>` / `>>` redirections.
6. **Fail-closed `expected_etag` checks:**
   - Passing `expected_etag` to `edit_file` or `patch_file` when no object ETag is available now returns an error instead of silently overwriting.
7. **Node.js `>= 20` & native `node:http`:**
   - `express` is no longer used or needed; Node.js HTTP uses built-in `node:http`.
8. **Non-zero exit on shutdown flush failure:**
   - `SIGTERM` / `SIGINT` / `EOF` shutdown now exits with code `1` if flushing dirty cache entries fails.
