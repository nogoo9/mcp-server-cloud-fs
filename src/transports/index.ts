// src/transports/index.ts
// Transport factory — runtime detection and unified config interface.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { SessionAuth } from "../server.js";

/** Supported transport protocols. @category Transports */
export type TransportType = "stdio" | "http" | "ws";

/** Factory invoked per session/connection to create an isolated {@link McpServer}. @category Transports */
export type SessionServerFactory = (
	sessionAuth: SessionAuth,
) => Promise<McpServer> | McpServer;

/**
 * Configuration for HTTP and WebSocket transports.
 *
 * @category Transports
 */
export interface TransportOptions {
	/** Listen port for http/ws transports. Default: 3000. */
	port: number;
	/** Bind address for http/ws transports. Default: "127.0.0.1". */
	host: string;
	/** Allowed CORS / WS origins. Empty = localhost-only default-deny. */
	corsOrigins: string[];
	/** Auth mode. */
	auth: "none" | "external";
	/** OAuth issuer URL (validated against `iss` and advertised via RFC 9728). */
	authIssuer?: string | undefined;
	/** JWKS URI for token verification (external mode). */
	authJwksUri?: string | undefined;
	/** Expected token audience (external mode). */
	authAudience?: string | undefined;
	/** Rate limit requests per minute per client. 0 = disabled (default). */
	rateLimit: number;
	/** Rate limit burst allowance. Default: 10. */
	rateLimitBurst: number;
	/** Trust `X-Forwarded-For` / `X-Real-IP` headers for rate-limiting behind a proxy. Default: false. */
	trustProxy: boolean;
	/** Extra `Host` header values permitted on loopback binds (DNS rebinding allowlist). */
	allowedHosts: string[];
	/** Maximum HTTP JSON body size or WebSocket payload length in bytes. Default: 10 MB. */
	maxBodyBytes: number;
	/** Maximum concurrent HTTP/WS sessions before returning 503. Default: 100. */
	maxSessions: number;
	/** Idle session eviction TTL in ms. Default: 1_800_000 (30 min). */
	sessionIdleTtlMs: number;
	/** Enable structured JSON request logging to stderr. */
	requestLogging: boolean;
	/** Enable security headers via nosecone (requires nosecone peer dependency). */
	enableSecurityHeaders: boolean;
	/** Custom nosecone options for security headers. See nosecone docs for available options. */
	securityHeadersOptions?: Record<string, unknown> | undefined;
}

export const DEFAULT_TRANSPORT_OPTIONS: TransportOptions = {
	port: 3000,
	host: "127.0.0.1",
	corsOrigins: [],
	auth: "none",
	rateLimit: 0,
	rateLimitBurst: 10,
	trustProxy: false,
	allowedHosts: [],
	maxBodyBytes: 10_485_760,
	maxSessions: 100,
	sessionIdleTtlMs: 1_800_000,
	requestLogging: false,
	enableSecurityHeaders: false,
};

/**
 * A managed transport wrapping the start/stop lifecycle.
 *
 * @category Transports
 */
export interface ManagedTransport {
	/** The underlying SDK transport (or null for HTTP/WS where transport is per-session). */
	transport: Transport | null;
	/** Start the server. Accepts a single {@link McpServer} or a per-session {@link SessionServerFactory}. */
	start(serverOrFactory: McpServer | SessionServerFactory): Promise<void>;
	/** Graceful stop. */
	stop(): Promise<void>;
}

/**
 * Detect if the current runtime is Bun.
 *
 * @returns `true` when running under Bun, `false` for Node.js.
 *
 * @category Transports
 */
export function isBun(): boolean {
	return typeof globalThis !== "undefined" && "Bun" in globalThis;
}

/**
 * Create a managed transport based on type and runtime.
 *
 * Dynamically imports the appropriate transport module to avoid
 * loading unnecessary dependencies.
 *
 * @param type - Transport protocol to use.
 * @param options - Configuration for HTTP/WS transports.
 * @returns A {@link ManagedTransport} ready to be started.
 *
 * @category Transports
 */
export async function createTransport(
	type: TransportType,
	options: TransportOptions,
): Promise<ManagedTransport> {
	switch (type) {
		case "stdio": {
			const { createStdioTransport } = await import("./stdio.js");
			return createStdioTransport();
		}
		case "http": {
			const { createHttpTransport } = await import("./http.js");
			return createHttpTransport(options);
		}
		case "ws": {
			const { createWsTransport } = await import("./ws.js");
			return createWsTransport(options);
		}
		default:
			throw new Error(`Unknown transport type: ${type as string}`);
	}
}
