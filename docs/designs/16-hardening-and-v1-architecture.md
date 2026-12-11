# Cloud FS Hardening & v1.0.0 Architecture

* **Author:** Eterna2
* **Status:** Approved
* **Date:** 2026-12-10

---

## Overview

`nogoo9/mcp-server-cloud-fs` (`v0.7.0`) is an MCP server, interactive shell (`cloud-fs`), and programmatic library that exposes cloud object storage (AWS S3, Azure Blob Storage, Google Cloud Storage, SQLite, and in-memory) through a POSIX-like Virtual Filesystem (`VirtualFS`).

This design covers a two-release hardening roadmap—a non-breaking `v0.7.1` patch followed by a breaking `v1.0.0` major release (skipping an intermediate `v0.8.0`)—to resolve GitHub issues [#28](https://github.com/nogoo9/mcp-server-cloud-fs/issues/28)–[#36](https://github.com/nogoo9/mcp-server-cloud-fs/issues/36) and all items in [#37](https://github.com/nogoo9/mcp-server-cloud-fs/issues/37) except CLI `MultiProvider` startup flags (deferred to a future config-file schema).

## The Problem

An audit of `v0.7.0` identified four groups of defects:

1. **Security boundary gaps ([#28](https://github.com/nogoo9/mcp-server-cloud-fs/issues/28), [#29](https://github.com/nogoo9/mcp-server-cloud-fs/issues/29), [#30](https://github.com/nogoo9/mcp-server-cloud-fs/issues/30), [#31](https://github.com/nogoo9/mcp-server-cloud-fs/issues/31), [#32](https://github.com/nogoo9/mcp-server-cloud-fs/issues/32)):**
   * Path normalization in `src/path-utils.ts` allows `..` underflow above root prefixes, while MCP Resources (`src/resources/index.ts`), shell `cd`/`resolve`, and `jq` allow sibling-prefix bypasses, bucket-root probing, or prototype chain access.
   * HTTP and WebSocket transports parse `--auth` and `--rate-limit` flags without enforcing them, reflect arbitrary `Origin` headers in production when `--cors-origin` is empty, accept any WebSocket `Origin`, omit security headers on 400/404 responses, and share one `McpServer` across concurrent sessions (preventing per-session OAuth scope enforcement).
   * `get_presigned_url` grants upload (`operation: "put"`) URLs under `cloud-fs:read`, `AuditLogger` marks caught tool errors (`{ isError: true }`) as `success: true`, grep/AI-native tools allow ReDoS and unbounded memory reads, CI uses mutable action tags, and `bun audit` reports 111 dependency advisories (2 critical, 39 high).
2. **Silent data loss and corruption ([#33](https://github.com/nogoo9/mcp-server-cloud-fs/issues/33)):**
   * Moving a file onto itself (`move_file` / `mv`) deletes the file; `patch_file` corrupts unified diffs containing interleaved context lines and empty-file inserts; `edit_file` treats `$` sequences in `newText` as replacement tokens; `restore_version` leaves stale cached data in `VirtualFS`.
   * `--no-cache` (`PassThroughCache`) fires unawaited `void putObject()` uploads while leaking cache-miss and metadata buffers in memory, and debounced cache stores (`MemoryStore`, `FilesystemStore`, `RedisStore`) clear dirty entries before uploads succeed—silently dropping failed writes.
3. **Runtime crashes and internal duplication ([#34](https://github.com/nogoo9/mcp-server-cloud-fs/issues/34), [#35](https://github.com/nogoo9/mcp-server-cloud-fs/issues/35)):**
   * `FileAuditSink` and `AzureProvider` call `require()` inside an ESM (`"type": "module"`) package, crashing on Node.js.
   * S3, Azure, and GCS error mappers only wrap `getObject()`; CLI numeric flags lack validation; `src/index.ts` duplicates `src/bootstrap.ts`; `src/server.ts` hardcodes `"0.4.0"`; and `bun run test` skips 5 unit test files (44 tests).
4. **Documentation and manifest drift ([#36](https://github.com/nogoo9/mcp-server-cloud-fs/issues/36)):**
   * `README.md`, `CLAUDE.md`, `server.json`, and VitePress guides advertise unimplemented features (`--auth builtin`, Redis rate limiting, DNS rebinding protection, extra DLP patterns) alongside stale tool counts, CLI flags, and SDK signatures.

## Goals

### Release 1: `v0.7.1` (Non-Breaking Patch — Branch `fix/v0.7.1`)

* Close all path-confinement bypasses (`#28`, `#32`) across `path-utils.ts`, MCP Resources, shell `cd`/`resolve`, and `jq`.
* Fix the identified silent data-loss and corruption bugs (`#33`) across `move_file`/`mv`, `patch_file`, `edit_file`, `restore_version`, `VirtualFS` (`invalidate`, `copy`, `list`, `stat`), `PassThroughCache` (memory leak fix and tracked/awaited flushes), cache store `doFlush()` failure retention, `SqliteProvider`, `S3Provider`, `ai-native.ts`, and `find -type d`.
* Fix Node.js ESM `require()` crashes, apply provider error mappers across all provider operations, and validate CLI numeric flags (`#34`).
* Fix audit error reporting, unify audit + DLP middleware order with `redactionCount` and `args` redaction, cap regex complexity and `grep` concurrency/object size, bound `get_file_schema` and `summarize_file` to 64 KB range reads, and add security headers to HTTP 400/404 responses (`#30`, `#37`).
* Replace `express` in Node HTTP transport with native `node:http`, override `cross-spawn@^7.1.0`, and apply non-breaking patch updates to clear both critical `bun audit --prod` advisories (`0 critical`, `#31`), pin CI GitHub Actions to commit SHAs (`#30`), and add Node.js `dist/index.js` E2E verification.
* Consolidate `src/index.ts` on `buildVfs()`, deduplicate tool helpers, read version from `package.json` at runtime, export DLP/scope helpers in `src/lib.ts`, and include all unit tests in `bun run test` (`#35`).

### Release 2: `v1.0.0` (Breaking Major — Branch `feat/v1.0.0`)

* Enforce strict default-deny transport defaults: reject non-localhost CORS without `--cors-origin`, reject disallowed WebSocket `Origin` upgrades (`403`), gate `move_file` behind `--enable-delete`, enforce `cloud-fs:write` on `get_presigned_url(operation="put")`, and reject `expected_etag` when no ETag is available (`#29`, `#30`, `#33`).
* Remove unimplemented auth stubs (`--auth builtin`, `--auth-client-credentials`, `--auth-enterprise-idp`, standalone `EnterpriseAuthVerifier`) with explicit migration errors, and ship an OAuth 2.1 Resource Server (`--auth external` + RFC 9728 metadata + per-request JWT verification + per-session `McpServer` instances sharing `AppKernel` state with scope filtering across HTTP and WebSocket) (`#29`).
* Wire bounded `InMemoryRateLimiter` (including per-WS-message throttling and `--trust-proxy`), localhost DNS rebinding `Host` validation, and complete default DLP patterns (`Private Key`, `Generic Secret`) (`#29`, `#30`).
* Implement true stateless `--no-cache` pass-through in `VirtualFS` (zero overlay/metadata maps, awaited writes), debounced metadata persistence with tombstone pruning, and non-zero exit on shutdown flush failure (`#33`, `#37`).
* Add `patch_file` `dryRun`, return `etag` from `write_file` and `get_file_info`, and add CLI `--help`, `--version`, and `--health-check` modes (`#37`).
* Upgrade runtime dependencies (`zod@^4.6.6`, `minimatch@^11.0.1`, and `@modelcontextprotocol/sdk@^1.32.0`, with explicit `engines.node >= 20`) (`#31`) and reconcile `README.md`, `CLAUDE.md`, `server.json`, design docs, and VitePress guides (`#36`).

## Non-Goals

* An intermediate `v0.8.0` minor release between `v0.7.1` and `v1.0.0`.
* Implementing a self-hosted `--auth builtin` OAuth 2.1 Authorization Server (DCR, PKCE consent UI, token issuance).
* Keeping dead `--auth-client-credentials` / `--auth-enterprise-idp` CLI flags or a separate `EnterpriseAuthVerifier` class.
* Building a custom Redis distributed rate limiter inside the MCP server (multi-replica HTTP/WS deployments rely on ingress/gateway rate limiting).
* CLI `MultiProvider` mixed-scheme startup flags (deferred until a structured config-file format is designed; programmatic `MultiProvider` in `src/lib.ts` remains supported).
* Distributed multi-node VFS cache coherence across replicas (multi-replica HTTP/WS deployments run with `--no-cache`).

## Open Questions

* **Question 1 (`zod` v4 under `exactOptionalPropertyTypes` — Resolved):** `v1.0.0` upgrades to `zod@^4.6.6` (clearing `GHSA-mrhx-c7xc-m3w5`) and adds explicit `| undefined` annotations on optional tool-schema types where `tsconfig.json` (`exactOptionalPropertyTypes: true`) requires them. Upstream-only cloud-SDK transitive advisories without a patched upstream release (such as `@google-cloud/storage` -> `form-data`) are tracked by GHSA ID in `CHANGELOG.md`.

## Critical User Journeys (CUJs)

### CUJ 1: Confined File & Resource Access Across Prefixed Roots (`v0.7.1`)

* **Given**: The server is configured with a prefixed root (such as `s3://my-bucket/team-a`), with `--enable-dlp` and `--audit-log` enabled.
* **When**: A client calls a tool, reads an MCP Resource (`cloud-fs://...`), or runs shell `cd` / `jq` with traversal payloads (`../team-b/secret`, sibling-prefix URIs `s3://my-bucket/team-a-private/key`, `\0` bytes, or `__proto__`).
* **Then**: Every path and key resolves strictly inside `team-a`, traversal/prototype attempts fail closed, valid resource reads pass through DLP sanitization, and denied calls are recorded in the audit log with `success: false`.

### CUJ 2: Safe Edits, Patches, Moves, and Version Restores Without Data Loss (`v0.7.1` -> `v1.0.0`)

* **Given**: An agent reads or writes a file (`read_text_file`, `write_file`, `get_file_info`), obtains its SHA-256 `etag`, and modifies or restores objects across repeated edits or version restores.
* **When**: The agent applies unified diffs (`patch_file`, including `@@ -0,0 +1,N @@` or `dryRun` in `v1.0.0`), edits text containing `$&`/`$1` (`edit_file`), moves a file onto itself (`move_file` / `mv`), or restores a prior version (`restore_version`).
* **Then**: Self-moves succeed as a non-destructive no-op after verifying source existence without deleting the source object, unified diffs preserve interleaved context and validate lines, `$` sequences stay literal, `restore_version` invalidates stale cache entries, and stale `expected_etag` writes fail with an explicit conflict message.

### CUJ 3: Remote Multi-Session HTTP/WebSocket Access Under OAuth 2.1 Scopes (`v1.0.0`)

* **Given**: The server runs on a remote host with `--transport http` or `--transport ws`, `--auth external --auth-jwks-uri <url> --auth-issuer <url> --auth-audience <aud>`, `--cors-origin https://app.example.com`, and `--rate-limit 60`.
* **When**: Concurrent clients connect with distinct OAuth tokens (`cloud-fs:read` vs. `cloud-fs:write` vs. `cloud-fs:admin`), expired tokens, disallowed browser `Origin` headers, or high request rates.
* **Then**: Each session receives an isolated `McpServer` filtered to its token scopes (`tools/list` and `resources/read`), `get_presigned_url(operation="put")` rejects read-only tokens, unauthenticated/expired requests return `401` with RFC 9728 `WWW-Authenticate` metadata, disallowed CORS/WS origins return `403`, and excess requests return `429` with `Retry-After`.

### CUJ 4: Durable `--no-cache` Writes and Fault-Tolerant Cached Flush (`v0.7.1` -> `v1.0.0`)

* **Given**: The server runs either with `--no-cache` or with cached write-back (`memory`, `fs`, or `redis`) under transient cloud storage errors.
* **When**: Files are written, read, flushed on debounce, or flushed on `SIGTERM`/`SIGINT`.
* **Then**: `--no-cache` writes await `StorageProvider.putObject()` before returning success (and bypass VFS overlays in `v1.0.0`), failed cached flushes retain their dirty state instead of discarding writes, and failed shutdown flushes exit non-zero after logging the affected keys.

### CUJ 5: Node.js ESM Deployment, Preflight Health Check, and Accurate Audit/DLP Telemetry (`v0.7.1` -> `v1.0.0`)

* **Given**: An operator runs the built package under Node.js (`node dist/index.js`) with `--audit-log-file`, `--enable-dlp`, `--security-headers`, or `--health-check`.
* **When**: The operator runs `cloud-fs-mcp --version`, `--help`, or `--health-check`, or invokes tools over Node.js HTTP transport.
* **Then**: `--version` and `--help` exit `0` on `stdout`, `--health-check` prints root diagnostics and exits `0`/`1`, Node.js starts without `require()` ESM errors (`FileAuditSink`, `AzureProvider`, native `node:http` transport), and audit logs capture `sessionId`, token `sub`, `redactionCount`, and redacted arguments.

---

## Technical Plan (Architecture)

The architecture spans two staged releases (`fix/v0.7.1` off `v0.7.0` HEAD [`c3260f3`](https://github.com/nogoo9/mcp-server-cloud-fs/commit/c3260f3), then `feat/v1.0.0` off post-`v0.7.1` `main`) built around four subsystems: path confinement, VFS/cache durability, an ordered tool/resource middleware pipeline, and a shared transport security + per-session `AppKernel` layer.

```mermaid
flowchart TD
  Client["MCP Client (STDIO / HTTP / WS)"] --> Preflight["Transport Preflight (Host, CORS/Origin, Rate Limit, OAuth JWT)"]
  Preflight -->|"v1.0.0 session factory"| Session["Per-Session McpServer (grantedScopes, sessionId, sub)"]
  Session --> Pipeline["Unified Tool & Resource Pipeline (Scope Check -> Handler -> DLP -> Audit)"]
  Pipeline --> Confinement["src/path-utils.ts (resolveToolPath + Boundary & Traversal Guards)"]
  Confinement --> VFS["VirtualFS (Shared AppKernel: Cached Write-Back or Stateless Pass-Through)"]
  VFS --> Store["StorageProvider (S3 / Azure / GCS / SQLite / Memory)"]
```

### 1. Path Confinement & Shell Isolation (`v0.7.1` — `#28`, `#32`)

All path resolution—tools, MCP Resources, and shell commands—routes through `src/path-utils.ts`:

* **`normalizeKey()` & `resolveToolPath()` (`src/path-utils.ts`):** Reject inputs containing null bytes (`\0`) or backslashes (`\`) immediately. During segment normalization, track depth and throw `"Access denied: path is outside allowed roots"` whenever a `..` segment attempts to pop an empty stack (eliminating root underflow on whole-bucket roots). Keep `withinRoot` boundary checks (`key === root.prefix || key.startsWith(root.prefix + "/")`) on every resolved key.
* **MCP Resources (`src/resources/index.ts`):** Replace raw `cloudPath.startsWith(rootUri)` checks with `resolveToolPath(ctx.roots, cloudPath)` so sibling prefixes (`s3://b/pub` vs. `s3://b/public-secret`) and `..` segments are rejected identically to tools. Route resource handlers through the same DLP, audit, and (`v1.0.0`) scope wrapper as tools.
* **Shell path resolution (`src/tools/shell/resolve.ts`, `cd.ts`, `jq.ts`):**
  * In `resolveShellPath()`, treat leading `/` paths as root-relative (`path.replace(/^\/+/, "")`) even when `cwd` is non-empty, instead of building `${cwd}//path`.
  * In `cd.ts`, reuse `resolveShellPath()` (`src/tools/shell/resolve.ts`) to resolve `.`/`..` within root boundaries, clamp `cd ..` when at `cwd === ""`, and pass the resolved `root.prefix`-qualified prefix to `ctx.vfs.list()`.
  * In `jq.ts`, guard property traversal with `Object.hasOwn(current, sub)` and explicitly block `__proto__`, `constructor`, and `prototype`.

### 2. Data Integrity, VFS, & Cache Durability (`v0.7.1` & `v1.0.0` — `#33`, `#37`)

* **Tool-level fixes (`v0.7.1`):**
  * `move_file` (`src/tools/move.ts`) and shell `mv` (`src/tools/shell/commands/mv.ts`): verify source existence and return a non-destructive no-op (`"Source and destination are identical; no changes made"`) when `(srcRoot.scheme, srcRoot.bucket, srcKey)` equals `(dstRoot.scheme, dstRoot.bucket, dstKey)` before `remove()` can run.
  * `edit_file` (`src/tools/write.ts`): replace `content.replace(oldText, newText)` with `content.replace(oldText, () => newText)` so `$&`/`$$`/`$1` stay literal.
  * `patch_file` (`src/tools/patch.ts`): rewrite `applyUnifiedDiff()` to walk hunk lines sequentially (` `, `-`, `+`), handle empty-file inserts (`@@ -0,0 +1,N @@` where `oldStart === 0`), verify context/`-` lines against file content, and enforce bounds in both `applyUnifiedDiff` and `applyLineReplace`. Add `dryRun` preview parity in `v1.0.0`.
  * `restore_version` (`src/tools/versioning.ts`): call `await ctx.vfs.invalidate(root, key)` after `restoreObjectVersion()` so subsequent reads see the restored object.
  * `find -type d` (`src/tools/shell/commands/find.ts`): derive unique directory prefixes from returned flat keys and trailing-slash markers.
  * `SqliteProvider` (`src/providers/sqlite.ts`) & `S3Provider` (`src/providers/s3.ts`): escape `%`, `_`, and `\` with `ESCAPE '\'` in SQLite `LIKE` prefix queries; URL-encode each key segment in S3 `CopySource`.
* **ETag consistency (`v0.7.1` -> `v1.0.0`):**
  * In `v0.7.1`, when `vfs.get()` populates the cache on a cache miss, it records a `VfsStat` entry in `inodes` (size, computed SHA-256 `etag`, and inferred or provider `contentType`). If `VirtualFS.stat()` hits `cache.get()` without an inode entry, it computes SHA-256 `etag`, infers `contentType`, and falls back to `provider.headObject()` for authoritative metadata instead of fabricating `lastModified: new Date()` and dropping `etag`.
  * In `v1.0.0`, `edit_file` and `patch_file` fail closed when `expected_etag` is passed and `stat.etag` is unavailable (with an actionable error explaining how to obtain an ETag or omit `expected_etag`), while `write_file` and `get_file_info` surface the SHA-256 `etag`.
* **VFS & Cache durability (`v0.7.1` -> `v1.0.0`):**
  * *`v0.7.1` (backwards-compatible `CacheStore` signatures):* Add `VirtualFS.invalidate(root, key)` (clears cache entry, inode, and dirIndex entry). Fix `VirtualFS.copy()` to compare `srcRoot.scheme === dstRoot.scheme && srcRoot.bucket === dstRoot.bucket` and flush dirty source entries before server-side copy; fix `VirtualFS.list()` `dKey` prefix boundary matching. Reduce `PassThroughCache` to a stateless no-op (`readonly isPassThrough = true`, removing `pending`); in `VirtualFS.put()`, check `cache.isPassThrough` to await `provider.putObject()` directly (skipping `cache.set()`, `cache.markDirty()`, and `persistMetadata()`), and skip `cache.set()` on cache-miss reads when `cache.isPassThrough` is true. Add optional non-breaking `CacheStore.writeDirty?(cacheKey, root, key, value)` preferred by `VirtualFS.put()`. In `MemoryStore`, `FilesystemStore`, and `RedisStore`, retain failed `dirtyMap` entries in `doFlush()`, validate `syncDebounceMs < cacheTtlMs` at CLI startup, skip TTL eviction in `get()` for dirty keys in Memory/Filesystem stores, and in `RedisStore.writeDirty()` write dirty payloads with `SET` (no TTL) until `doFlush()` succeeds before applying `EXPIRE`.
  * *`v1.0.0` (stateless `--no-cache` + debounced VFS persistence):* Extend the `cache.isPassThrough` branch in `VirtualFS` to also skip `inodes`, `dirIndex`, and `tombstones` (zero overlay state). In cached mode, debounce `persistMetadata()`, prune expired tombstones, rely on existing `expected_etag` optimistic concurrency for RMW conflicts, and exit non-zero (`process.exit(1)`) when `flushAndExit()` fails on `SIGTERM`/`SIGINT`.

### 3. Unified Tool/Resource Middleware, Bounded Reads, & Runtime Fixes (`v0.7.1` & `v1.0.0` — `#30`, `#34`, `#35`, `#37`)

* **Ordered middleware pipeline (`src/server.ts`, `src/middleware/dlp.ts`, `src/middleware/audit.ts`):**
  * Replace the three stacked `(server as any).registerTool` monkey-patches with one shared core pipeline helper (`runWithMiddleware`) wrapped by two thin adapters: (a) a single tool adapter wrapping `server.registerTool` (covering `registerAppTool` automatically because `registerAppTool` delegates to `server.registerTool`, preventing double DLP/audit execution), and (b) a resource adapter wrapping `server.registerResource` (`src/resources/index.ts`) for `{ contents: [...] }` return shapes.
  * Execution order per call: **Scope check** -> **Tool/Resource handler** -> **DLP sanitization** (recording `redactionCount`, cloning/validating regexes in `sanitizeContent()` in a single pass) -> **Audit log** (inspecting `result.isError` for tool calls to set `success: false`, sanitizing sensitive `args` via DLP, and recording `event: "tool_invocation" | "resource_read"`, optional `resourceUri`, `redactionCount`, `sessionId`, and principal `sub`).
  * In `v1.0.0`, add `Private Key` and bounded `Generic Secret` patterns to `DEFAULT_DLP_PATTERNS`.
* **Bounded AI-native & grep I/O (`v0.7.1` — `#30`, `#37`):**
  * `get_file_schema` and `summarize_file` (`src/tools/ai-native.ts`): short-circuit `stat.size === 0` (avoiding `416` range errors), read at most `[0, 65535]` bytes (plus a second bounded `[max(0, size - 65536), size - 1]` tail read in `summarize_file` when `size > 65536`), trim incomplete trailing UTF-8 bytes and partial final line on head slices, trim incomplete leading UTF-8 continuation bytes (`0x80–0xBF`) and partial first line on tail slices in `summarize_file`, parse `.tsv` with `\t` and `.jsonl` line-by-line, report `sampledLineCount` (omitting total `lineCount`) when `truncated: true`, and return structured `{ format: "json", truncated: true, sampledBytes, totalBytes }` on `> 64 KB` JSON in `get_file_schema` instead of false `"Invalid JSON"`.
  * `grep_file` / `grep_files` (`src/tools/extended.ts`, `src/tools/shell/commands/grep.ts`): reject nested-quantifier ReDoS patterns before compiling `RegExp`, enforce `ctx.grepMaxObjects` as a hard ceiling, cap per-object byte size before `vfs.get()`, bound download concurrency (e.g. pool of 8), and support early pagination cutoff in `S3Provider.listObjects()`.
* **ESM, provider errors, CLI consolidation & tests (`v0.7.1` — `#34`, `#35`):**
  * Replace `require("node:fs")` in `FileAuditSink` with static ESM `"node:fs"` buffered `WriteStream` + `close()`; replace `require("@azure/identity")` in `AzureProvider` with `createRequire(import.meta.url)` to keep the constructor synchronous.
  * Wrap all methods (`putObject`, `deleteObject`, `copyObject`, `headObject`, `listObjects`, `createPrefix`) in `S3Provider`, `AzureProvider`, and `GcsProvider` with `mapS3Error`/`mapAzureError`/`mapGcsError`.
  * Extend `BootstrapResult` (`src/bootstrap.ts`) to return `provider` and a full `close()` cleanup hook; reuse `buildVfs()` and a prefix-aware `seedDemoContent()` in both `src/index.ts` and `src/cli-tui.ts`.
  * Validate CLI numeric flags (`Number.isFinite` + range + missing-arg checks). Switch `src/index.ts` shebang from `#!/usr/bin/env bun` to `#!/usr/bin/env node` and read `package.json` version at runtime via `dirname(fileURLToPath(import.meta.url))` for full Node.js `>=20.0.0` compatibility (keeping `tsconfig.build.json` output at `dist/index.js`). Export DLP and scope-filtering helpers in `src/lib.ts`. Fix `package.json` `test` script to run all unit test files.

### 4. Transport Security, Native `node:http`, & OAuth 2.1 Resource Server (`v0.7.1` & `v1.0.0` — `#29`, `#31`, `#36`, `#37`)

* **Transport & CVE cleanup (`v0.7.1`):**
  * Replace `express` in `createNodeHttpTransport` (`src/transports/http.ts`) with Node's built-in `node:http` `createServer` + a bounded JSON body parser (~35 LOC) that skips `GET`/`DELETE`, caps `POST /mcp` bodies at hardcoded `10 MB` (`DEFAULT_MAX_BODY_BYTES = 10_485_760`; CLI `--max-body-bytes` added in `v1.0.0`), returns `413 Payload Too Large` on overflow or `400 Bad Request` on invalid JSON, and feeds `StreamableHTTPServerTransport.handleRequest(req, res, body)`. Add `"cross-spawn": "^7.1.0"` to `package.json` `"overrides"` (clearing both critical `bun audit --prod` advisories while keeping zero new runtime dependencies).
  * Apply `finalize()` security headers to `400`/`404` responses in `http.ts`. Pin all GitHub Actions in `.github/workflows/ci.yml` to commit SHAs, add a built Node.js `dist/index.js` E2E test, and gate `v0.7.1` CI on `bun audit --prod --audit-level=critical` (`0 critical` runtime advisories).
* **Breaking transport defaults & OAuth 2.1 Resource Server (`v1.0.0`):**
  * Narrow `TransportOptions.auth` to `"none" | "external"`. Require BOTH `--auth-issuer` (for JWT `iss` validation and RFC 9728 `authorization_servers`) and `--auth-jwks-uri` when `--auth external` is set, plus optional `--auth-audience`. Fail fast with explicit migration messages if removed `--auth builtin`, `--auth-client-credentials`, or `--auth-enterprise-idp` flags are passed. Merge `EnterpriseAuthVerifier` into `ExternalTokenVerifier` and normalize `scope`, `scp` (`string | string[]`), and `permissions` claims.
  * Extract a shared HTTP/upgrade preflight pipeline (`src/transports/middleware.ts`) used by Bun HTTP, Node HTTP, and Bun WebSocket:
    1. **DNS rebinding `Host` check** on loopback binds (`403` on disallowed `Host`, configurable via `--allowed-hosts`; `/healthz` and `/readyz` exempt).
    2. **Strict CORS / WS `Origin` check:** default-deny outside localhost when `--cors-origin` is empty (with startup warning when binding non-loopback without `--cors-origin`).
    3. **Bounded `InMemoryRateLimiter`:** `maxBuckets` eviction cap (`DEFAULT_MAX_BUCKETS = 10_000`), `--trust-proxy` IP resolution, JWT `sub` keying when authenticated, per-WS-message throttling (returning JSON-RPC error `-32029` `"Rate limit exceeded"` and closing with `1008` after `10` consecutive throttled messages), and `destroy()` on `transport.stop()`.
    4. **OAuth 2.1 Resource Server enforcement:** serve `GET /.well-known/oauth-protected-resource` (and `/mcp` path variant) per RFC 9728; verify bearer tokens and `exp` on every HTTP request (`401` + `WWW-Authenticate`) and via `Authorization: Bearer <token>` or RFC 6455 `Sec-WebSocket-Protocol: mcp, bearer.<token>` on WS upgrade (echoing only `"mcp"` in the `101` response header, never the token) plus per-message `exp` checks on active WS sessions (closing with `4401` `"Token expired"`); bind `Mcp-Session-Id` to `(sub, scopeHash)` and return `403` on mismatch.
  * **Per-session `AppKernel` factory:** Refactor `createMcpServer()` to share immutable startup resources (`AppKernel`: `VirtualFS`, `StorageProvider`, compiled DLP patterns, `AuditLogger`, pre-loaded `shell-app.html`) while building per-session `McpServer` instances sharing `AppKernel` state filtered by `grantedScopes` (plus runtime handler checks for `get_presigned_url` `operation: "put"` -> `cloud-fs:write`, `move_file` -> `cloud-fs:write` + `cloud-fs:delete` gated behind `--enable-delete`, `resources/read` -> `cloud-fs:read` and `cloud-fs:search` for listings, and full per-command `shell` scope checks across all 19 registered commands: `cloud-fs:read` [`<`, `cat`, `head`, `tail`, `wc`, `diff`, `jq`, `stat`, `grep` file], `cloud-fs:search` [`ls`, `find`, `du`, `cd`, `grep` directory/`-r`], `cloud-fs:write` [`>`, `>>`, `tee`, `mkdir`, `touch`, `cp`], and `cloud-fs:delete` [`rm`, `mv`], with `cp` and `>>` also requiring `cloud-fs:read` and `mv` requiring `cloud-fs:write`). Track active sessions with `maxSessions` (`100`), idle TTL eviction (`1_800_000 ms`), and `sessionServer.close()` in both Bun and Node `stop()`.
  * **CLI UX & Docs (`v1.0.0` — `#36`, `#37`):** Parse `--help`, `--version` (exiting `0` before positional root checks), and `--health-check` (running `checkHealth` across roots and exiting `0`/`1` without starting a transport) in `src/index.ts` and `src/cli-tui.ts`. Reconcile `README.md`, `CLAUDE.md`, `server.json`, VitePress guides, and register `docs/designs/16-hardening-and-v1-architecture.md` in `docs/.vitepress/config.mts`.

---

## Alternatives Considered

### Alternative A: Three-Release Train (`v0.7.1` -> `v0.8.0` -> `v1.0.0`)

* **Pros**: Keeps feature additions (`#37`) in a separate `v0.8.0` minor release before breaking `v1.0.0` defaults.
* **Cons**: Forces operators through three consecutive upgrade and migration boundaries on a pre-1.0 package and splits security and durability fixes across three release cycles.
* **Reason for Rejection**: A two-release split (`v0.7.1` non-breaking patch -> `v1.0.0` breaking major) delivers urgent security/data-loss fixes immediately while consolidating all breaking changes into one migration guide.

### Alternative B: Self-Hosted `--auth builtin` OAuth 2.1 Authorization Server

* **Pros**: Allows running HTTP/WS deployments with OAuth 2.1 login without an external Identity Provider.
* **Cons**: `@modelcontextprotocol/sdk`'s `mcpAuthRouter` is Express-only (incompatible with Bun HTTP and WebSocket transports), lacks persistent client/user/token storage, and places user authentication, consent UI, and token lifecycle liability inside a cloud-storage proxy.
* **Reason for Rejection**: The server should act solely as an OAuth 2.1 Resource Server (`--auth external` + RFC 9728 metadata), delegating token issuance to established IdPs.

### Alternative C: Keeping `--auth-client-credentials`, `--auth-enterprise-idp`, and Standalone `EnterpriseAuthVerifier`

* **Pros**: Preserves documented v0.5 CLI flags and exported verifier class names.
* **Cons**: `--auth-client-credentials` is dead code with no backend handler, `EnterpriseAuthVerifier` merely forwards to `ExternalTokenVerifier.verify()` without ID-JAG/RFC 8693 logic, and `--auth-enterprise-idp` passes a base URL where `jose` requires a JWKS URI.
* **Reason for Rejection**: Merging into `ExternalTokenVerifier` with `scope`/`scp`/`permissions` claim normalization eliminates stub code while supporting Entra ID, Okta, and Auth0 directly.

### Alternative D: Invocation-Only Scope Checks on One Shared `McpServer`

* **Pros**: Avoids changing `ManagedTransport.start(server)` and avoids creating per-session `McpServer` instances.
* **Cons**: `@modelcontextprotocol/sdk` expects a single transport per `McpServer` instance, and registration-time `tools/list` filtering per session (advertised in v0.7.0) cannot work when all sessions share one server.
* **Reason for Rejection**: A shared `AppKernel` with per-session `McpServer` instances provides both `tools/list` filtering and transport isolation without duplicating VFS, provider, or schema state.

### Alternative E: Built-In Redis Distributed Rate Limiter

* **Pros**: Synchronizes rate-limit counters across horizontally scaled stateless HTTP/WS pods (`--no-cache`).
* **Cons**: Adds Redis Lua/atomicity complexity, fail-open vs. fail-closed failure modes, and new test surface for an architecture whose primary target is single-instance per-process VFS.
* **Reason for Rejection**: Multi-replica HTTP/WS deployments handle global rate limiting at their ingress/API gateway, while the server enforces a bounded `InMemoryRateLimiter` per process.

### Alternative F: Keeping `express` in `createNodeHttpTransport`

* **Pros**: Avoids rewriting Express middleware and route registration in `src/transports/http.ts`.
* **Cons**: Pulls in `proxy-addr` (carrying a critical IP-spoofing CVE in `bun audit`) and relies on a framework listed only in `devDependencies` even though `@modelcontextprotocol/sdk`'s `StreamableHTTPServerTransport` works directly on Node's `node:http` `(IncomingMessage, ServerResponse)`.
* **Reason for Rejection**: Native `node:http` eliminates the `proxy-addr` critical CVE and removes an unnecessary runtime framework dependency.

### Alternative G: `move_file` OAuth Scope (`cloud-fs:delete` Only vs. `cloud-fs:write` Only)

* **Pros**: Mapping `move_file` to `cloud-fs:delete` alone mirrors `--enable-delete` 1:1; keeping `cloud-fs:write` alone preserves compatibility for existing write tokens.
* **Cons**: `cloud-fs:delete` alone permits creating new destination object keys without `cloud-fs:write`, while `cloud-fs:write` alone permits deleting source keys without `cloud-fs:delete`.
* **Reason for Rejection**: `move_file` copies to destination and deletes source, so `v1.0.0` requires both `cloud-fs:write` and `cloud-fs:delete` (alongside `--enable-delete`).

### Alternative H: CLI `MultiProvider` Mixed-Scheme Startup (`#37`)

* **Pros**: Lets CLI users serve `s3://` and `gs://` roots from one command.
* **Cons**: Per-provider credentials, regions, and endpoints conflict on flat positional CLI flags (`--region`, `--endpoint`, `--gcs-endpoint`, `--sqlite-db`) without a structured config file.
* **Reason for Rejection**: Deferred until a structured config-file schema (`cloud-fs.json`) is designed; programmatic `MultiProvider` in `src/lib.ts` remains supported.

### Alternative I: Isolating VitePress/TypeDoc into a Separate `docs/package.json`

* **Pros**: Removes `vitepress@2.0.0-alpha.17` and `typedoc` transitive advisories from root `bun audit`.
* **Cons**: Breaks the single-command `bun install` and `bun run docs:build` workflow expected by contributors and `.agents/rules/pre-push.md`.
* **Reason for Rejection**: Documentation tools stay in root `devDependencies`, and CI dependency gating uses runtime auditing (`bun audit --prod`).

---

## Non-Functional Requirements

* **Security & Privacy:**
  * All user-supplied paths (tools, MCP Resources, shell commands) must pass through `src/path-utils.ts` confinement before any `VirtualFS` or `StorageProvider` call.
  * Audit logs (`AuditEntry`) must sanitize sensitive arguments via DLP before writing to stderr or file sinks and never log bearer tokens, query secrets, or raw matched secret values.
  * Non-localhost `v1.0.0` HTTP/WS servers default-deny cross-origin requests unless `--cors-origin` is configured, validate `Host` headers on loopback binds, and enforce JWT signature, issuer, audience, expiry, and per-request session binding.
* **Performance & Latency:**
  * `get_file_schema` and `summarize_file` cap reads at 64 KB per boundary (`<= 128 KB` total when `summarize_file` fetches head + tail), keeping memory usage constant on multi-GB objects.
  * `grep_files` enforces bounded object-download concurrency (pool of 8) and caps pagination/object byte sizes; `InMemoryRateLimiter` caps bucket map growth via `maxBuckets`; `FileAuditSink` buffers writes asynchronously without blocking the event loop.
  * Per-session `McpServer` creation reuses shared `AppKernel` schemas, compiled `DlpPattern[]`, and pre-loaded `shell-app.html` (`maxSessions` + idle TTL eviction).
* **Rollout & Rollback:**
  * `v0.7.1` ships on `fix/v0.7.1` (from `c3260f3`) with backwards-compatible `src/lib.ts` exports and unchanged serialized VFS metadata format (`__vfs__/*`), allowing rollback to `v0.7.0`.
  * `v1.0.0` ships on `feat/v1.0.0` (from post-`v0.7.1` `main`) with a documented migration guide covering removed auth flags, strict CORS/WS origin, `move_file` `--enable-delete` + scope changes, `get_presigned_url(operation="put")` scope, strict `expected_etag`, and `VirtualFS.hydrate()` handling of any `v0.7.x` persisted metadata.

---

## Risks & Mitigations

* **External IdP / JWKS Outages and Key Rotation:** If the remote JWKS endpoint is temporarily unreachable, uncached signing keys cannot validate tokens (`jose` remote JWKS fetch failure). **Mitigation:** `ExternalTokenVerifier` uses `jose.createRemoteJWKSet()`'s built-in in-memory JWKS cache and cooldown options (without a custom cache layer) and fails closed (`401`) on unverified tokens when cache misses occur.
* **Rate-Limiter LRU Eviction Bypass:** Capping `InMemoryRateLimiter` via `maxBuckets` lets high-cardinality key rotation or IP spoofing evict older buckets and reset active counters. **Mitigation:** Enforce a configurable bucket ceiling (`maxBuckets` LRU eviction), resolve client IPs strictly behind `--trust-proxy`, and rely on ingress/API gateway rate limiting for multi-replica or high-cardinality workloads.
* **Session Exhaustion (`maxSessions`):** Allowing unauthenticated or connection floods to hit `maxSessions` could lock out or evict active sessions. **Mitigation:** Reject new sessions with `503 Service Unavailable` once `maxSessions` is reached rather than evicting active sessions, and sweep expired sessions on idle TTL.
* **VFS Metadata Serialization Scaling:** `VirtualFS.persistMetadata()` serializes the full `inodes`, `dirIndex`, and `tombstones` maps into JSON blobs on every mutation (`O(N)` per write), and `tombstones`/`dirIndex` grow across repeated delete/create cycles. **Mitigation:** Debounce metadata persistence, prune expired tombstones, and run high-churn or multi-replica workloads with `--no-cache`.
* **HTTP Payload & Parser Abuse:** Replacing Express removes Express's default body limits, creating OOM risk on oversized payloads or unexpected bodies on non-POST routes. **Mitigation:** Skip body parsing on `GET`/`DELETE` and enforce a `10 MB` cap (`--max-body-bytes`), returning `413 Payload Too Large` on overflow and `400 Bad Request` on malformed JSON.
* **Cloud Outage During Cached Shutdown Flush:** Prolonged cloud storage outages during `SIGTERM`/`SIGINT` can prevent `vfs.flush()` from uploading dirty buffers. **Mitigation:** Protect dirty entries from TTL eviction (`get()` skip in Memory/Filesystem stores; `SET` -> post-flush `EXPIRE` in Redis), retain failed `dirtyMap` entries in `doFlush()`, and exit `1` on shutdown flush failure after logging affected keys.
* **64 KB Sampling Truncation Limits:** Files over `64 KB` in `get_file_schema` and `summarize_file` omit middle content and full JSON structure. **Mitigation:** Always return `truncated: true`, `sampledBytes`, and `totalBytes`, omit whole-file `lineCount` (`sampledLineCount` instead), and return a structured JSON summary without claiming `"Invalid JSON"`.
* **`v1.0.0` Breaking Default-Deny Migration Impact:** Enabling strict CORS/WS origin checks, removed auth stubs, `move_file` gating, and `put` scope enforcement can break permissive `v0.7.x` scripts. **Mitigation:** Fail fast with explicit migration error messages on removed flags and publish `docs/guide/whats-new-v1.0.0.md`.

---

## Future Improvements

* **Structured config-file `MultiProvider` CLI support:** Add a `cloud-fs.json` schema mapping multiple schemes/buckets to per-provider credentials, regions, and endpoints so mixed-scheme CLI usage works without ambiguous flat flags.
* **Optional external Redis rate limiter:** Re-evaluate distributed Redis token-bucket rate limiting if multi-pod deployments without an ingress/API gateway become a priority.

---

## Detailed Implementation Plan

All changes execute sequentially across two branches: `fix/v0.7.1` (non-breaking patch cut from `c3260f3`) and `feat/v1.0.0` (breaking major cut from post-`v0.7.1` `main`).

### Incremental Execution Phases

Each phase must pass `bun run typecheck && bun run lint` plus the listed phase tests before moving to the next phase:

#### Release 1: `fix/v0.7.1`
* **Phase 1 — Path Confinement & Providers (Items 1, 7):** `bun test src/path-utils.test.ts src/providers/`
* **Phase 2 — Cache & VFS Durability (Items 5, 6):** `bun test src/cache/ src/vfs.test.ts`
* **Phase 3 — Resources, Shell, Tools, Middleware & Server (Items 2, 3, 4, 8, 10):** `bun test src/resources/ src/tools/ src/middleware/ src/server.test.ts`
* **Phase 4 — Node HTTP Transport, Bootstrap/CLI, CI & `v0.7.1` Docs (Items 11, 12, 13, 14):** Full `v0.7.1` Verification Plan.

#### Release 2: `feat/v1.0.0`
* **Phase 1 — Scopes, Auth Verifier & DLP Patterns (Items 8, 9):** `bun test src/auth/ src/middleware/`
* **Phase 2 — `AppKernel`, Per-Session Server & Runtime Scopes (Items 2, 3, 4, 10):** `bun test src/resources/ src/tools/ src/server.test.ts`
* **Phase 3 — Stateless `--no-cache` VFS, Preflight Middleware & Transports (Items 5, 6, 11):** `bun test src/vfs.test.ts src/cache/` and `NO_PROXY=127.0.0.1,localhost bun run test:e2e:http`
* **Phase 4 — CLI Flags, Runtime Dependency Upgrades & Docs Parity (Items 12, 13, 14):** Full `v1.0.0` Verification Plan.

### Target Files to Create/Modify

#### 1. `src/path-utils.ts` and `src/path-utils.test.ts` (`Modify — v0.7.1`)
* **Type / Scope**: Core Security Utility & Unit Tests (`#28`, `#32`)
* **Proposed Changes**:
  * Check raw inputs BEFORE `parseUri()` inside `resolveToolPath()` AND inside `normalizeKey()`, throwing `new Error("Access denied: path contains invalid characters")` when `\0` or `\` is present.
  * Track stack depth in `normalizeKey()` and throw `"Access denied: path is outside allowed roots"` on `..` underflow instead of silently popping an empty stack.
  * Add unit tests in `src/path-utils.test.ts` for whole-bucket root underflow, null bytes, backslashes, and sibling-prefix attempts.
* **Rationale**: Closes root-underflow path traversal (`#28`) across all callers of `normalizeKey()` and `resolveToolPath()`.

#### 2. `src/resources/index.ts` and `src/resources/index.test.ts` (`Modify — v0.7.1 & v1.0.0`)
* **Type / Scope**: MCP Resource Handler & Unit Tests (`#32`, `#29`, `#30`)
* **Proposed Changes**:
  * In `v0.7.1`: preserve `isDirectory = cloudPath.endsWith("/") || cloudPath === matchedRoot.uri` BEFORE calling `resolveToolPath(ctx.roots, cloudPath)` (since `parseUri()` strips trailing slashes); build `listPrefix = key ? `${key}/` : matchedRoot.prefix`; replace `cloudPath.startsWith(rootUri)` with `resolveToolPath(ctx.roots, cloudPath)`; wrap both static 4-arg and template 5-arg `server.registerResource(...)` callbacks through `runResourceWithMiddleware` for DLP + audit logging (bypassing `ui://` app resources).
  * In `v1.0.0`: enforce `SCOPES.READ` (or `SCOPES.SEARCH` when `isDirectory` is true) on `resources/read` when `ctx.grantedScopes` is set, throwing `new Error("Insufficient scope: ...")` on denial.
  * Expand `src/resources/index.test.ts` to verify sibling-prefix rejection, `..` rejection, trailing-slash directory listing boundaries, DLP redaction, audit recording, and scope checks.
* **Rationale**: Eliminates path-prefix bypasses and unredacted/unaudited reads via MCP Resources.

#### 3. `src/tools/shell/types.ts`, `src/tools/shell/resolve.ts`, `src/tools/shell/commands/cd.ts`, `src/tools/shell/commands/jq.ts`, `src/tools/shell/commands/find.ts`, `src/tools/shell/commands/ls.ts`, `src/tools/shell/commands/mv.ts`, `src/tools/shell/commands/grep.ts`, `src/tools/shell/index.ts`, and `src/tools/shell.test.ts` (`Modify — v0.7.1 & v1.0.0`)
* **Type / Scope**: Shell Engine, Commands & Unit Tests (`#32`, `#33`, `#35`, `#29`)
* **Proposed Changes**:
  * `src/tools/shell/types.ts`: add optional `grepMaxObjects?: number` and `grepMaxFileBytes?: number` to `ShellContext` (`v0.7.1`), and `grantedScopes?: readonly Scope[]` (`v1.0.0`).
  * `resolve.ts` (`v0.7.1`): Strip leading `/` on root-relative `/path` even when `cwd` is non-empty.
  * `cd.ts` (`v0.7.1`): Resolve `target` using `resolveShellPath(ctx.roots, target, ctx.cwd)`; reject cross-root URIs when `resolved.root.uri !== ctx.roots[0].uri` with `"cd: cannot switch outside primary root"`; clamp `cd ..` when at `cwd === ""`; validate prefix via `ctx.vfs.list(resolved.root, listPrefix, "/")`; and strip `resolved.root.prefix` (plus leading `/`) from `resolved.key` before assigning `ctx.cwd`.
  * `jq.ts` (`v0.7.1`): Block `__proto__`, `constructor`, `prototype` and require `Object.hasOwn(current, sub)` during filter traversal.
  * `find.ts` (`v0.7.1`): Derive unique directory prefixes from flat `vfs.list()` object keys and trailing-slash markers so `find -type d` returns matching directories.
  * `ls.ts` (`v0.7.1`): Consolidate duplicated default-cwd vs. explicit-path listing and formatting loops into one helper.
  * `mv.ts` (`v0.7.1`): Compare `(srcRoot.scheme, srcRoot.bucket, srcKey)` against `(dstRoot.scheme, dstRoot.bucket, dstKey)`, verify source existence, and return a no-op (`"Source and destination are identical; no changes made"`) without deleting the source object.
  * `grep.ts` (`v0.7.1`): Reuse shared `validateRegexPattern()` and enforce `ctx.grepMaxFileBytes ?? 5_242_880` (`DEFAULT_GREP_MAX_FILE_BYTES`, `5 MB`), skipping oversized files with an appended `[skipped N files > 5 MB]` summary line rather than throwing.
  * `shell/index.ts` (`v1.0.0`): `TOOL_SCOPE_MAP.shell` keeps requiring `SCOPES.SHELL` to invoke the `shell` tool, AND `executePipeline` / command dispatch checks per-command scopes against `ctx.grantedScopes` (`SCOPES.ADMIN` satisfies all 19 commands in `src/tools/shell/registry.ts`):
    * `echo`: no extra scope beyond `cloud-fs:shell`
    * `cat`, `head`, `tail`, `wc`, `diff`, `jq`, `stat`, and `<` input redirection: `cloud-fs:read`
    * `ls`, `find`, `du`, `cd`: `cloud-fs:search`
    * `grep`: `cloud-fs:search` when scanning a directory prefix or recursive `-r`, `cloud-fs:read` for file-path reads, no extra scope beyond `cloud-fs:shell` for piped `stdin`
    * `>`, `tee`, `mkdir`, `touch`: `cloud-fs:write`
    * `>>` append redirection and `cp`: `cloud-fs:read` + `cloud-fs:write`
    * `mv`: `cloud-fs:write` + `cloud-fs:delete` (plus `enableDelete`)
    * `rm`: `cloud-fs:delete` (plus `enableDelete`)
  * `src/tools/shell.test.ts`: Add tests covering leading `/` with non-empty `cwd`, `cd ..` clamping + `root.prefix` preservation + cross-root rejection, `jq` prototype blocks, `find -type d`, `ls` parity, `mv` self-move, `grep` ReDoS rejection and `5 MB` skip summary, and `v1.0.0` per-command scopes across all 19 commands + `<`/`>`/`>>`.
* **Rationale**: Fixes shell confinement escapes, prototype traversal, self-move data loss, and `find -type d`, while enforcing least-privilege scopes in `v1.0.0`.

#### 4. `src/tools/types.ts` (`Create — v0.7.1`), `src/tools/read.ts`, `src/tools/directory.ts`, `src/tools/search.ts`, `src/tools/metadata.ts` (`Modify — v0.7.1`), `src/tools/write.ts`, `src/tools/patch.ts`, `src/tools/move.ts`, `src/tools/info.ts`, `src/tools/presigned.ts`, `src/tools/versioning.ts`, `src/tools/extended.ts`, `src/tools/ai-native.ts`, and `src/tools/write.test.ts`, `src/tools/patch.test.ts`, `src/tools/move.test.ts`, `src/tools/versioning.test.ts`, `src/tools/extended.test.ts`, `src/tools/ai-native.test.ts`, `src/tools/presigned.test.ts`, `src/tools/info.test.ts`, `src/tools/etag.test.ts`, `src/tools/read.test.ts` (`Modify — v0.7.1 & v1.0.0`)
* **Type / Scope**: MCP Tool Modules (`#30`, `#33`, `#35`, `#37`, `#29`)
* **Proposed Changes**:
  * `src/tools/types.ts` (`v0.7.1`): Define `ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }`, `ToolResult = { [key: string]: unknown; content: ToolContent[]; isError?: boolean }`, `ok(text: string): ToolResult`, `err(message: string): ToolResult`, and `ToolContext` (`vfs`, `roots`, `enableDelete?`, `grepMaxObjects?`, `grepMaxFileBytes?`, `grantedScopes?`). Migrate `read.ts`, `directory.ts`, `search.ts`, `metadata.ts`, and remaining tool modules to import these shared types (`read.ts` keeps `read_media_file` returning `ImageContent`).
  * `write.ts` & `patch.ts` (`v0.7.1` -> `v1.0.0`):
    * In `v0.7.1`: use `() => newText` in `edit_file` (`write.ts`). Rewrite `applyUnifiedDiff()` in `patch.ts` to walk `hunk.lines` sequentially, support `@@ -0,0 +1,N @@` empty-file inserts, verify context/`-` lines, and enforce bounds in `applyUnifiedDiff` and `applyLineReplace`.
    * In `v1.0.0`: add `dryRun?: boolean` to `patch_file` (when `true`, still validates `expected_etag` against `vfs.stat()`, applies hunks in memory without `vfs.put()`, and returns `"[DRY RUN] Would patch <path> (+<added>/-<removed> lines; no changes written).\n\n<preview>"`). In `write_file`, return `"Successfully wrote <path> (<bytes> bytes, etag: <etag>)"` where `<etag>` comes from `(await ctx.vfs.stat(root, key)).etag ?? sha256(buffer)`. In `edit_file` and `patch_file`, return `err("expected_etag requires an object ETag, but none is available for <path>. Call get_file_info to inspect ETag availability or omit expected_etag to overwrite unconditionally.")` when `expected_etag` is passed and `stat.etag === undefined`.
  * `info.ts` (`v1.0.0`): Include `ETag: ${stat.etag}` in `get_file_info` output when `stat.etag` is defined.
  * `move.ts` (`v0.7.1` -> `v1.0.0`): Guard self-move without deletion in `v0.7.1`; gate `move_file` registration on `ctx.enableDelete` in `v1.0.0` (`if (ctx.enableDelete)`, matching `delete_file`).
  * `versioning.ts` (`v0.7.1`): Add `vfs: VirtualFS` to `VersioningCtx` and call `await ctx.vfs.invalidate(root, key)` after `restoreObjectVersion()`.
  * `presigned.ts` (`v1.0.0`): Accept `grantedScopes` and enforce `SCOPES.WRITE` (or `SCOPES.ADMIN`) whenever `operation === "put"`, returning `err("Insufficient scope: cloud-fs:write required for operation \"put\"")`.
  * `extended.ts` (`v0.7.1`): Export and use `validateRegexPattern(pattern: string)` (reject patterns `> 500` chars or nested/consecutive quantifiers matching `([+*]|\{\d+,?\d*\})[^()]*\)[+*?{]`, throwing `"Invalid or unsafe regex pattern"`), silently clamp `max_objects` to `ctx.grepMaxObjects ?? 100`, skip objects exceeding `ctx.grepMaxFileBytes ?? 5_242_880` (`5 MB`) with skipped count reported in summary, pass `maxKeys: clampedMaxObjects * 2` to `ctx.vfs.list(root, prefix, undefined, maxKeys)`, and bound downloads to a concurrency pool of 8.
  * `ai-native.ts` (`v0.7.1`):
    * Short-circuit `stat.size === 0` returning `{ format, size: 0, empty: true, truncated: false, sampledBytes: 0, totalBytes: 0 }`.
    * Bound `get_file_schema` to `[0, 65535]` bytes and `summarize_file` to `[0, 65535]` plus `[max(0, size - 65536), size - 1]` tail when `size > 65536`.
    * Trim incomplete trailing UTF-8 bytes and partial final line on head slices; trim incomplete leading UTF-8 continuation bytes (`0x80–0xBF`) and partial first line on tail slices.
    * Parse `.csv` (`,`), `.tsv` (`\t`) returning `{ format, columns, sampledRowCount, truncated, sampledBytes, totalBytes }`; parse `.jsonl` line-by-line on complete lines (if the first line itself exceeds `64 KB`, emit `{ format: "jsonl", truncated: true, sampledBytes, totalBytes, note: "First JSONL record exceeds 64 KB sample limit" }`); for `.json > 64 KB`, return `{ format: "json", truncated: true, sampledBytes, totalBytes }` instead of `"Invalid JSON"`.
    * In `summarize_file`, include `truncated`, `sampledBytes`, `totalBytes`, omit total `lineCount` when `truncated: true`, and report `sampledLineCount` instead.
  * Update tests in `src/tools/write.test.ts`, `src/tools/patch.test.ts`, `src/tools/move.test.ts`, `src/tools/versioning.test.ts`, `src/tools/extended.test.ts`, `src/tools/ai-native.test.ts`, `src/tools/presigned.test.ts`, `src/tools/info.test.ts`, `src/tools/etag.test.ts`, and `src/tools/read.test.ts` to verify every change above.
* **Rationale**: Consolidates duplicated boilerplate, bounds read and regex execution to mitigate OOM and nested-quantifier ReDoS vectors, and fixes self-move, patch, and edit data-loss bugs.

#### 5. `src/vfs.ts` and `src/vfs.test.ts` (`Modify — v0.7.1 & v1.0.0`)
* **Type / Scope**: Virtual Filesystem & Unit Tests (`#33`, `#37`)
* **Proposed Changes**:
  * `v0.7.1`:
    * Add `invalidate(root, key)` clearing `cache`, `inodes`, and `dirIndex`.
    * Add 4th parameter `maxKeys?: number` to `list(root, prefix, delimiter?, maxKeys?)` forwarding `maxKeys` to `this.provider.listObjects(root, prefix, delimiter, maxKeys)`.
    * Update `put()` to call `await this.provider.putObject(root, key, buffer)` directly (skipping `cache.set()`, `cache.markDirty()`, and `persistMetadata()`) when `this.cache.isPassThrough` is `true`; otherwise call `await this.cache.writeDirty(ck, root, key, buffer)` when `writeDirty` is implemented (falling back to `await this.cache.set(ck, buffer); this.cache.markDirty(ck, root, key)`).
    * Skip `cache.set()` on `get()` cache-miss reads when `this.cache.isPassThrough` is `true`; on cached fills, compute `contentType` via `inferContentType(key)` synchronously and record `{ size: buffer.length, lastModified: new Date(), contentType, etag: sha256(buffer) }` in `inodes`.
    * In `stat()`: on `cache.get()` hit without an `inodes` entry, compute SHA-256 `etag` + `inferContentType(key)` and call `provider.headObject()` only if `!this.cache.isDirty(ck)` (falling back to `{ size, lastModified: new Date(), contentType, etag }` if dirty or `OBJECT_NOT_FOUND`); on provider `headObject()` fallback, forward `if (info.etag !== undefined) result.etag = info.etag`.
    * Update `copy()` to compare `srcRoot.scheme === dstRoot.scheme && srcRoot.bucket === dstRoot.bucket` and flush `srcCk` before server-side copy; fix `list()` `dKey` prefix boundary matching.
  * `v1.0.0`: Extend the `this.cache.isPassThrough` branch in `VirtualFS` to also skip `inodes`, `dirIndex`, and `tombstones` (zero overlay state). In cached mode, debounce `persistMetadata()` with a `250 ms` timer (flushed inside `flush()`), prune tombstones older than `300_000 ms` (`5 min`), serialize `__vfs__/tombstones` as `Record<string, number>` (`{ [ck]: deletedAtMs }`) while keeping `hydrate()` tolerant of `v0.7.x` `string[]` tombstones (defaulting timestamp to `Date.now()`), and rely on `expected_etag` optimistic concurrency for RMW conflicts.
  * `src/vfs.test.ts`: Add unit tests for `invalidate()`, `list(..., maxKeys)`, cross-scheme same-bucket `copy()`, dirty source `copy()`, sibling prefix `list()`, cache-hit `stat()` ETag, provider `headObject().etag` forwarding under `--no-cache`, and `v1.0.0` stateless pass-through + debounced tombstone pruning.
* **Rationale**: Fixes VFS cache staleness, copy, and list boundary defects in `v0.7.1` and establishes stateless `--no-cache` semantics in `v1.0.0`.

#### 6. `src/cache/interface.ts`, `src/cache/passthrough.ts`, `src/cache/memory.ts`, `src/cache/filesystem.ts`, `src/cache/redis.ts`, `src/cache/memory.test.ts`, `src/cache/filesystem.test.ts`, `src/cache/redis.test.ts` (`Modify — v0.7.1 & v1.0.0`), and `src/cache/passthrough.test.ts` (`Create — v0.7.1`)
* **Type / Scope**: Cache Backends & Unit Tests (`#33`, `#37`)
* **Proposed Changes**:
  * `interface.ts` (`v0.7.1` -> `v1.0.0`): Add optional `isPassThrough?: boolean`, `writeDirty?(cacheKey: string, root: ParsedRoot, key: string, value: Buffer): Promise<void>`, and `dispose?(): Promise<void> | void` on `CacheStore`.
  * `passthrough.ts` (`v0.7.1`): Reduce `PassThroughCache` to a stateless no-op `CacheStore` with `readonly isPassThrough = true` (removing `pending` and `putObject` promise tracking).
  * `memory.ts` & `filesystem.ts` (`v0.7.1`): Retain failed `dirtyMap` entries in `doFlush()` using `Promise.allSettled` and emit `JSON.stringify({ timestamp, level: "error", event: "cache_flush_error", store, cacheKey, key, error })` to `stderr`; skip TTL eviction in `get()` for dirty keys (`dirtyMap.has(cacheKey)`); leave store constructors free of `ttlMs > syncDebounceMs` rejection so existing fast unit tests stay valid (CLI/bootstrap enforces `syncDebounceMs < cacheTtlMs`).
  * `redis.ts` (`v0.7.1`): Extend `RedisClient` with optional `set?(key: string, value: Buffer): Promise<unknown>`, `expire?(key: string, ttlSeconds: number): Promise<unknown>`, and `quit?(): Promise<unknown>`. Implement `RedisStore.writeDirty()` to call `await this.client.set(cacheKey, value)` (falling back to `setex` only when a mock client omits `set`) plus `this.markDirty(cacheKey, root, key)`; in `doFlush()`, retain failed `dirtyMap` entries, log the same JSON error schema to `stderr`, and apply `await this.client.expire?.(cacheKey, ttlSeconds)` after `putObject()` succeeds; in `dispose()`, clear debounce timer and await `this.client.quit?.()`. Throw an `Error` instead of calling `process.exit(1)` inside `createRedisStore`.
  * Tests: Create `src/cache/passthrough.test.ts`; keep clean-entry TTL expiry tests (`ttlMs: 20, syncDebounceMs: 100`) untouched in `memory.test.ts` and `filesystem.test.ts`; update `src/cache/memory.test.ts` lines 108–119 (`"does not call provider for TTL-evicted entries"`) to `"retains dirty entries past clean TTL until flushed"` asserting `provider.putObject` IS called when `flush()` runs; update `makeRedisClient()` in `src/cache/redis.test.ts` with `set`, `expire`, and `quit` stubs and test `writeDirty()`/`EXPIRE`/failure retention.
* **Rationale**: Prevents silent write loss on transient cloud errors and removes memory leaks in `--no-cache` mode.

#### 7. `src/providers/interface.ts`, `src/providers/s3.ts`, `src/providers/azure.ts`, `src/providers/gcs.ts`, `src/providers/memory.ts`, `src/providers/sqlite.ts`, `src/providers/multi.ts`, `src/providers/sqlite.test.ts` (`Modify — v0.7.1`), and `src/providers/s3.test.ts`, `src/providers/azure.test.ts`, `src/providers/gcs.test.ts` (`Create — v0.7.1`)
* **Type / Scope**: Storage Providers & Unit Tests (`#33`, `#34`, `#30`)
* **Proposed Changes**:
  * `interface.ts`: Update `listObjects(root: ParsedRoot, prefix: string, delimiter?: string, maxKeys?: number): Promise<ListResult>` and add optional `close?(): Promise<void> | void`.
  * `s3.ts`: Wrap `putObject`, `deleteObject`, `copyObject`, `headObject`, `listObjects`, and `createPrefix` with `mapS3Error()`; URL-encode each `CopySource` segment; populate `etag: res.ETag?.replace(/^"|"$/g, "")` in `headObject()`; implement `maxKeys` early pagination cutoff in `listObjects()`.
  * `azure.ts`: Replace `require("@azure/identity")` with `createRequire(import.meta.url)` from `"node:module"`; wrap all methods (including `ensureContainer()`) with `mapAzureError()`; populate `etag: props.etag` in `headObject()`; respect `maxKeys` in `listObjects()`.
  * `gcs.ts`: Wrap all methods with `mapGcsError()`; populate `etag: metadata.etag` in `headObject()`; respect `maxKeys` in `listObjects()`.
  * `memory.ts` & `sqlite.ts`: Populate SHA-256 hex digest `etag` in `headObject()`; escape `%`, `_`, and `\` with `ESCAPE '\'` in SQLite `listObjects()` `LIKE` query; honor optional `maxKeys` limit across both.
  * `multi.ts`: Forward `maxKeys` in `listObjects()`, delegate `headObject()` `etag`, and implement `close()` calling `close?.()` on each child provider.
  * Tests: Expand `src/providers/sqlite.test.ts` and create `src/providers/s3.test.ts`, `src/providers/azure.test.ts`, and `src/providers/gcs.test.ts` (mocked SDK clients verifying error mapping, `CopySource` encoding, `headObject().etag`, and `maxKeys` cutoff).
* **Rationale**: Eliminates Node.js ESM crashes, surfaces consistent `CloudError` diagnostics across every operation, enables stateless `--no-cache` ETags, and fixes SQLite/S3 key bugs.

#### 8. `src/middleware/audit.ts`, `src/middleware/dlp.ts`, `src/middleware/rate-limit.ts`, `src/middleware/audit.test.ts`, `src/middleware/dlp.test.ts`, and `src/middleware/rate-limit.test.ts` (`Modify — v0.7.1 & v1.0.0`)
* **Type / Scope**: Middleware & Unit Tests (`#29`, `#30`, `#34`, `#35`)
* **Proposed Changes**:
  * `audit.ts`: Switch `FileAuditSink` from `require("node:fs")` to static ESM `"node:fs"` buffered `WriteStream` implementing `AuditSink.close?(): Promise<void> | void`. Extend `AuditEntry` with `event: "tool_invocation" | "resource_read"`, optional `tool?: string`, `resourceUri?: string`, `redactionCount?: number`, `sessionId?: string`, and `subject?: string`. Update `AuditLogger` constructor to accept optional `dlpPatterns?: readonly DlpPattern[]` for redacting sensitive `args` when DLP is enabled, and add `AuditLogger.logResourceRead(uri, scope, redactionCount, error?, sessionId?, subject?)`.
  * `dlp.ts`: Make `sanitizeContent()` single-pass (`replace` callback), clone/normalize caller `RegExp`s with `g` flag so `lastIndex` is never mutated across calls, and return redaction metadata for `runToolWithMiddleware` / `runResourceWithMiddleware`. In `v1.0.0`, add bounded patterns without nested quantifiers to `DEFAULT_DLP_PATTERNS`: `Private Key` (`/-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/`) and `Generic Secret` (`/\b(?:secret|password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9/+=._-]{16,128}["']?/gi`).
  * `rate-limit.ts` (`v1.0.0`): Export `DEFAULT_MAX_BUCKETS = 10_000`, add bounded LRU eviction (`maxBuckets`), add `destroy?(): void` to the `RateLimiter` interface (`InMemoryRateLimiter.destroy()` already exists), and restrict `createRateLimiter` to in-memory limiting.
  * Expand `src/middleware/audit.test.ts`, `src/middleware/dlp.test.ts`, and `src/middleware/rate-limit.test.ts`.
* **Rationale**: Fixes Node.js ESM crash, redacts DLP-matched secrets in audit logs when DLP is enabled, removes regex `lastIndex` state mutation, and bounds rate-limiter bucket memory via LRU eviction.

#### 9. `src/auth/scopes.ts`, `src/auth/verifier.ts`, `src/auth/index.ts`, `src/auth/scopes.test.ts`, `src/auth/scopes-filter.test.ts` (`Modify — v1.0.0`), and `src/auth/verifier.test.ts` (`Create — v1.0.0`)
* **Type / Scope**: OAuth 2.1 Scopes & Token Verification (`#29`, `#30`)
* **Proposed Changes**:
  * `scopes.ts`: Export `getRequiredScopes(toolName: string): readonly Scope[]` updating `"move_file"` to return `[SCOPES.WRITE, SCOPES.DELETE]`, while keeping `getRequiredScope(toolName)` returning `getRequiredScopes(toolName)[0]` (`SCOPES.WRITE` for `"move_file"`) for backwards compatibility. Export `extractGrantedScopes(claims: Record<string, unknown>): Scope[]` (splitting space-separated `claims.scope`, array/string `claims.scp`, array `claims.permissions`, deduplicating and intersecting with `ALL_SCOPES`).
  * `verifier.ts` & `auth/index.ts`: Merge `EnterpriseAuthVerifier` into `ExternalTokenVerifier` (remove standalone `EnterpriseAuthVerifier`). Define `AuthContext = { subject: string; clientId?: string; grantedScopes: Scope[]; scopeHash: string }`, populating `subject` from `claims.sub ?? claims.client_id` (rejecting with `401` if neither is a non-empty string) and computing `scopeHash` as lowercase SHA-256 hex of `[...new Set(grantedScopes)].sort().join(" ")`.
  * Update `src/auth/scopes.test.ts`, `src/auth/scopes-filter.test.ts`, and create `src/auth/verifier.test.ts`.
* **Rationale**: Supports multi-format IdP JWT claims (Okta, Auth0, Entra ID), closes `move_file` scope gap, and removes stub verifier code.

#### 10. `src/server.ts` (`Modify — v0.7.1 & v1.0.0`) and `src/server.test.ts` (`Create — v0.7.1 & v1.0.0`)
* **Type / Scope**: MCP Server Factory & Middleware Pipeline (`#29`, `#30`, `#33`, `#35`)
* **Proposed Changes**:
  * `src/server.ts` (`v0.7.1`):
    * Replace ALL `import.meta.dirname` usages (`package.json` version read AND `tryRegisterShellApp()` HTML asset lookup) with a module helper using `dirname(fileURLToPath(import.meta.url))` (with safe fallback when bundled).
    * Register `tryRegisterShellApp()` *before* wrapping `server.registerResource` (and ignore `ui://` URIs inside `runResourceWithMiddleware`) so `ui://cloud-fs/shell-app.html` does not undergo DLP redaction or `resource_read` audit logging.
    * Replace stacked `(server as any).registerTool` monkey-patches with `runToolWithMiddleware` / `runResourceWithMiddleware` helpers inside `src/server.ts` plus a single tool adapter wrapping `server.registerTool` (covering `registerAppTool` without double execution) and a resource adapter wrapping `server.registerResource`, fixing `isError` audit logging, `args` DLP scrubbing, and `redactionCount` capture.
  * `src/server.ts` (`v1.0.0`):
    * Export `AppKernel` (`vfs`, `roots`, `dlpPatterns`, `auditLogger`, `enableDlp`, `enableShell`, `enableDelete`, `grepMaxObjects`, `grepMaxFileBytes`, `shellAppHtml?`, `version`), `SessionAuth` (`sessionId?`, `subject?`, `grantedScopes?: readonly Scope[]`), `createAppKernel(ctx)`, and `createSessionMcpServer(kernel, sessionAuth)` creating per-session `McpServer` instances sharing `AppKernel` state.
    * Keep `createMcpServer(ctx)` exported in `v1.0.0` as a convenience wrapper creating one kernel + default session server for STDIO and unit tests.
    * Gate `move_file` registration at registration time (`if (ctx.enableDelete)`), and pass `grantedScopes` into `presigned`, `resources`, and `shell` contexts for runtime checks.
  * `src/server.test.ts`: Create tests verifying `runToolWithMiddleware`, `isError` -> `success: false`, `args` DLP redaction, `redactionCount`, `ui://` resource bypass, `createAppKernel` + per-session `tools/list` scope isolation, and `move_file` `--enable-delete` gating.
* **Rationale**: Fixes audit accuracy, Node `< 20.11` ESM crashes, and version drift in `v0.7.1`, and enables isolated per-session OAuth scopes in `v1.0.0`.

#### 11. `src/transports/middleware.ts` (`Create — v1.0.0`), `src/transports/index.ts`, `src/transports/http.ts`, `src/transports/ws.ts`, `src/transports/http.e2e.test.ts`, `src/transports/ws.e2e.test.ts` (`Modify — v0.7.1 & v1.0.0`), `src/transports/stdio.ts` (`Modify — v1.0.0`), `src/transports/node-http.e2e.test.ts` (`Create — v0.7.1`), and `src/transports/auth.e2e.test.ts` (`Create — v1.0.0`)
* **Type / Scope**: HTTP/WebSocket Transports & E2E Tests (`#29`, `#31`)
* **Proposed Changes**:
  * `http.ts` (`v0.7.1`):
    * Replace `express` in `createNodeHttpTransport` with native `node:http` `createServer` + bounded JSON body parser (`~35 LOC`, skipping `GET`/`DELETE`, enforcing hardcoded `DEFAULT_MAX_BODY_BYTES = 10_485_760`, returning `413 Payload Too Large` on overflow and `400 Bad Request` on invalid JSON) calling `StreamableHTTPServerTransport.handleRequest(req, res, body)`.
    * Ensure `finalize()` applies security headers to `400`/`404` responses in Bun HTTP too; close active sessions on shutdown in Node `stop()`.
  * `transports/middleware.ts` (`v1.0.0`):
    * Bypass Host/CORS/OAuth/rate-limit checks on `GET /healthz` and `GET /readyz`.
    * Loopback DNS rebinding check: allow `Host` matching `/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i` plus `--allowed-hosts` entries; return `403 Forbidden` on mismatch.
    * CORS / WS `Origin` check: when `--cors-origin` is empty, allow `Origin` matching `/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i` (requests with no `Origin` header pass CORS); return `403 Forbidden` on HTTP and reject WS upgrades with `403`.
    * Bounded `InMemoryRateLimiter` (`maxBuckets = DEFAULT_MAX_BUCKETS`): resolve client IP under `--trust-proxy` (`X-Forwarded-For` leftmost IP -> `X-Real-IP` -> remote socket IP; else remote socket IP only), key by JWT `subject` when authenticated, throttle HTTP (`429` + `Retry-After`) and per-WS-message (`-32029` `"Rate limit exceeded"`, closing with `1008` `"Rate limit burst exceeded"` after `10` consecutive throttled messages).
    * RFC 9728 OAuth metadata & JWT checks: serve `200 application/json` on `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp` returning `{ resource: "<origin>/mcp", authorization_servers: [authIssuer], bearer_methods_supported: ["header"], scopes_supported: ALL_SCOPES }`; return `401 Unauthorized` + `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource", error="invalid_token"` on invalid/expired HTTP tokens; verify `Mcp-Session-Id` binding to `(sub, scopeHash)` when `--auth external` is active, returning `403 Forbidden` on mismatch (`--auth none` skips binding).
  * `transports/index.ts`, `stdio.ts`, `http.ts`, `ws.ts` (`v1.0.0`):
    * Narrow `TransportOptions.auth` to `"none" | "external"` (removing `authClientCredentials`, `authEnterpriseIdp` fields; repurposing `authIssuer`) and add `maxBodyBytes` (`10_485_760`), `trustProxy` (`false`), `allowedHosts` (`[]`), `maxSessions` (`100`), and `sessionIdleTtlMs` (`1_800_000`) to `TransportOptions` & `DEFAULT_TRANSPORT_OPTIONS`.
    * Overload `ManagedTransport.start(serverOrFactory)` across `http.ts`, `ws.ts`, and `stdio.ts` (`stdio.ts` invokes factory once with no auth context); return `503 Service Unavailable` at `maxSessions`, sweep idle sessions every `60_000 ms`, and call `await sessionServer.close()` from `transport.onclose` and `stop()` (plus `rateLimiter.destroy()`).
    * In `ws.ts`, set `maxPayloadLength = 10_485_760`, authenticate via `Authorization: Bearer <token>` or RFC 6455 `Sec-WebSocket-Protocol: mcp, bearer.<token>` (echoing only `"mcp"` in `101` response header), check token `exp` before dispatching each WS message (closing with `4401` `"Token expired"`), and log JSON events to `stderr`.
  * E2E tests: Create `src/transports/node-http.e2e.test.ts` (`v0.7.1`) and `src/transports/auth.e2e.test.ts` (`v1.0.0`), and expand `http.e2e.test.ts` and `ws.e2e.test.ts` to cover 400/404 security headers, `--auth external` + local JWKS verification, per-session scope isolation, RFC 9728 metadata, strict CORS, WS `Origin` rejection, DNS rebinding `Host` checks, `429`/`-32029`/`1008`/`4401` limits, and Node `dist/index.js` HTTP transport.
* **Rationale**: Removes the `proxy-addr` critical CVE in `v0.7.1` and wires OAuth 2.1 resource-server and transport-hardening controls across Bun HTTP, Node HTTP, and WebSocket in `v1.0.0`.

#### 12. `src/bootstrap.ts`, `src/index.ts`, `src/cli-tui.ts`, `src/lib.ts` (`Modify — v0.7.1 & v1.0.0`), `src/bootstrap.test.ts` (`Create — v0.7.1`), and `src/index.test.ts` (`Create — v0.7.1 & v1.0.0`)
* **Type / Scope**: CLI Entrypoints, Bootstrap & Public Library Barrel (`#29`, `#33`, `#34`, `#35`, `#37`)
* **Proposed Changes**:
  * `bootstrap.ts` (`v0.7.1`): Keep `BootstrapResult.cleanup: () => Promise<void>` (preserving `src/cli-tui.ts` and `src/tui.ts` compatibility), add `provider: StorageProvider`, expand `cleanup()` to run `await vfs.flush()`, `await cache.dispose?.()`, and `await provider.close?.()`, and move shared prefix-aware `seedDemoContent()` here.
  * `index.ts` & `cli-tui.ts` (`v0.7.1`):
    * Switch `src/index.ts` line 1 shebang from `#!/usr/bin/env bun` to `#!/usr/bin/env node`; read version via `dirname(fileURLToPath(import.meta.url))`; deduplicate `index.ts` setup via `buildVfs()`.
    * Validate numeric CLI flags in both `index.ts` and `cli-tui.ts` (`Number.isFinite`, missing-arg checks, and range bounds: `--port` `1..65535`, `--cache-ttl` `1..86400`, `--sync-debounce` `0..3600000` with `syncDebounceMs < cacheTtlMs`, `--rate-limit` `0..100000`, `--rate-limit-burst` `1..10000`).
    * Close `FileAuditSink` inside `src/index.ts` `flushAndExit()` after `await bootstrap.cleanup()`.
  * `index.ts` & `cli-tui.ts` (`v1.0.0`):
    * Parse `--help`/`-h` and `--version`/`-v` before positional root validation, exiting `0` on `stdout` in both entrypoints (changing `cli-tui.ts` `--help` exit `1 -> 0`).
    * Add `--health-check` mode in both entrypoints running `checkHealth(provider, root, { testWrite: false })`, printing `formatHealthReport()`, and exiting `0`/`1` without starting a transport or TUI.
    * Add `--trust-proxy`, repeatable/comma-delimited `--allowed-hosts`, and `--max-body-bytes` (`1024..104857600`); require BOTH `--auth-jwks-uri` and `--auth-issuer` when `--auth external` is set (exiting `1` if missing); fail fast with migration errors on removed `--auth builtin`, `--auth-client-credentials`, and `--auth-enterprise-idp`; warn on non-localhost HTTP/WS binds without `--cors-origin`; exit `1` from `flushAndExit()` when `vfs.flush()` fails.
  * `lib.ts` (`v0.7.1` -> `v1.0.0`): Export DLP helpers (`DlpPattern`, `DEFAULT_DLP_PATTERNS`, `sanitizeContent`, `applyDlpWrapper`) and scope helpers (`getToolsForScopes`, `shouldRegisterTool`) in `v0.7.1`. In `v1.0.0`, remove `EnterpriseAuthVerifier` and `EnterpriseAuthOptions`; add `createAppKernel`, `createSessionMcpServer`, `AppKernel`, `SessionAuth`, `AuthContext`, `getRequiredScopes`, `extractGrantedScopes`, and `createPreflightMiddleware`.
  * Tests: Create `src/bootstrap.test.ts` (`buildVfs()`, `cleanup()`, prefixed `seedDemoContent()`) and `src/index.test.ts` (CLI flag range errors, removed-auth migration errors, `--help`/`--version`/`--health-check`, `flushAndExit()` exit `1` on flush failure).
* **Rationale**: Eliminates duplicated initialization, hardens CLI parsing, aligns library exports, and adds CLI diagnostic and help flags (`--help`, `--version`, `--health-check`).

#### 13. `package.json`, `bun.lock`, `server.json`, `.github/workflows/ci.yml` (`Modify — v0.7.1 & v1.0.0`)
* **Type / Scope**: Dependencies, Manifest & CI (`#30`, `#31`, `#35`, `#36`)
* **Proposed Changes**:
  * `package.json` & `bun.lock` (`v0.7.1`): Remove `express` and `@types/express`; add `"overrides": { "cross-spawn": "^7.1.0" }`; bump non-breaking patch deps; update `"test"` to run all unit test files (adding `src/errors.test.ts`, `src/health.test.ts`, `src/resources/index.test.ts`, `src/transports/security-headers.test.ts`, `scripts/docs-landing.test.ts`, `src/cache/passthrough.test.ts`, `src/providers/{s3,azure,gcs}.test.ts`, `src/server.test.ts`, `src/bootstrap.test.ts`, `src/index.test.ts`); add `src/transports/node-http.e2e.test.ts` to `"test:e2e"` and `"test:e2e:http"`; bump `server.json` `"version"` to `"0.7.1"`.
  * `package.json` & `bun.lock` (`v1.0.0`): Add `"engines": { "node": ">=20" }`; pin `"zod": "^4.6.6"`, `"minimatch": "^11.0.1"`, `"@modelcontextprotocol/sdk": "^1.32.0"`; add `src/auth/verifier.test.ts` and `scripts/docs-parity.test.ts` to `"test"`, and `src/transports/auth.e2e.test.ts` to `"test:e2e"` / `"test:e2e:http"`; bump version to `"1.0.0"`.
  * `.github/workflows/ci.yml` (`v0.7.1` -> `v1.0.0`): Pin `actions/checkout` and `oven-sh/setup-bun` (`e2e` job) to full commit SHAs; add `bun run build:app`, `bun run docs:build`, and Node.js `dist/index.js` E2E/smoke check. Run `bun audit --prod --audit-level=critical` in `v0.7.1`, and `bun audit --prod --audit-level=high` in `v1.0.0` (if any upstream cloud-SDK transitive advisory has no patched upstream release—specifically `@google-cloud/storage` -> `form-data`—pin direct upgrades and allow only enumerated GHSA IDs documented in `CHANGELOG.md`).
  * `server.json` (`v1.0.0`): Update version to `"1.0.0"`, accurate tool count, all 5 providers (`s3`, `azure`, `gcs`, `memory`, `sqlite`), and current CLI flags/env vars.
* **Rationale**: Resolves critical runtime CVEs in `v0.7.1`, upgrades vulnerable major runtime dependencies in `v1.0.0`, fixes CI/test blind spots, and aligns registry metadata.

#### 14. `README.md`, `CLAUDE.md`, `CHANGELOG.md`, `skills/cloud-fs/SKILL.md`, `docs/index.md`, `docs/reference/cli.md`, `docs/reference/tools.md`, `docs/guide/authentication.md`, `docs/guide/production.md`, `docs/guide/transports.md`, `docs/.vitepress/config.mts` (`Modify — v0.7.1 & v1.0.0`), `docs/guide/whats-new-v1.0.0.md` (`Create — v1.0.0`), and `scripts/docs-parity.test.ts` (`Create — v1.0.0`)
* **Type / Scope**: Documentation, Design Registration, Migration Guide & Parity Tests (`#36`)
* **Proposed Changes**:
  * `v0.7.1`: Update `CHANGELOG.md` and security notes with `v0.7.1` fixes and audit status.
  * `v1.0.0` reconciliation: Update tool/command counts across `README.md`, `CLAUDE.md`, `docs/index.md`, `docs/reference/tools.md`, `docs/reference/cli.md`, and `skills/cloud-fs/SKILL.md`; update `docs/guide/authentication.md`, `docs/guide/production.md`, and `docs/guide/transports.md` to match `--auth external` + RFC 9728, `InMemoryRateLimiter` + `--trust-proxy`, loopback `Host` validation, DLP patterns + `redactionCount`, `checkHealth` signature, and `src/lib.ts` exports.
  * `v1.0.0` VitePress & migration guide: Create `docs/guide/whats-new-v1.0.0.md`; update `docs/.vitepress/config.mts` to add `whats-new-v1.0.0.md` under `"What's New"`, update `"30 tools"` descriptions to the reconciled tool count, and register `docs/designs/16-hardening-and-v1-architecture.md` under design docs.
  * `scripts/docs-parity.test.ts` (`v1.0.0`): Verify `package.json` version matches `server.json`, reconciled tool count matches registered tools in `src/tools/`, provider count (`5`) and CLI flag references (`--health-check`, `--trust-proxy`, `--allowed-hosts`, `--max-body-bytes`) match `README.md`, `CLAUDE.md`, `docs/index.md`, `docs/reference/*.md`, `docs/.vitepress/config.mts`, and `skills/cloud-fs/SKILL.md`, and removed auth flags are absent.
* **Rationale**: Reconciles documented and implemented CLI flags, tools, and SDK exports, and publishes the `v1.0.0` breaking-change migration guide.

### Verification Plan

Run in order from the repository root after each release milestone (`fix/v0.7.1` and `feat/v1.0.0`):

* **Compilation & Build**:
  * `bun run typecheck` (`tsc --noEmit`) — must pass with 0 errors.
  * `bun run build` (`tsc -p tsconfig.build.json`) — verify `dist/index.js` and `dist/lib.js` emit directly under `dist/` (not `dist/src/`).
  * `bun run build:app` — verify Vite exits 0 and emits `dist/app/shell-app.html`.
* **Static Analysis & Linting**:
  * `bun run lint` (`biome check src/`) — 0 errors.
  * Dependency audit gate: `bun audit --prod --audit-level=critical` (`v0.7.1`); `bun audit --prod --audit-level=high` (`v1.0.0`, subject only to enumerated upstream-unpatched cloud-SDK GHSA IDs in `CHANGELOG.md`).
  * Semgrep SAST scan per `.agents/workflows/security.md` — 0 `ERROR`-severity findings.
* **Unit Tests**:
  * `v0.7.1` & `v1.0.0`: `bun run test` (running the complete milestone unit suite updated in Item 13) passes with 0 failures (`v1.0.0` includes `src/auth/verifier.test.ts` and `scripts/docs-parity.test.ts`).
* **E2E & Runtime Integration**:
  * `NO_PROXY=127.0.0.1,localhost bun run test:e2e:http` — in `v0.7.1`, covers Bun HTTP, WS, and `node-http.e2e.test.ts`; in `v1.0.0`, also covers `auth.e2e.test.ts` (OAuth, CORS, rate-limit, DNS rebinding).
  * Node.js ESM smoke check: in `v0.7.1`, run `echo "" | node dist/index.js memory mem://smoke --audit-log-file ./tmp-smoke-audit.log` and remove `./tmp-smoke-audit.log`; in `v1.0.0`, run `node dist/index.js memory mem://smoke --health-check` (exits `0` with no `ERR_REQUIRE_ESM` or `import.meta.dirname` errors).
  * `bun run docs:build` — TypeDoc + VitePress build passes with 0 broken links.
