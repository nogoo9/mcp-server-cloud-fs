#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildVfs, parseNumericFlag, seedDemoContent } from "./bootstrap.js";
import { parseUri } from "./path-utils.js";
import { createAppKernel, createSessionMcpServer } from "./server.js";
import {
	createTransport,
	DEFAULT_TRANSPORT_OPTIONS,
	type TransportType,
} from "./transports/index.js";

// nosemgrep: redis-unencrypted-transport — help text documenting the default, not a connection
const DEFAULT_REDIS_URL = "redis://localhost:6379";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export function readPackageVersion(): string {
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

function getUsageText(): string {
	return `Usage: cloud-fs-mcp <s3|azure|gcs|memory|sqlite> <root-uri> [root-uri...] [options]

Providers:
  s3      Amazon S3 / S3-compatible (MinIO, RustFS). Root URI: s3://bucket/prefix
  azure   Azure Blob Storage. Root URI: az://container/prefix
  gcs     Google Cloud Storage. Root URI: gs://bucket/prefix
  memory  In-memory (ephemeral, for demos). Root URI: mem://bucket-name
  sqlite  SQLite (persistent local). Root URI: sqlite://bucket-name

General:
  -h, --help                     Show this help message and exit
  -v, --version                  Print package version and exit
  --health-check                 Verify root connectivity/credentials and exit

Transport & Network:
  --transport <stdio|http|ws>    Transport protocol (default: stdio)
  --port <number>                Listen port for http/ws (default: 3000)
  --host <address>               Bind address for http/ws (default: 127.0.0.1)
  --allowed-hosts <hosts>        Extra Host headers permitted on loopback binds (repeatable or comma-separated)
  --trust-proxy                  Trust X-Forwarded-For / X-Real-IP headers for rate limiting
  --max-body-bytes <bytes>       Max HTTP JSON body or WS payload size in bytes (default: 10485760)

Authentication (http/ws only):
  --auth <none|external>         Auth mode (default: none)
  --auth-issuer <url>            Expected OAuth 2.1 issuer URL (required with --auth external)
  --auth-jwks-uri <url>          JWKS URI for JWT verification (required with --auth external)
  --auth-audience <string>       Expected token audience (external mode)

Production (http/ws only):
  --cors-origin <origin>         Allowed CORS / WS origin (repeatable; empty = localhost-only)
  --rate-limit <req/min>         Rate limit per client (default: 0 = disabled)
  --rate-limit-burst <n>         Burst allowance (default: 10)
  --request-logging              Enable structured JSON request logging
  --audit-log                    Enable structured tool invocation audit logging to stderr
  --audit-log-file <path>        Write audit logs to a file instead of stderr
  --security-headers             Enable security headers via nosecone
  --security-headers-config <json>       Inline JSON config for nosecone options
  --security-headers-config-file <path>  Load nosecone config from a JSON file

Storage & Cache:
  --region <region>              Provider region (S3, GCS)
  --endpoint <url>               Custom endpoint (S3-compatible: MinIO, RustFS)
  --cache-store <memory|fs|redis> Cache backend (default: memory)
  --cache-ttl <seconds>          Cache TTL in seconds (default: 60)
  --sync-debounce <ms>           Write debounce window in ms (default: 2000)
  --cache-dir <path>             Required when --cache-store fs
  --no-cache                     Disable caching (stateless pass-through mode)
  --gcs-endpoint <url>           Custom endpoint for GCS
  --sqlite-db <path>             SQLite database file path
  --ca-file <path>               PEM CA bundle for S3-compatible endpoints and Redis TLS

Tools:
  --enable-delete                Enable destructive tools (delete_file, move_file; disabled by default)
  --enable-shell                 Enable the shell tool (disabled by default)
  --enable-dlp                   Enable DLP content sanitization (redacts PII/secrets from responses)
  --grep-max-objects <n>         Max objects grep_files will scan per call (default: 100)
  --seed-demo                    Seed the VFS with sample files for demo / exploration

Credentials are always sourced from SDK credential chains (env, ~/.aws, ADC, etc.).
Redis URL via env: REDIS_URL (default: ${DEFAULT_REDIS_URL}, use rediss:// for TLS)
Custom CA via env: NODE_EXTRA_CA_CERTS=<path> (or use --ca-file <path> for S3-compatible + Redis)
`;
}

export interface CliArgs {
	providerName: "s3" | "azure" | "gcs" | "memory" | "sqlite";
	rootUris: string[];
	region?: string;
	endpoint?: string;
	cacheStore: "memory" | "fs" | "redis";
	cacheTtlMs: number;
	syncDebounceMs: number;
	cacheDir?: string;
	noCache: boolean;
	enableDelete: boolean;
	grepMaxObjects: number;
	gcsEndpoint?: string;
	enableShell: boolean;
	sqliteDb?: string;
	seedDemo: boolean;
	healthCheck: boolean;
	transport: TransportType;
	port: number;
	host: string;
	allowedHosts: string[];
	trustProxy: boolean;
	maxBodyBytes: number;
	auth: "none" | "external";
	authIssuer?: string;
	authJwksUri?: string;
	authAudience?: string;
	corsOrigins: string[];
	rateLimit: number;
	rateLimitBurst: number;
	requestLogging: boolean;
	enableSecurityHeaders: boolean;
	securityHeadersOptions?: Record<string, unknown>;
	caFile?: string;
	auditLog: boolean;
	auditLogFile?: string;
	enableDlp: boolean;
}

function requireArg(args: string[], index: number, flag: string): string {
	const value = args[index];
	if (value === undefined) {
		throw new Error(`Missing value for ${flag}`);
	}
	return value;
}

export function parseArgs(argv: string[]): CliArgs {
	const args = argv.slice(2);
	if (args.length < 2) {
		throw new Error("Provider and at least one root URI are required.");
	}

	const providerArg = args[0]!;
	const validProviders = ["s3", "azure", "gcs", "memory", "sqlite"];
	if (!validProviders.includes(providerArg)) {
		throw new Error(`Invalid provider: ${providerArg}`);
	}

	const rootUris: string[] = [];
	let region: string | undefined;
	let endpoint: string | undefined;
	let cacheStore: "memory" | "fs" | "redis" = "memory";
	let cacheTtlMs = 60_000;
	let syncDebounceMs = 2_000;
	let cacheDir: string | undefined;
	let noCache = false;
	let enableDelete = false;
	let grepMaxObjects = 100;
	let gcsEndpoint: string | undefined;
	let enableShell = false;
	let sqliteDb: string | undefined;
	let seedDemo = false;
	let healthCheck = false;
	let caFile: string | undefined;
	let enableDlp = false;

	let transport: TransportType = "stdio";
	let port = DEFAULT_TRANSPORT_OPTIONS.port;
	let host = DEFAULT_TRANSPORT_OPTIONS.host;
	const allowedHosts: string[] = [];
	let trustProxy = false;
	let maxBodyBytes = DEFAULT_TRANSPORT_OPTIONS.maxBodyBytes;
	let auth: "none" | "external" = "none";
	let authIssuer: string | undefined;
	let authJwksUri: string | undefined;
	let authAudience: string | undefined;
	const corsOrigins: string[] = [];
	let rateLimit = 0;
	let rateLimitBurst = 10;
	let requestLogging = false;
	let auditLog = false;
	let auditLogFile: string | undefined;
	let enableSecurityHeaders = false;
	let securityHeadersOptions: Record<string, unknown> | undefined;

	for (let i = 1; i < args.length; i++) {
		const arg = args[i]!;
		if (
			arg.startsWith("s3://") ||
			arg.startsWith("az://") ||
			arg.startsWith("gs://") ||
			arg.startsWith("mem://") ||
			arg.startsWith("sqlite://")
		) {
			rootUris.push(arg);
		} else if (arg === "--region") {
			region = requireArg(args, ++i, arg);
		} else if (arg === "--endpoint") {
			endpoint = requireArg(args, ++i, arg);
		} else if (arg === "--cache-store") {
			const val = requireArg(args, ++i, arg);
			if (val !== "memory" && val !== "fs" && val !== "redis") {
				throw new Error(`Invalid --cache-store value: ${val}`);
			}
			cacheStore = val;
		} else if (arg === "--cache-ttl") {
			cacheTtlMs =
				parseNumericFlag(arg, args[++i], { min: 1, max: 86400 }) * 1000;
		} else if (arg === "--sync-debounce") {
			syncDebounceMs = parseNumericFlag(arg, args[++i], {
				min: 0,
				max: 3_600_000,
				integer: true,
			});
		} else if (arg === "--cache-dir") {
			cacheDir = requireArg(args, ++i, arg);
		} else if (arg === "--no-cache") {
			noCache = true;
		} else if (arg === "--enable-delete") {
			enableDelete = true;
		} else if (arg === "--grep-max-objects") {
			grepMaxObjects = parseNumericFlag(arg, args[++i], {
				min: 1,
				max: 100_000,
				integer: true,
			});
		} else if (arg === "--gcs-endpoint") {
			gcsEndpoint = requireArg(args, ++i, arg);
		} else if (arg === "--enable-shell") {
			enableShell = true;
		} else if (arg === "--sqlite-db") {
			sqliteDb = requireArg(args, ++i, arg);
		} else if (arg === "--seed-demo") {
			seedDemo = true;
		} else if (arg === "--health-check") {
			healthCheck = true;
		} else if (arg === "--enable-dlp") {
			enableDlp = true;
		} else if (arg === "--transport") {
			const val = requireArg(args, ++i, arg);
			if (val !== "stdio" && val !== "http" && val !== "ws") {
				throw new Error(
					`Invalid --transport value: ${val}. Must be stdio, http, or ws.`,
				);
			}
			transport = val;
		} else if (arg === "--port") {
			port = parseNumericFlag(arg, args[++i], {
				min: 1,
				max: 65535,
				integer: true,
			});
		} else if (arg === "--host") {
			host = requireArg(args, ++i, arg);
		} else if (arg === "--allowed-hosts") {
			const raw = requireArg(args, ++i, arg);
			for (const entry of raw.split(",")) {
				const trimmed = entry.trim();
				if (trimmed.length > 0) allowedHosts.push(trimmed);
			}
		} else if (arg === "--trust-proxy") {
			trustProxy = true;
		} else if (arg === "--max-body-bytes") {
			maxBodyBytes = parseNumericFlag(arg, args[++i], {
				min: 1024,
				max: 104_857_600,
				integer: true,
			});
		} else if (arg === "--auth") {
			const val = requireArg(args, ++i, arg);
			if (val !== "none" && val !== "external") {
				throw new Error(
					val === "builtin"
						? "--auth builtin was removed in v1.0.0. Use --auth external with an external OAuth 2.1 IdP (--auth-jwks-uri and --auth-issuer)."
						: `Invalid --auth value: ${val}. Must be none or external.`,
				);
			}
			auth = val;
		} else if (arg === "--auth-issuer") {
			authIssuer = requireArg(args, ++i, arg);
		} else if (arg === "--auth-jwks-uri") {
			authJwksUri = requireArg(args, ++i, arg);
		} else if (arg === "--auth-audience") {
			authAudience = requireArg(args, ++i, arg);
		} else if (arg === "--auth-client-credentials") {
			throw new Error(
				"--auth-client-credentials was removed in v1.0.0. Issue client-credentials JWTs at your external IdP and validate via --auth external.",
			);
		} else if (arg === "--auth-enterprise-idp") {
			throw new Error(
				"--auth-enterprise-idp was removed in v1.0.0. Pass your enterprise IdP's --auth-jwks-uri and --auth-issuer with --auth external.",
			);
		} else if (arg === "--cors-origin") {
			corsOrigins.push(requireArg(args, ++i, arg));
		} else if (arg === "--rate-limit") {
			rateLimit = parseNumericFlag(arg, args[++i], { min: 0, max: 100_000 });
		} else if (arg === "--rate-limit-burst") {
			rateLimitBurst = parseNumericFlag(arg, args[++i], {
				min: 1,
				max: 10_000,
				integer: true,
			});
		} else if (arg === "--request-logging") {
			requestLogging = true;
		} else if (arg === "--audit-log") {
			auditLog = true;
		} else if (arg === "--audit-log-file") {
			auditLog = true;
			auditLogFile = requireArg(args, ++i, arg);
		} else if (arg === "--ca-file") {
			caFile = requireArg(args, ++i, arg);
		} else if (arg === "--security-headers") {
			enableSecurityHeaders = true;
		} else if (arg === "--security-headers-config") {
			enableSecurityHeaders = true;
			const rawJson = requireArg(args, ++i, arg);
			try {
				securityHeadersOptions = JSON.parse(rawJson) as Record<string, unknown>;
			} catch {
				throw new Error("--security-headers-config value must be valid JSON.");
			}
		} else if (arg === "--security-headers-config-file") {
			enableSecurityHeaders = true;
			const filePath = requireArg(args, ++i, arg);
			try {
				const raw = readFileSync(filePath, "utf8");
				securityHeadersOptions = JSON.parse(raw) as Record<string, unknown>;
			} catch {
				throw new Error(
					`Cannot read or parse --security-headers-config-file: ${filePath}`,
				);
			}
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (rootUris.length === 0) {
		throw new Error("At least one root URI is required.");
	}
	if (!noCache && syncDebounceMs >= cacheTtlMs) {
		throw new Error(
			`--sync-debounce (${syncDebounceMs} ms) must be less than --cache-ttl (${cacheTtlMs} ms) to avoid TTL eviction before flush.`,
		);
	}
	if (cacheStore === "fs" && !cacheDir) {
		throw new Error("--cache-dir is required when --cache-store fs is set.");
	}
	if (providerArg === "sqlite" && !sqliteDb) {
		throw new Error("--sqlite-db is required for the sqlite provider.");
	}
	if (auth === "external" && (!authJwksUri || !authIssuer)) {
		throw new Error(
			"--auth external requires both --auth-jwks-uri and --auth-issuer.",
		);
	}

	return {
		providerName: providerArg as CliArgs["providerName"],
		rootUris,
		...(region !== undefined && { region }),
		...(endpoint !== undefined && { endpoint }),
		cacheStore,
		cacheTtlMs,
		syncDebounceMs,
		...(cacheDir !== undefined && { cacheDir }),
		noCache,
		enableDelete,
		grepMaxObjects,
		...(gcsEndpoint !== undefined && { gcsEndpoint }),
		enableShell,
		...(sqliteDb !== undefined && { sqliteDb }),
		seedDemo,
		healthCheck,
		transport,
		port,
		host,
		allowedHosts,
		trustProxy,
		maxBodyBytes,
		auth,
		...(authIssuer !== undefined && { authIssuer }),
		...(authJwksUri !== undefined && { authJwksUri }),
		...(authAudience !== undefined && { authAudience }),
		corsOrigins,
		rateLimit,
		rateLimitBurst,
		requestLogging,
		auditLog,
		...(auditLogFile !== undefined && { auditLogFile }),
		enableSecurityHeaders,
		...(securityHeadersOptions !== undefined && { securityHeadersOptions }),
		...(caFile !== undefined && { caFile }),
		enableDlp,
	};
}

export function createShutdownHandler(deps: {
	stopTransport: () => Promise<void>;
	cleanup: () => Promise<void>;
	closeAudit?: () => Promise<void> | void;
	onExit?: (code: number) => void;
}): (signal: string) => Promise<void> {
	let shuttingDown = false;
	const exit = deps.onExit ?? ((code: number) => process.exit(code));

	return async (signal: string): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		let exitCode = 0;

		if (signal !== "EOF") {
			console.error(`\nReceived ${signal}, flushing dirty cache entries...`);
		}
		try {
			await deps.stopTransport();
		} catch (err) {
			console.error("Transport stop error:", err);
			exitCode = 1;
		}
		try {
			await deps.cleanup();
		} catch (err) {
			console.error("Cache/VFS flush failed during shutdown:", err);
			exitCode = 1;
		}
		try {
			await deps.closeAudit?.();
		} catch (err) {
			console.error("Audit sink close error:", err);
		}
		exit(exitCode);
	};
}

async function main(): Promise<void> {
	const rawArgs = process.argv.slice(2);
	if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
		console.log(getUsageText());
		process.exit(0);
	}
	if (rawArgs.includes("--version") || rawArgs.includes("-v")) {
		console.log(readPackageVersion());
		process.exit(0);
	}

	let args: CliArgs;
	try {
		args = parseArgs(process.argv);
	} catch (err) {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		console.error(getUsageText());
		process.exit(1);
	}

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
		console.error(
			"Demo content seeded — try: ls, cat README.md, grep TODO, find -name *.ts",
		);
	}

	// Set up audit logging if enabled
	let auditLogger: import("./middleware/audit.js").AuditLogger | undefined;
	if (args.auditLog) {
		const { AuditLogger, StderrAuditSink, FileAuditSink } = await import(
			"./middleware/audit.js"
		);
		const sink = args.auditLogFile
			? new FileAuditSink(args.auditLogFile)
			: new StderrAuditSink();
		auditLogger = new AuditLogger(sink);
	}

	// Startup credential validation — verify provider can authenticate
	const { checkHealth, formatHealthReport } = await import("./health.js");
	for (const root of roots) {
		const report = await checkHealth(provider, root);
		if (!report.readable) {
			process.stderr.write(`\n${formatHealthReport(report)}\n`);
			await cleanup();
			await auditLogger?.close();
			process.exit(1);
		}
	}

	if (
		args.transport !== "stdio" &&
		args.host !== "127.0.0.1" &&
		args.host !== "localhost" &&
		args.host !== "::1" &&
		args.corsOrigins.length === 0
	) {
		console.error(
			`Warning: Binding ${args.transport} transport to non-loopback address '${args.host}' without --cors-origin. ` +
				"Browser requests from non-localhost origins will be rejected (403).",
		);
	}

	const kernel = await createAppKernel({
		vfs,
		roots,
		provider,
		enableDelete: args.enableDelete,
		grepMaxObjects: args.grepMaxObjects,
		enableShell: args.enableShell,
		enableDlp: args.enableDlp,
		...(auditLogger !== undefined && { auditLogger }),
	});

	const managed = await createTransport(args.transport, {
		...DEFAULT_TRANSPORT_OPTIONS,
		port: args.port,
		host: args.host,
		allowedHosts: args.allowedHosts,
		trustProxy: args.trustProxy,
		maxBodyBytes: args.maxBodyBytes,
		corsOrigins: args.corsOrigins,
		auth: args.auth,
		authIssuer: args.authIssuer,
		authJwksUri: args.authJwksUri,
		authAudience: args.authAudience,
		rateLimit: args.rateLimit,
		rateLimitBurst: args.rateLimitBurst,
		requestLogging: args.requestLogging,
		enableSecurityHeaders: args.enableSecurityHeaders,
		securityHeadersOptions: args.securityHeadersOptions,
	});

	const flushAndExit = createShutdownHandler({
		stopTransport: () => managed.stop(),
		cleanup,
		closeAudit: () => auditLogger?.close(),
	});

	process.on("SIGTERM", () => {
		void flushAndExit("SIGTERM");
	});
	process.on("SIGINT", () => {
		void flushAndExit("SIGINT");
	});
	if (args.transport === "stdio" && managed.transport) {
		managed.transport.onclose = () => {
			void flushAndExit("EOF");
		};
	}

	await managed.start((sessionAuth) =>
		createSessionMcpServer(kernel, sessionAuth),
	);

	console.error(
		`cloud-fs-mcp started — transport: ${args.transport}, provider: ${args.providerName}, roots: ${args.rootUris.join(", ")}`,
	);
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMainModule()) {
	main().catch((err: unknown) => {
		console.error("Fatal error:", err);
		process.exit(1);
	});
}
