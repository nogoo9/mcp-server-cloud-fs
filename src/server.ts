// src/server.ts

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SCOPES, type Scope, shouldRegisterTool } from "./auth/scopes.js";
import type { AuditLogger } from "./middleware/audit.js";
import {
	DEFAULT_DLP_PATTERNS,
	type DlpPattern,
	sanitizeContent,
} from "./middleware/dlp.js";
import type { ParsedRoot, StorageProvider } from "./providers/interface.js";
import { registerResources } from "./resources/index.js";
import { registerAiNativeTools } from "./tools/ai-native.js";
import { registerDirectoryTools } from "./tools/directory.js";
import { registerExtendedTools } from "./tools/extended.js";
import { registerInfoTools } from "./tools/info.js";
import { registerMetadataTools } from "./tools/metadata.js";
import { registerMoveTools } from "./tools/move.js";
import { registerPatchTools } from "./tools/patch.js";
import { registerPresignedTools } from "./tools/presigned.js";
import { registerReadTools } from "./tools/read.js";
import { registerSearchTools } from "./tools/search.js";
import { registerShellTool } from "./tools/shell/index.js";
import { registerVersioningTools } from "./tools/versioning.js";
import { registerWriteTools } from "./tools/write.js";
import type { VirtualFS } from "./vfs.js";

/**
 * Configuration object passed to {@link createAppKernel} or {@link createMcpServer}.
 *
 * Holds the VFS instance, configured storage roots, and feature flags
 * that control which tools are registered on the MCP server.
 *
 * @category Core
 */
export interface ServerContext {
	vfs: VirtualFS;
	roots: ParsedRoot[];
	/** The underlying StorageProvider, used for provider-specific features (e.g. presigned URLs). */
	provider: StorageProvider;
	/** Enable destructive file operations (`delete_file`, `move_file`). Default: false. */
	enableDelete?: boolean;
	/** Maximum number of objects grep_files will scan per call. Default: 100. */
	grepMaxObjects?: number;
	/** Maximum per-file byte size for grep_file / grep_files / shell grep. Default: 5 MB. */
	grepMaxFileBytes?: number;
	/** Enable the shell tool. Default: false. */
	enableShell?: boolean;
	/** Optional audit logger for tool invocation transparency. */
	auditLogger?: AuditLogger;
	/**
	 * OAuth scopes granted to the current session.
	 * When set, only tools matching these scopes are registered.
	 * Omit to register all tools (backwards-compatible default).
	 */
	grantedScopes?: Scope[];
	/** Enable DLP (Data Loss Prevention) content sanitization. */
	enableDlp?: boolean;
	/** Custom DLP patterns. When omitted, uses built-in defaults. */
	dlpPatterns?: DlpPattern[];
}

/**
 * Immutable startup kernel shared across per-session {@link McpServer} instances.
 *
 * @category Core
 */
export interface AppKernel {
	vfs: VirtualFS;
	roots: ParsedRoot[];
	provider: StorageProvider;
	enableDelete: boolean;
	grepMaxObjects: number;
	grepMaxFileBytes: number;
	enableShell: boolean;
	auditLogger?: AuditLogger | undefined;
	enableDlp: boolean;
	dlpPatterns?: readonly DlpPattern[] | undefined;
	shellAppHtml?: string | undefined;
	version: string;
}

/**
 * Per-session authentication metadata passed to {@link createSessionMcpServer}.
 *
 * @category Core
 */
export interface SessionAuth {
	sessionId?: string | undefined;
	subject?: string | undefined;
	grantedScopes?: readonly Scope[] | undefined;
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function readPackageVersion(): string {
	for (const candidate of [
		resolve(MODULE_DIR, "..", "package.json"),
		resolve(MODULE_DIR, "package.json"),
	]) {
		try {
			const raw = readFileSync(candidate, "utf8");
			const parsed = JSON.parse(raw) as { version?: unknown };
			if (typeof parsed.version === "string" && parsed.version.length > 0) {
				return parsed.version;
			}
		} catch {
			// try next candidate
		}
	}
	return "0.0.0";
}

async function loadShellAppHtml(): Promise<string | undefined> {
	const candidates = [
		resolve(MODULE_DIR, "..", "dist", "app", "shell-app.html"),
		resolve(MODULE_DIR, "app", "shell-app.html"),
	];
	for (const candidate of candidates) {
		try {
			const html = await readFile(candidate, "utf-8");
			if (html) return html;
		} catch {
			// try next candidate
		}
	}
	return undefined;
}

function resolveResourceScope(uri: string, roots: ParsedRoot[]): string {
	const cloudPath = uri.startsWith("cloud-fs://")
		? uri.slice("cloud-fs://".length)
		: uri;
	const isDir =
		cloudPath.endsWith("/") || roots.some((r) => r.uri === cloudPath);
	return isDir ? SCOPES.SEARCH : SCOPES.READ;
}

function wrapToolHandler(
	name: string,
	handler: (...args: unknown[]) => Promise<unknown>,
	ctx: ServerContext,
	dlpPatterns?: readonly DlpPattern[],
	sessionAuth?: SessionAuth,
) {
	return async (...handlerArgs: unknown[]) => {
		const start = performance.now();
		const rawArgs = (handlerArgs[0] ?? {}) as Record<string, unknown>;
		try {
			const result = (await handler(...handlerArgs)) as
				| {
						content?: Array<{ type?: string; text?: string }>;
						isError?: boolean;
				  }
				| undefined;

			let redactionCount = 0;
			if (dlpPatterns && result?.content && Array.isArray(result.content)) {
				for (const item of result.content) {
					if (item.type === "text" && typeof item.text === "string") {
						const res = sanitizeContent(item.text, dlpPatterns);
						item.text = res.sanitized;
						redactionCount += res.redactionCount;
					}
				}
			}

			if (ctx.auditLogger) {
				const isError = Boolean(result?.isError);
				const firstText = result?.content?.find(
					(c) => c.type === "text" && typeof c.text === "string",
				)?.text;
				ctx.auditLogger.logToolCall(name, rawArgs, {
					success: !isError,
					...(isError && firstText !== undefined && { error: firstText }),
					duration_ms: performance.now() - start,
					...(dlpPatterns && { redactionCount, dlpPatterns }),
					...(sessionAuth?.sessionId !== undefined && {
						sessionId: sessionAuth.sessionId,
					}),
					...(sessionAuth?.subject !== undefined && {
						subject: sessionAuth.subject,
					}),
				});
			}

			return result;
		} catch (err) {
			ctx.auditLogger?.logToolCall(name, rawArgs, {
				success: false,
				error: err instanceof Error ? err.message : String(err),
				duration_ms: performance.now() - start,
				...(dlpPatterns && { dlpPatterns }),
				...(sessionAuth?.sessionId !== undefined && {
					sessionId: sessionAuth.sessionId,
				}),
				...(sessionAuth?.subject !== undefined && {
					subject: sessionAuth.subject,
				}),
			});
			throw err;
		}
	};
}

function wrapResourceHandler(
	fallbackUri: string,
	handler: (...args: unknown[]) => Promise<unknown>,
	ctx: ServerContext,
	dlpPatterns?: readonly DlpPattern[],
	sessionAuth?: SessionAuth,
) {
	return async (uriArg: unknown, ...rest: unknown[]) => {
		const rawUri =
			uriArg instanceof URL
				? uriArg.href
				: typeof uriArg === "string"
					? uriArg
					: fallbackUri;
		if (rawUri.startsWith("ui://")) {
			return handler(uriArg, ...rest);
		}
		const uri = rawUri.replace(
			/^cloud-fs:\/\/([a-z][a-z0-9]*)\/\//,
			"cloud-fs://$1://",
		);
		const start = performance.now();
		const scope = resolveResourceScope(uri, ctx.roots);
		try {
			const result = (await handler(uriArg, ...rest)) as
				| { contents?: Array<{ text?: string }> }
				| undefined;

			let redactionCount = 0;
			if (dlpPatterns && result?.contents && Array.isArray(result.contents)) {
				for (const item of result.contents) {
					if (typeof item.text === "string") {
						const res = sanitizeContent(item.text, dlpPatterns);
						item.text = res.sanitized;
						redactionCount += res.redactionCount;
					}
				}
			}

			ctx.auditLogger?.logResourceRead(
				uri,
				scope,
				redactionCount,
				undefined,
				sessionAuth?.sessionId,
				sessionAuth?.subject,
				performance.now() - start,
			);
			return result;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			ctx.auditLogger?.logResourceRead(
				uri,
				scope,
				0,
				msg,
				sessionAuth?.sessionId,
				sessionAuth?.subject,
				performance.now() - start,
			);
			throw err;
		}
	};
}

/**
 * Try to register the shell as an MCP App (xterm.js UI).
 * Falls back silently if the bundled HTML is not available
 * (e.g. `bun run build:app` was not run).
 */
async function tryRegisterShellApp(
	server: McpServer,
	preloadedHtml?: string,
): Promise<void> {
	let registerAppTool: typeof import("@modelcontextprotocol/ext-apps/server").registerAppTool;
	let registerAppResource: typeof import("@modelcontextprotocol/ext-apps/server").registerAppResource;
	let RESOURCE_MIME_TYPE: string;

	try {
		const mod = await import("@modelcontextprotocol/ext-apps/server");
		registerAppTool = mod.registerAppTool;
		registerAppResource = mod.registerAppResource;
		RESOURCE_MIME_TYPE = mod.RESOURCE_MIME_TYPE;
	} catch {
		// ext-apps not installed — skip silently
		return;
	}

	const resourceUri = "ui://cloud-fs/shell-app.html";

	registerAppResource(
		server,
		resourceUri,
		resourceUri,
		{ mimeType: RESOURCE_MIME_TYPE },
		async () => {
			const html = preloadedHtml ?? (await loadShellAppHtml());
			if (!html) {
				return {
					contents: [
						{
							uri: resourceUri,
							mimeType: RESOURCE_MIME_TYPE,
							text: "<html><body><p>Shell app not built. Run: <code>bun run build:app</code></p></body></html>",
						},
					],
				};
			}
			return {
				contents: [
					{ uri: resourceUri, mimeType: RESOURCE_MIME_TYPE, text: html },
				],
			};
		},
	);

	const { z } = await import("zod");
	registerAppTool(
		server,
		"shell_app",
		{
			title: "Interactive Shell (UI)",
			description:
				"Opens an interactive terminal UI for executing cloud-fs shell commands. " +
				"Supports ls, cat, grep, find, and 13 more POSIX-like commands with piping (|) and redirection (>, >>).",
			inputSchema: {
				command: z
					.string()
					.optional()
					.describe("Optional initial command to execute"),
			},
			_meta: { ui: { resourceUri } },
		},
		async ({ command }) => {
			return {
				content: [
					{
						type: "text" as const,
						text: command
							? `Shell opened. Initial command: ${command}`
							: "Interactive shell opened. Type 'help' for available commands.",
					},
				],
			};
		},
	);
}

/**
 * Create an immutable {@link AppKernel} holding shared VFS, provider, DLP, audit,
 * version, and shell-app assets for reuse across per-session {@link McpServer} instances.
 *
 * @category Core
 */
export async function createAppKernel(ctx: ServerContext): Promise<AppKernel> {
	const dlpPatterns = ctx.enableDlp
		? (ctx.dlpPatterns ?? DEFAULT_DLP_PATTERNS)
		: undefined;
	const shellAppHtml = ctx.enableShell ? await loadShellAppHtml() : undefined;

	return {
		vfs: ctx.vfs,
		roots: ctx.roots,
		provider: ctx.provider,
		enableDelete: ctx.enableDelete ?? false,
		grepMaxObjects: ctx.grepMaxObjects ?? 100,
		grepMaxFileBytes: ctx.grepMaxFileBytes ?? 5 * 1024 * 1024,
		enableShell: ctx.enableShell ?? false,
		...(ctx.auditLogger !== undefined && { auditLogger: ctx.auditLogger }),
		enableDlp: ctx.enableDlp ?? false,
		...(dlpPatterns !== undefined && { dlpPatterns }),
		...(shellAppHtml !== undefined && { shellAppHtml }),
		version: readPackageVersion(),
	};
}

/**
 * Create a per-session {@link McpServer} sharing state from {@link AppKernel},
 * filtered to `sessionAuth.grantedScopes` and stamped with session identity in audit logs.
 *
 * @category Core
 */
export async function createSessionMcpServer(
	kernel: AppKernel,
	sessionAuth?: SessionAuth,
): Promise<McpServer> {
	const server = new McpServer({
		name: "mcp-server-cloud-fs",
		version: kernel.version,
	});

	const grantedScopes = sessionAuth?.grantedScopes
		? ([...sessionAuth.grantedScopes] as Scope[])
		: undefined;

	const sessionCtx: ServerContext = {
		vfs: kernel.vfs,
		roots: kernel.roots,
		provider: kernel.provider,
		enableDelete: kernel.enableDelete,
		grepMaxObjects: kernel.grepMaxObjects,
		grepMaxFileBytes: kernel.grepMaxFileBytes,
		enableShell: kernel.enableShell,
		enableDlp: kernel.enableDlp,
		...(kernel.auditLogger !== undefined && {
			auditLogger: kernel.auditLogger,
		}),
		...(grantedScopes !== undefined && { grantedScopes }),
	};

	const dlpPatterns = kernel.dlpPatterns;

	// Single unified tool adapter: scope gate -> handler -> DLP -> audit
	const originalRegisterTool = server.registerTool.bind(server);
	// biome-ignore lint/suspicious/noExplicitAny: wrapping generic registerTool overloads
	(server as any).registerTool = (name: string, ...rest: any[]) => {
		if (grantedScopes && !shouldRegisterTool(name, grantedScopes)) {
			return;
		}
		const handler = rest[rest.length - 1];
		if (
			typeof handler === "function" &&
			(dlpPatterns !== undefined || kernel.auditLogger !== undefined)
		) {
			rest[rest.length - 1] = wrapToolHandler(
				name,
				handler,
				sessionCtx,
				dlpPatterns,
				sessionAuth,
			);
		}
		// biome-ignore lint/suspicious/noExplicitAny: calling original overloaded registerTool
		return (originalRegisterTool as any)(name, ...rest);
	};

	registerReadTools(server, sessionCtx);
	registerWriteTools(server, sessionCtx);
	registerDirectoryTools(server, sessionCtx);
	registerMoveTools(server, sessionCtx);
	registerSearchTools(server, sessionCtx);
	registerInfoTools(server, sessionCtx);
	registerExtendedTools(server, sessionCtx);
	registerPresignedTools(server, sessionCtx);
	registerMetadataTools(server, sessionCtx);
	registerVersioningTools(server, sessionCtx);
	registerAiNativeTools(server, sessionCtx);
	registerPatchTools(server, sessionCtx);

	if (kernel.enableShell) {
		registerShellTool(server, sessionCtx);
		await tryRegisterShellApp(server, kernel.shellAppHtml);
	}

	// Wrap registerResource after tryRegisterShellApp so ui:// shell-app.html bypasses DLP/audit
	if (dlpPatterns !== undefined || kernel.auditLogger !== undefined) {
		const originalRegisterResource = server.registerResource.bind(server);
		// biome-ignore lint/suspicious/noExplicitAny: wrapping generic registerResource overloads
		(server as any).registerResource = (name: string, ...rest: any[]) => {
			const fallbackUri = typeof rest[0] === "string" ? rest[0] : name;
			const handler = rest[rest.length - 1];
			if (typeof handler === "function") {
				rest[rest.length - 1] = wrapResourceHandler(
					fallbackUri,
					handler,
					sessionCtx,
					dlpPatterns,
					sessionAuth,
				);
			}
			// biome-ignore lint/suspicious/noExplicitAny: calling original overloaded registerResource
			return (originalRegisterResource as any)(name, ...rest);
		};
	}

	// Read-only MCP Resources for client-side browsing
	registerResources(server, sessionCtx);

	return server;
}

/**
 * Create and configure a single-session MCP server with all cloud-fs tools.
 *
 * Convenience wrapper around {@link createAppKernel} and {@link createSessionMcpServer}.
 *
 * @param ctx - Server configuration including VFS, roots, and feature flags.
 * @returns A fully configured {@link McpServer} ready to be connected to a transport.
 *
 * @category Core
 */
export async function createMcpServer(ctx: ServerContext): Promise<McpServer> {
	const kernel = await createAppKernel(ctx);
	return createSessionMcpServer(kernel, {
		...(ctx.grantedScopes !== undefined && {
			grantedScopes: ctx.grantedScopes,
		}),
	});
}
