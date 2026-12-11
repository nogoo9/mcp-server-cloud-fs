#!/usr/bin/env node
// src/cli-tui.ts
// Entry point for the `cloud-fs` interactive shell binary.
// Reuses the same provider/cache/VFS stack as the MCP server,
// but launches a terminal REPL instead of an MCP transport.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BootstrapArgs } from "./bootstrap.js";
import { buildVfs, parseNumericFlag, seedDemoContent } from "./bootstrap.js";
import { parseUri } from "./path-utils.js";
import { startTui } from "./tui.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function readPackageVersion(): string {
	for (const candidate of [
		resolve(MODULE_DIR, "..", "package.json"),
		resolve(MODULE_DIR, "package.json"),
	]) {
		try {
			const parsed = JSON.parse(readFileSync(candidate, "utf8")) as {
				version?: unknown;
			};
			if (typeof parsed.version === "string" && parsed.version.length > 0) {
				return parsed.version;
			}
		} catch {
			// try next candidate
		}
	}
	return "0.0.0";
}

// ── Config file loader ─────────────────────────────────────────────────────

interface ConfigFile {
	provider?: string;
	roots?: string[];
	region?: string;
	endpoint?: string;
	enableDelete?: boolean;
	gcsEndpoint?: string;
	sqliteDb?: string;
	caFile?: string;
	seedDemo?: boolean;
	cache?: {
		store?: string;
		ttlSeconds?: number;
		syncDebounceMs?: number;
		dir?: string;
		noCache?: boolean;
	};
}

function loadConfigFile(): ConfigFile {
	const paths = [
		resolve("cloud-fs.json"),
		join(homedir(), ".config", "cloud-fs", "config.json"),
	];
	let merged: ConfigFile = {};
	// Load in reverse order so CWD file takes precedence
	for (const p of paths.reverse()) {
		if (existsSync(p)) {
			try {
				const raw = readFileSync(p, "utf8");
				const parsed = JSON.parse(raw) as ConfigFile;
				merged = { ...merged, ...parsed };
			} catch (err) {
				console.error(`Warning: failed to parse config ${p}: ${err}`);
			}
		}
	}
	return merged;
}

// ── Usage ──────────────────────────────────────────────────────────────────

function getUsageText(): string {
	return `Usage: cloud-fs [provider] [root-uri...] [options]

Interactive shell for cloud object storage.

  cloud-fs s3 s3://my-bucket
  cloud-fs memory mem://demo --seed-demo
  cloud-fs                                  (reads cloud-fs.json)

Providers:
  s3      Amazon S3 / S3-compatible (MinIO, RustFS)
  azure   Azure Blob Storage
  gcs     Google Cloud Storage
  memory  In-memory (ephemeral)
  sqlite  SQLite (persistent local)

Options:
  -h, --help                 Show this help message and exit
  -v, --version              Print package version and exit
  --health-check             Verify root connectivity/credentials and exit
  --region <region>          Provider region (S3, GCS)
  --endpoint <url>           Custom endpoint (S3-compatible)
  --enable-delete            Allow rm and mv commands
  --seed-demo                Seed with sample files for exploration
  --sqlite-db <path>         SQLite database file path
  --gcs-endpoint <url>       Custom endpoint for GCS
  --ca-file <path>           PEM CA bundle for S3/Redis TLS
  --cache-store <type>       Cache backend: memory (default), fs, redis
  --cache-ttl <seconds>      Cache TTL (default: 60)
  --sync-debounce <ms>       Write debounce window in ms (default: 2000)
  --cache-dir <path>         Required when --cache-store fs
  --no-cache                 Disable caching (stateless pass-through mode)

Config file:
  Reads cloud-fs.json from CWD, then ~/.config/cloud-fs/config.json.
  CLI flags override config file values.
`;
}

function usage(exitCode = 1): never {
	if (exitCode === 0) {
		console.log(getUsageText());
	} else {
		console.error(getUsageText());
	}
	process.exit(exitCode);
}

// ── Arg parsing ────────────────────────────────────────────────────────────

interface TuiCliArgs extends BootstrapArgs {
	enableDelete: boolean;
	seedDemo: boolean;
	healthCheck: boolean;
}

function parseArgs(argv: string[]): TuiCliArgs {
	const args = argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		usage(0);
	}
	if (args.includes("--version") || args.includes("-v")) {
		console.log(readPackageVersion());
		process.exit(0);
	}

	const config = loadConfigFile();
	const validProviders = ["s3", "azure", "gcs", "memory", "sqlite"];
	let providerName: string | undefined;
	const rootUris: string[] = [];
	let region: string | undefined = config.region;
	let endpoint: string | undefined = config.endpoint;
	let enableDelete = config.enableDelete ?? false;
	let seedDemo = config.seedDemo ?? false;
	let healthCheck = false;
	let gcsEndpoint: string | undefined = config.gcsEndpoint;
	let sqliteDb: string | undefined = config.sqliteDb;
	let caFile: string | undefined = config.caFile;
	let cacheStore: "memory" | "fs" | "redis" =
		(config.cache?.store as "memory" | "fs" | "redis") ?? "memory";
	let cacheTtlMs = (config.cache?.ttlSeconds ?? 60) * 1000;
	let syncDebounceMs = config.cache?.syncDebounceMs ?? 2000;
	let cacheDir: string | undefined = config.cache?.dir;
	let noCache = config.cache?.noCache ?? false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (i === 0 && validProviders.includes(arg)) {
			providerName = arg;
		} else if (
			arg.startsWith("s3://") ||
			arg.startsWith("az://") ||
			arg.startsWith("gs://") ||
			arg.startsWith("mem://") ||
			arg.startsWith("sqlite://")
		) {
			rootUris.push(arg);
		} else if (arg === "--region") {
			region = args[++i];
		} else if (arg === "--endpoint") {
			endpoint = args[++i];
		} else if (arg === "--enable-delete") {
			enableDelete = true;
		} else if (arg === "--seed-demo") {
			seedDemo = true;
		} else if (arg === "--health-check") {
			healthCheck = true;
		} else if (arg === "--gcs-endpoint") {
			gcsEndpoint = args[++i];
		} else if (arg === "--sqlite-db") {
			sqliteDb = args[++i];
		} else if (arg === "--ca-file") {
			caFile = args[++i];
		} else if (arg === "--cache-store") {
			const val = args[++i];
			if (val !== "memory" && val !== "fs" && val !== "redis") {
				console.error(`Invalid --cache-store: ${val}`);
				usage();
			}
			cacheStore = val;
		} else if (arg === "--cache-ttl") {
			try {
				cacheTtlMs =
					parseNumericFlag(arg, args[++i], { min: 1, max: 86400 }) * 1000;
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				usage();
			}
		} else if (arg === "--sync-debounce") {
			try {
				syncDebounceMs = parseNumericFlag(arg, args[++i], {
					min: 0,
					max: 3_600_000,
					integer: true,
				});
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				usage();
			}
		} else if (arg === "--cache-dir") {
			cacheDir = args[++i];
		} else if (arg === "--no-cache") {
			noCache = true;
		} else {
			console.error(`Unknown argument: ${arg}`);
			usage();
		}
	}

	// Fall back to config file values
	if (!providerName) providerName = config.provider;
	if (rootUris.length === 0 && config.roots) rootUris.push(...config.roots);

	if (!providerName || rootUris.length === 0) {
		console.error("Error: provider and at least one root URI required.\n");
		usage();
	}
	if (!noCache && syncDebounceMs >= cacheTtlMs) {
		console.error(
			`Error: --sync-debounce (${syncDebounceMs} ms) must be less than --cache-ttl (${cacheTtlMs} ms).`,
		);
		usage();
	}

	return {
		providerName: providerName as TuiCliArgs["providerName"],
		rootUris,
		...(region !== undefined && { region }),
		...(endpoint !== undefined && { endpoint }),
		cacheStore,
		cacheTtlMs,
		syncDebounceMs,
		...(cacheDir !== undefined && { cacheDir }),
		noCache,
		enableDelete,
		seedDemo,
		healthCheck,
		...(gcsEndpoint !== undefined && { gcsEndpoint }),
		...(sqliteDb !== undefined && { sqliteDb }),
		...(caFile !== undefined && { caFile }),
	};
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	const args = parseArgs(process.argv);
	const roots = args.rootUris.map(parseUri);

	const { vfs, provider, cleanup } = await buildVfs(args, roots);

	if (args.healthCheck) {
		const { checkHealth, formatHealthReport } = await import("./health.js");
		let allHealthy = true;
		for (const root of roots) {
			const report = await checkHealth(provider, root, { testWrite: false });
			process.stdout.write(`${formatHealthReport(report)}\n`);
			if (!report.readable) allHealthy = false;
		}
		await cleanup();
		process.exit(allHealthy ? 0 : 1);
	}

	if (args.seedDemo) {
		await seedDemoContent(vfs, roots);
		console.error("Demo content seeded.\n");
	}

	await startTui(vfs, roots, cleanup, {
		enableDelete: args.enableDelete,
	});
}

main().catch((err: unknown) => {
	console.error("Fatal error:", err);
	process.exit(1);
});
