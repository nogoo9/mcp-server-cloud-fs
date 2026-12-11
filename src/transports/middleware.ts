// src/transports/middleware.ts
// Shared HTTP and WebSocket preflight middleware:
// Host (DNS rebinding), strict CORS/Origin, RFC 9728 OAuth 2.1 verification, and rate limiting.

import { ALL_SCOPES } from "../auth/scopes.js";
import {
	type AuthContext,
	ExternalTokenVerifier,
	extractBearerToken,
} from "../auth/verifier.js";
import {
	createRateLimiter,
	DEFAULT_MAX_BUCKETS,
	type RateLimiter,
	type RateLimitResult,
} from "../middleware/rate-limit.js";
import type { TransportOptions } from "./index.js";

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const LOCALHOST_ORIGIN_RE =
	/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** Request metadata inspected by {@link PreflightMiddleware}. @category Transports */
export interface PreflightRequest {
	method: string;
	pathname: string;
	hostHeader: string | null;
	originHeader: string | null;
	authorizationHeader: string | null;
	secWebSocketProtocol?: string | null;
	xForwardedFor?: string | null;
	xRealIp?: string | null;
	remoteAddress?: string | null;
	isWebSocketUpgrade?: boolean;
}

/** Result returned by {@link PreflightMiddleware.check}. @category Transports */
export type PreflightResult =
	| { kind: "bypass" }
	| {
			kind: "response";
			status: number;
			headers: Record<string, string>;
			body?: string;
	  }
	| {
			kind: "allow";
			corsHeaders: Record<string, string>;
			authContext?: AuthContext;
			rateLimitKey: string;
			wsSubprotocol?: string;
	  };

/** Stateful preflight validator shared across transport requests. @category Transports */
export interface PreflightMiddleware {
	check(req: PreflightRequest): Promise<PreflightResult>;
	checkWsMessageRate(key: string): Promise<RateLimitResult>;
	destroy(): void;
}

function isLoopbackBind(host: string): boolean {
	return (
		host === "127.0.0.1" ||
		host === "localhost" ||
		host === "::1" ||
		host === "[::1]"
	);
}

function stripPort(hostHeader: string): string {
	const trimmed = hostHeader.trim().toLowerCase();
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
	}
	const colonIdx = trimmed.indexOf(":");
	return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function isHostAllowed(
	hostHeader: string | null,
	isLoopback: boolean,
	allowedHosts: readonly string[],
): boolean {
	if (!hostHeader) return !isLoopback && allowedHosts.length === 0;

	const normalized = hostHeader.trim().toLowerCase();
	const hostname = stripPort(normalized);

	if (isLoopback && LOOPBACK_HOST_RE.test(normalized)) {
		return true;
	}

	if (allowedHosts.length > 0) {
		return allowedHosts.some((entry) => {
			const target = entry.trim().toLowerCase();
			return target === normalized || target === hostname;
		});
	}

	return !isLoopback;
}

function isOriginAllowed(
	origin: string,
	corsOrigins: readonly string[],
): boolean {
	if (corsOrigins.length > 0) {
		return corsOrigins.includes("*") || corsOrigins.includes(origin);
	}
	return LOCALHOST_ORIGIN_RE.test(origin);
}

function buildCorsHeaders(
	origin: string | null,
	corsOrigins: readonly string[],
): Record<string, string> {
	const headers: Record<string, string> = {
		"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
		"Access-Control-Allow-Headers":
			"Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, Authorization",
		"Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
		"Access-Control-Max-Age": "86400",
	};

	if (origin && isOriginAllowed(origin, corsOrigins)) {
		headers["Access-Control-Allow-Origin"] =
			corsOrigins.includes("*") && !corsOrigins.includes(origin) ? "*" : origin;
		headers.Vary = "Origin";
	}

	return headers;
}

function resolveClientIp(req: PreflightRequest, trustProxy: boolean): string {
	if (trustProxy) {
		if (req.xForwardedFor) {
			const first = req.xForwardedFor
				.split(",")
				.map((s) => s.trim())
				.find((s) => s.length > 0);
			if (first) return first;
		}
		if (req.xRealIp?.trim()) {
			return req.xRealIp.trim();
		}
	}
	return req.remoteAddress?.trim() || "unknown";
}

function extractWsSubprotocolToken(header: string | null | undefined): {
	token: string | null;
	echoedSubprotocol?: string;
} {
	if (!header) return { token: null };
	let token: string | null = null;
	let hasMcp = false;
	for (const part of header.split(",")) {
		const trimmed = part.trim();
		if (trimmed === "mcp") {
			hasMcp = true;
		} else if (trimmed.startsWith("bearer.") && trimmed.length > 7) {
			token = trimmed.slice("bearer.".length);
		}
	}
	return {
		token,
		...(hasMcp && { echoedSubprotocol: "mcp" }),
	};
}

function resourceOriginUrl(
	req: PreflightRequest,
	options: TransportOptions,
): string {
	const authority = req.hostHeader?.trim() || `${options.host}:${options.port}`;
	return `http://${authority}`;
}

/**
 * Create a {@link PreflightMiddleware} enforcing host, origin, rate-limit,
 * and OAuth 2.1 Resource Server checks for HTTP and WebSocket transports.
 *
 * @category Transports
 */
export function createPreflightMiddleware(
	options: TransportOptions,
): PreflightMiddleware {
	const isLoopback = isLoopbackBind(options.host);
	const allowedHosts = options.allowedHosts ?? [];
	const corsOrigins = options.corsOrigins ?? [];
	const trustProxy = options.trustProxy ?? false;

	let verifier: ExternalTokenVerifier | null = null;
	if (options.auth === "external") {
		if (!options.authJwksUri) {
			throw new Error(
				"--auth-jwks-uri is required when --auth external is enabled.",
			);
		}
		verifier = new ExternalTokenVerifier({
			jwksUri: options.authJwksUri,
			issuer: options.authIssuer,
			audience: options.authAudience,
		});
	}

	const rateLimiter: RateLimiter | null = createRateLimiter(
		options.rateLimit,
		options.rateLimitBurst,
		DEFAULT_MAX_BUCKETS,
	);

	return {
		async check(req: PreflightRequest): Promise<PreflightResult> {
			const method = req.method.toUpperCase();

			// Health endpoints bypass Host, CORS/Origin, OAuth, and rate limiting
			if (
				method === "GET" &&
				(req.pathname === "/healthz" || req.pathname === "/readyz")
			) {
				return { kind: "bypass" };
			}

			// 1. DNS rebinding Host validation
			if (!isHostAllowed(req.hostHeader, isLoopback, allowedHosts)) {
				return {
					kind: "response",
					status: 403,
					headers: { "Content-Type": "text/plain" },
					body: "Forbidden: Host header not allowed",
				};
			}

			// 2. Strict CORS / WS Origin validation (default-deny outside localhost)
			const cors = buildCorsHeaders(req.originHeader, corsOrigins);
			if (
				req.originHeader !== null &&
				!isOriginAllowed(req.originHeader, corsOrigins)
			) {
				return {
					kind: "response",
					status: 403,
					headers: { "Content-Type": "text/plain" },
					body: "Forbidden: Origin not allowed",
				};
			}

			// 3. Preflight OPTIONS
			if (method === "OPTIONS") {
				return {
					kind: "response",
					status: 204,
					headers: cors,
				};
			}

			const originUrl = resourceOriginUrl(req, options);

			// 4. RFC 9728 OAuth Protected Resource Metadata
			if (
				options.auth === "external" &&
				method === "GET" &&
				(req.pathname === "/.well-known/oauth-protected-resource" ||
					req.pathname === "/.well-known/oauth-protected-resource/mcp")
			) {
				return {
					kind: "response",
					status: 200,
					headers: { ...cors, "Content-Type": "application/json" },
					body: JSON.stringify({
						resource: `${originUrl}/mcp`,
						authorization_servers: options.authIssuer
							? [options.authIssuer]
							: [],
						bearer_methods_supported: ["header"],
						scopes_supported: [...ALL_SCOPES],
					}),
				};
			}

			// 5. OAuth 2.1 Bearer JWT verification
			let authContext: AuthContext | undefined;
			let wsSubprotocol: string | undefined;

			if (verifier) {
				let token = extractBearerToken(req.authorizationHeader);
				if (req.isWebSocketUpgrade) {
					const wsProto = extractWsSubprotocolToken(req.secWebSocketProtocol);
					wsSubprotocol = wsProto.echoedSubprotocol;
					if (!token) {
						token = wsProto.token;
					}
				}

				if (!token) {
					return {
						kind: "response",
						status: 401,
						headers: {
							...cors,
							"Content-Type": "text/plain",
							"WWW-Authenticate": `Bearer resource_metadata="${originUrl}/.well-known/oauth-protected-resource", error="invalid_token"`,
						},
						body: "Unauthorized",
					};
				}

				try {
					authContext = await verifier.verifyContext(token);
				} catch {
					return {
						kind: "response",
						status: 401,
						headers: {
							...cors,
							"Content-Type": "text/plain",
							"WWW-Authenticate": `Bearer resource_metadata="${originUrl}/.well-known/oauth-protected-resource", error="invalid_token"`,
						},
						body: "Unauthorized",
					};
				}
			} else if (req.isWebSocketUpgrade && req.secWebSocketProtocol) {
				const wsProto = extractWsSubprotocolToken(req.secWebSocketProtocol);
				wsSubprotocol = wsProto.echoedSubprotocol;
			}

			// 6. Rate limiting (subject-keyed when authenticated, IP-keyed otherwise)
			const clientIp = resolveClientIp(req, trustProxy);
			const rateLimitKey = authContext
				? `sub:${authContext.subject}`
				: `ip:${clientIp}`;

			if (rateLimiter) {
				const rl = await rateLimiter.consume(rateLimitKey);
				if (!rl.allowed) {
					const retryAfter = Math.max(1, rl.retryAfterSeconds);
					return {
						kind: "response",
						status: 429,
						headers: {
							...cors,
							"Content-Type": "text/plain",
							"Retry-After": String(retryAfter),
						},
						body: "Too Many Requests",
					};
				}
			}

			return {
				kind: "allow",
				corsHeaders: cors,
				...(authContext !== undefined && { authContext }),
				rateLimitKey,
				...(wsSubprotocol !== undefined && { wsSubprotocol }),
			};
		},

		async checkWsMessageRate(key: string): Promise<RateLimitResult> {
			if (!rateLimiter) {
				return {
					allowed: true,
					remaining: Number.MAX_SAFE_INTEGER,
					retryAfterSeconds: 0,
				};
			}
			return rateLimiter.consume(key);
		},

		destroy(): void {
			rateLimiter?.destroy?.();
		},
	};
}
