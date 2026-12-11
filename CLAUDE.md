# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Purpose

`mcp-server-cloud-fs` is a TypeScript/Bun CLI, interactive TUI (`cloud-fs`), library, and MCP server (31 tools + MCP Resources) for cloud object storage — AWS S3, Azure Blob Storage, Google Cloud Storage, S3-compatible backends (MinIO, RustFS, R2, B2), SQLite, and in-memory storage. Published to npm as `@nogoo9/mcp-server-cloud-fs`; invoked via `npx @nogoo9/mcp-server-cloud-fs`.

The hardening and v1.0.0 architecture spec in `docs/designs/16-hardening-and-v1-architecture.md` is the current authoritative reference.

## Commands

```bash
# Install dependencies
bun install

# Build (outputs to dist/index.js and dist/lib.js)
bun run build

# Build the xterm.js shell app (outputs to dist/app/shell-app.html)
bun run build:app

# Type check
bun run typecheck

# Lint (Biome)
bun run lint

# Format / auto-fix (Biome)
bun run check

# Run unit tests
bun run test

# Run a single test file
bun test src/tools/read.test.ts

# Run E2E tests (no infra needed: HTTP, Node HTTP, WS, Auth)
bun run test:e2e:http

# Run full E2E tests (requires Docker emulators for S3 + Redis)
bun run infra:up
bun run test:e2e
bun run infra:down

# Run integration tests (requires Docker emulators)
bun run test:integration

# Launch MCP Inspector against in-memory provider with demo content
bun run inspect:memory
```

## Toolchain

Proto pins the Bun version via `.prototools`. Run `proto use` to install the pinned version. Linting/formatting uses Biome (`biome.json`), not ESLint/Prettier. Node.js `>= 20` is supported for CLI and HTTP transport.

## Architecture

### Entry and session kernel
`src/index.ts` parses CLI args, validates roots via `checkHealth()`, builds the `VirtualFS` (`src/bootstrap.ts`), creates an immutable `AppKernel` (`createAppKernel()`), and starts the selected transport with `createSessionMcpServer(kernel, sessionAuth)` as the per-session factory.

### StorageProvider
`src/providers/interface.ts` defines the provider contract (`getObject`, `putObject`, `deleteObject`, `copyObject`, `headObject`, `listObjects`, `createPrefix`, plus optional `getPresignedUrl`, tags/metadata, versioning, and `close`). Five implementations live in `src/providers/`: `S3Provider`, `AzureProvider`, `GcsProvider`, `MemoryProvider`, and `SqliteProvider` (plus `MultiProvider` in `src/lib.ts`).

### VirtualFS
`src/vfs.ts` is the single access point for all tool handlers and MCP Resources. In cached mode (`memory`, `fs`, `redis`), it maintains an in-memory inode overlay, directory index, and TTL-pruned tombstone map (5m TTL) with debounced metadata persistence (`250 ms`). With `--no-cache` (`PassThroughCache`), it runs as a purely stateless pass-through with zero overlay state and awaited provider writes.

### CacheStore
`src/cache/interface.ts` defines the cache contract (`memory`, `fs`, `redis`, and `PassThroughCache` for `--no-cache`). Failed `doFlush()` entries retain dirty state and log JSON errors to `stderr`.

### Tool modules & Shell
`src/tools/` implements all 31 MCP tools across `read.ts`, `write.ts`, `directory.ts`, `move.ts` (`--enable-delete` gated), `search.ts`, `info.ts`, `extended.ts`, `presigned.ts`, `metadata.ts`, `versioning.ts`, `ai-native.ts`, `patch.ts`, and `shell/index.ts` (+ `shell_app` MCP App UI in `src/server.ts`).
`src/tools/shell/` implements 19 built-in commands (`ls`, `cat`, `head`, `tail`, `cp`, `mv`, `rm`, `mkdir`, `touch`, `stat`, `find`, `grep`, `wc`, `du`, `echo`, `tee`, `diff`, `jq`, `cd`) with `|`, `<`, `>`, `>>`, `&&`, `||`, `;`, and per-command OAuth scope checks.

### Transports & OAuth 2.1 Resource Server
`src/transports/` provides STDIO (`stdio.ts`), Streamable HTTP (`http.ts` — Bun-native `Bun.serve()` and Node.js built-in `node:http`, zero Express dependency), and WebSocket (`ws.ts` — Bun-native).
`src/transports/middleware.ts` enforces loopback DNS rebinding `Host` validation, strict default-deny CORS / WS `Origin`, bounded LRU `InMemoryRateLimiter` (`--trust-proxy`), RFC 9728 metadata, and OAuth 2.1 JWKS bearer verification (`ExternalTokenVerifier` in `src/auth/verifier.ts`) with `Mcp-Session-Id` binding.

### Path validation
`src/path-utils.ts` validates every tool path, resource URI, and shell path against configured roots (blocking `\0`, `\`, `..` underflow, sibling prefixes, and cross-scheme injection) returning `"Access denied: path is outside allowed roots"`.

### npm library entry point
`src/lib.ts` (`dist/lib.js`) exports `VirtualFS`, `createAppKernel`, `createSessionMcpServer`, `createMcpServer`, providers, caches, `ExternalTokenVerifier`, `buildAuthContext`, `createPreflightMiddleware`, `executeShell`, DLP helpers, scope helpers, and path utilities.

### CLI flags
`--help`, `--version`, `--health-check`, `--transport`, `--port`, `--host`, `--allowed-hosts`, `--trust-proxy`, `--max-body-bytes`, `--auth <none|external>`, `--auth-issuer`, `--auth-jwks-uri`, `--auth-audience`, `--cors-origin`, `--rate-limit`, `--rate-limit-burst`, `--request-logging`, `--audit-log`, `--audit-log-file`, `--security-headers`, `--security-headers-config`, `--security-headers-config-file`, `--region`, `--endpoint`, `--cache-store`, `--cache-ttl`, `--sync-debounce`, `--cache-dir`, `--no-cache`, `--gcs-endpoint`, `--sqlite-db`, `--ca-file`, `--enable-delete`, `--enable-shell`, `--enable-dlp`, `--grep-max-objects`, `--seed-demo`.

## Releasing

Keep `version` in sync across `package.json`, `server.json`, and `CHANGELOG.md`. Tagging/releasing on `main` triggers `.github/workflows/publish.yml` (npm provenance publish + waiting for npm propagation + `mcp-publisher` MCP Registry publish) and `.github/workflows/docs.yml` (GitHub Pages versioned docs).

## Testing

- Unit suite (`bun run test`): covers providers, caches, VFS, path security, auth scopes & JWKS verifier, DLP, audit, rate limiter, tools, server kernel, CLI, and docs parity (`scripts/docs-parity.test.ts`).
- HTTP/WS/Auth E2E (`bun run test:e2e:http`): `src/transports/http.e2e.test.ts`, `src/transports/node-http.e2e.test.ts`, `src/transports/ws.e2e.test.ts`, `src/transports/auth.e2e.test.ts`.
- Full Infra E2E (`bun run test:e2e`): adds `src/server.e2e.test.ts` (STDIO + MinIO + Redis).
