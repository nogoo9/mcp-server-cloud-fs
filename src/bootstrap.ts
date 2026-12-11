// src/bootstrap.ts
// Shared VFS initialization — used by both the MCP server (index.ts)
// and the interactive TUI (cli-tui.ts).

import { readFileSync } from "node:fs";
import { FilesystemStore } from "./cache/filesystem.js";
import type { CacheStore } from "./cache/interface.js";
import { MemoryStore } from "./cache/memory.js";
import { PassThroughCache } from "./cache/passthrough.js";
import { createRedisStore } from "./cache/redis.js";
import { AzureProvider } from "./providers/azure.js";
import { GcsProvider } from "./providers/gcs.js";
import type { ParsedRoot, StorageProvider } from "./providers/interface.js";
import { MemoryProvider } from "./providers/memory.js";
import { S3Provider } from "./providers/s3.js";
import { VirtualFS } from "./vfs.js";

// nosemgrep: redis-unencrypted-transport — help text documenting the default, not a connection
const DEFAULT_REDIS_URL = "redis://localhost:6379";

export interface BootstrapArgs {
	providerName: "s3" | "azure" | "gcs" | "memory" | "sqlite";
	rootUris: string[];
	region?: string;
	endpoint?: string;
	cacheStore: "memory" | "fs" | "redis";
	cacheTtlMs: number;
	syncDebounceMs: number;
	cacheDir?: string;
	noCache: boolean;
	gcsEndpoint?: string;
	sqliteDb?: string;
	caFile?: string;
}

export interface BootstrapResult {
	vfs: VirtualFS;
	roots: ParsedRoot[];
	provider: StorageProvider;
	/** Flush VFS and clean up cache timers and provider connections. Call on shutdown. */
	cleanup: () => Promise<void>;
}

/**
 * Parse and validate a numeric CLI flag within an inclusive range.
 */
export function parseNumericFlag(
	flag: string,
	raw: string | undefined,
	opts: { min: number; max: number; integer?: boolean },
): number {
	if (raw === undefined || raw.trim() === "") {
		throw new Error(`Missing value for ${flag}`);
	}
	const val = Number(raw);
	if (!Number.isFinite(val)) {
		throw new Error(`Invalid ${flag} value "${raw}": must be a finite number`);
	}
	if (opts.integer && !Number.isInteger(val)) {
		throw new Error(`Invalid ${flag} value "${raw}": must be an integer`);
	}
	if (val < opts.min || val > opts.max) {
		throw new Error(
			`Invalid ${flag} value ${val}: must be between ${opts.min} and ${opts.max}`,
		);
	}
	return val;
}

/**
 * Seed sample demo content into the primary configured root, respecting `root.prefix`.
 */
export async function seedDemoContent(
	vfs: VirtualFS,
	roots: ParsedRoot[],
): Promise<void> {
	const root = roots[0];
	if (!root) return;
	const base = root.prefix ? `${root.prefix}/` : "";
	const files: [string, string][] = [
		[
			"README.md",
			`# Cloud FS Demo

Welcome to the **cloud-fs** interactive shell!

## Quick Start
- \`ls\` — list files
- \`cat README.md\` — view this file
- \`head -n 5 data/users.csv\` — preview a CSV
- \`grep TODO src/app.ts\` — search for TODOs
- \`find -name "*.ts"\` — find TypeScript files
- \`wc src/app.ts\` — count lines/words/chars
- \`echo "hello" > notes.txt\` — write a file
- \`cat notes.txt | wc -l\` — pipe output

## Features
- Piping: \`cmd1 | cmd2 | cmd3\`
- Redirect: \`>\` (overwrite), \`>>\` (append), \`<\` (input)
- Interactive POSIX-like commands — type \`help\` for the full list
`,
		],
		[
			"data/users.csv",
			`id,name,email,role,active
1,Alice Chen,alice@example.com,admin,true
2,Bob Smith,bob@example.com,editor,true
3,Carol Wu,carol@example.com,viewer,false
4,Dave Jones,dave@example.com,editor,true
5,Eve Martin,eve@example.com,admin,true
6,Frank Lee,frank@example.com,viewer,true
7,Grace Kim,grace@example.com,editor,false
8,Hank Patel,hank@example.com,viewer,true
`,
		],
		[
			"data/config.json",
			`{
  "app": "cloud-fs-demo",
  "version": "0.7.1",
  "database": {
    "host": "localhost",
    "port": 5432,
    "name": "demo_db"
  },
  "features": {
    "auth": true,
    "logging": true,
    "cache_ttl_seconds": 300
  },
  "allowed_origins": [
    "https://example.com",
    "https://staging.example.com"
  ]
}
`,
		],
		[
			"data/logs.txt",
			`2024-01-15 08:23:01 INFO  Server started on port 3000
2024-01-15 08:23:02 INFO  Connected to database
2024-01-15 08:24:15 WARN  Slow query detected (1.2s): SELECT * FROM users
2024-01-15 08:30:00 INFO  Health check OK
2024-01-15 09:01:33 ERROR Connection timeout to redis:6379
2024-01-15 09:01:34 WARN  Falling back to in-memory cache
2024-01-15 09:15:00 INFO  Health check OK
2024-01-15 10:02:44 ERROR Unhandled exception in /api/users: TypeError
2024-01-15 10:02:45 INFO  Error reported to monitoring
2024-01-15 11:00:00 INFO  Health check OK
`,
		],
		[
			"src/app.ts",
			`// src/app.ts — Main application entry point
import { createServer } from "./server";
import { loadConfig } from "./utils";

// TODO: Add authentication middleware
// TODO: Implement rate limiting

const config = loadConfig();

export function start() {
  const server = createServer(config);
  server.listen(config.port, () => {
    console.log(\`Server running on port \${config.port}\`);
  });
}

// Handle graceful shutdown
process.on("SIGTERM", () => {
  console.log("Shutting down...");
  process.exit(0);
});

start();
`,
		],
		[
			"src/utils.ts",
			`// src/utils.ts — Shared utilities
// TODO: Add input validation helpers

export interface Config {
  port: number;
  dbUrl: string;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT) || 3000,
    dbUrl: process.env.DATABASE_URL || "postgres://localhost:5432/demo",
    logLevel: (process.env.LOG_LEVEL as Config["logLevel"]) || "info",
  };
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let size = bytes;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx++;
  }
  return \`\${size.toFixed(1)} \${units[idx]}\`;
}
`,
		],
		[
			"src/server.ts",
			`// src/server.ts — HTTP server setup
import type { Config } from "./utils";

export function createServer(config: Config) {
  // TODO: Add CORS middleware
  // TODO: Add request logging

  return {
    listen: (port: number, cb: () => void) => {
      cb();
    },
  };
}
`,
		],
		[
			"docs/getting-started.md",
			`# Getting Started

## Prerequisites
- Node.js >= 20
- A cloud storage account (S3, Azure, or GCS)

## Installation
\`\`\`bash
npm install @nogoo9/mcp-server-cloud-fs
\`\`\`

## Configuration
Set your credentials via environment variables:
\`\`\`
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
\`\`\`

## Usage
\`\`\`bash
npx cloud-fs-mcp s3 s3://my-bucket --enable-shell
\`\`\`
`,
		],
		[
			"docs/changelog.md",
			`# Changelog

## v0.7.1
- Hardened path confinement, cache durability, and native Node HTTP transport.

## v0.4.0
- Multi-transport: STDIO, Streamable HTTP, WebSocket
- Rate limiting, CORS, health checks, structured logging

## v0.3.0
- Added in-memory and SQLite providers
- Interactive shell with POSIX-like commands
`,
		],
	];

	for (const dir of ["data/", "src/", "docs/"]) {
		await vfs.put(root, `${base}${dir}`, Buffer.alloc(0));
	}

	for (const [key, content] of files) {
		await vfs.put(root, `${base}${key}`, Buffer.from(content, "utf8"));
	}
}

/**
 * Build a VFS instance from CLI-style arguments.
 * Returns the VFS, parsed roots, and a cleanup function for graceful shutdown.
 */
export async function buildVfs(
	args: BootstrapArgs,
	roots: ParsedRoot[],
): Promise<BootstrapResult> {
	// Read custom CA PEM once and pass to providers that support it.
	let caPem: Buffer | undefined;
	if (args.caFile) {
		try {
			caPem = readFileSync(args.caFile);
		} catch {
			throw new Error(`Cannot read --ca-file: ${args.caFile}`);
		}
		if (!caPem.toString().includes("-----BEGIN")) {
			throw new Error(
				`--ca-file does not appear to be a valid PEM file: ${args.caFile}`,
			);
		}
	}

	let provider: StorageProvider;
	if (args.providerName === "s3") {
		provider = new S3Provider({
			...(args.region !== undefined && { region: args.region }),
			...(args.endpoint !== undefined && { endpoint: args.endpoint }),
			...(caPem !== undefined && { caPem }),
		});
	} else if (args.providerName === "azure") {
		const connStr = process.env.AZURE_STORAGE_CONNECTION_STRING;
		if (!connStr) {
			throw new Error(
				"AZURE_STORAGE_CONNECTION_STRING env var is required for the azure provider.",
			);
		}
		provider = new AzureProvider({ connectionString: connStr });
	} else if (args.providerName === "memory") {
		provider = new MemoryProvider();
	} else if (args.providerName === "sqlite") {
		if (!args.sqliteDb)
			throw new Error("--sqlite-db is required for the sqlite provider.");
		// Dynamic import: SQLite drivers (bun:sqlite / better-sqlite3) may not be
		// available in all runtimes, so we avoid loading at module level.
		const { SqliteProvider } = await import("./providers/sqlite.js");
		provider = await SqliteProvider.create({ dbPath: args.sqliteDb });
	} else {
		provider = new GcsProvider({
			...(process.env.GOOGLE_CLOUD_PROJECT && {
				projectId: process.env.GOOGLE_CLOUD_PROJECT,
			}),
			...(args.gcsEndpoint !== undefined && {
				apiEndpoint: args.gcsEndpoint,
			}),
		});
	}

	const cacheOpts = {
		ttlMs: args.cacheTtlMs,
		syncDebounceMs: args.syncDebounceMs,
	};
	let cache: CacheStore;

	if (args.noCache) {
		cache = new PassThroughCache(provider);
	} else if (args.cacheStore === "fs") {
		if (!args.cacheDir)
			throw new Error("--cache-dir is required when --cache-store fs is set.");
		cache = new FilesystemStore(provider, args.cacheDir, cacheOpts);
	} else if (args.cacheStore === "redis") {
		const redisUrl = process.env.REDIS_URL ?? DEFAULT_REDIS_URL;
		// nosemgrep: redis-unencrypted-transport — intentional check to warn about unencrypted transport
		if (redisUrl.startsWith("redis://")) {
			console.warn(
				// nosemgrep: redis-unencrypted-transport
				"⚠  Redis connection uses unencrypted redis:// transport. " +
					"Set REDIS_URL=rediss://... for TLS in production.",
			);
		}
		cache = await createRedisStore(provider, redisUrl, cacheOpts, caPem);
	} else {
		cache = new MemoryStore(provider, cacheOpts);
	}

	const vfs = new VirtualFS(provider, cache);
	await vfs.hydrate();

	const cleanup = async () => {
		try {
			await vfs.flush();
		} catch (err) {
			console.error("Flush error:", err);
		} finally {
			try {
				await cache.dispose?.();
			} catch (err) {
				console.error("Cache dispose error:", err);
			}
			try {
				await provider.close?.();
			} catch (err) {
				console.error("Provider close error:", err);
			}
		}
	};

	return { vfs, roots, provider, cleanup };
}
