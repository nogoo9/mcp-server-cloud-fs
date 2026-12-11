// src/transports/http.ts
// Streamable HTTP transport — dual-runtime: Bun-native and Node.js (node:http).

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ManagedTransport, TransportOptions } from "./index.js";
import { isBun } from "./index.js";
import { createSecurityHeaders } from "./security-headers.js";

const DEFAULT_MAX_BODY_BYTES = 10_485_760; // 10 MB

class HttpBodyError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Read and parse a JSON request body bounded at maxBytes. Skips GET/DELETE/HEAD/OPTIONS. */
async function readJsonBody(
	req: IncomingMessage,
	maxBytes: number,
): Promise<unknown> {
	const method = req.method?.toUpperCase();
	if (
		!method ||
		method === "GET" ||
		method === "DELETE" ||
		method === "HEAD" ||
		method === "OPTIONS"
	) {
		return undefined;
	}

	const rawLen = req.headers["content-length"];
	if (typeof rawLen === "string") {
		const declared = Number(rawLen);
		if (Number.isFinite(declared) && declared > maxBytes) {
			req.resume();
			throw new HttpBodyError(413, "Payload Too Large");
		}
	}

	const chunks: Buffer[] = [];
	let totalBytes = 0;

	return new Promise<unknown>((resolve, reject) => {
		let settled = false;
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			chunks.length = 0;
			req.resume();
			reject(err);
		};

		req.on("data", (chunk: Buffer | string) => {
			if (settled) return;
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			totalBytes += buf.length;
			if (totalBytes > maxBytes) {
				fail(new HttpBodyError(413, "Payload Too Large"));
				return;
			}
			chunks.push(buf);
		});

		req.on("end", () => {
			if (settled) return;
			settled = true;
			if (totalBytes === 0) {
				resolve(undefined);
				return;
			}
			try {
				const parsed: unknown = JSON.parse(
					Buffer.concat(chunks).toString("utf8"),
				);
				resolve(parsed);
			} catch {
				reject(new HttpBodyError(400, "Invalid JSON body"));
			}
		});

		req.on("error", (err) => fail(err));
	});
}

/** Generate a UUID v7 session ID. Falls back to crypto.randomUUID() if uuidv7 is unavailable. */
async function generateSessionId(): Promise<string> {
	try {
		const { uuidv7 } = await import("uuidv7");
		return uuidv7();
	} catch {
		return crypto.randomUUID();
	}
}

/** Build CORS headers based on options and request origin. */
function corsHeaders(
	requestOrigin: string | null,
	allowedOrigins: string[],
	isLocalhost: boolean,
): Record<string, string> {
	const headers: Record<string, string> = {
		"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
		"Access-Control-Allow-Headers":
			"Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, Authorization",
		"Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
		"Access-Control-Max-Age": "86400",
	};

	if (!requestOrigin) return headers;

	// Localhost dev mode: allow all origins
	if (isLocalhost && allowedOrigins.length === 0) {
		headers["Access-Control-Allow-Origin"] = requestOrigin;
		headers.Vary = "Origin";
		return headers;
	}

	// Production: strict allowlist
	if (allowedOrigins.length === 0 || allowedOrigins.includes(requestOrigin)) {
		headers["Access-Control-Allow-Origin"] = requestOrigin;
		headers.Vary = "Origin";
	}

	return headers;
}

/** Health check response. */
function healthResponse(path: string, ready: boolean): Response | null {
	if (path === "/healthz") {
		return new Response(JSON.stringify({ status: "ok" }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}
	if (path === "/readyz") {
		const status = ready ? "ready" : "starting";
		return new Response(JSON.stringify({ status }), {
			status: ready ? 200 : 503,
			headers: { "Content-Type": "application/json" },
		});
	}
	return null;
}

/** Create log entry for structured request logging. */
function logRequest(
	method: string,
	path: string,
	status: number,
	startTime: number,
	sessionId?: string,
): void {
	const entry = {
		ts: new Date().toISOString(),
		method,
		path,
		status,
		latencyMs: Math.round(performance.now() - startTime),
		...(sessionId && { sessionId }),
	};
	console.error(JSON.stringify(entry));
}

// ------------------------------------------------------------------
// Bun-native HTTP transport
// ------------------------------------------------------------------

interface BunServer {
	stop(closeActiveConnections?: boolean): void;
	port: number;
	hostname: string;
}

function createBunHttpTransport(options: TransportOptions): ManagedTransport {
	let bunServer: BunServer | null = null;
	let isReady = false;
	let _mcpServer: McpServer | null = null;

	// Per-session transport map
	const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

	const isLocalhost =
		options.host === "127.0.0.1" ||
		options.host === "localhost" ||
		options.host === "::1";

	return {
		transport: null, // HTTP is multi-session, no single transport

		async start(server: McpServer) {
			_mcpServer = server;

			// Resolve security headers once at startup
			let secHeaders: Record<string, string> = {};
			if (options.enableSecurityHeaders) {
				secHeaders = await createSecurityHeaders(
					options.securityHeadersOptions,
				);
			}

			bunServer = Bun.serve({
				port: options.port,
				hostname: options.host,

				async fetch(req: Request): Promise<Response> {
					const startTime = performance.now();
					const url = new URL(req.url);
					const origin = req.headers.get("Origin");

					// Helper: apply security headers before returning any response
					const finalize = (response: Response): Response => {
						for (const [key, value] of Object.entries(secHeaders)) {
							response.headers.set(key, value);
						}
						return response;
					};

					// CORS preflight
					if (req.method === "OPTIONS") {
						const cors = corsHeaders(origin, options.corsOrigins, isLocalhost);
						if (options.requestLogging)
							logRequest("OPTIONS", url.pathname, 204, startTime);
						return finalize(new Response(null, { status: 204, headers: cors }));
					}

					// Health checks
					const healthResp = healthResponse(url.pathname, isReady);
					if (healthResp) {
						if (options.requestLogging)
							logRequest(
								req.method,
								url.pathname,
								healthResp.status,
								startTime,
							);
						return finalize(healthResp);
					}

					// Only handle /mcp path
					if (url.pathname !== "/mcp") {
						if (options.requestLogging)
							logRequest(req.method, url.pathname, 404, startTime);
						return finalize(new Response("Not Found", { status: 404 }));
					}

					// Resolve or create session transport
					const sessionId = req.headers.get("Mcp-Session-Id");
					let transport: WebStandardStreamableHTTPServerTransport;

					if (sessionId && sessions.has(sessionId)) {
						transport = sessions.get(sessionId)!;
					} else if (!sessionId && req.method === "POST") {
						// New session — create transport
						const newSessionId = await generateSessionId();
						transport = new WebStandardStreamableHTTPServerTransport({
							sessionIdGenerator: () => newSessionId,
							onsessioninitialized: (sid) => {
								sessions.set(sid, transport);
							},
							onsessionclosed: (sid) => {
								sessions.delete(sid);
							},
						});
						transport.onclose = () => {
							if (transport.sessionId) {
								sessions.delete(transport.sessionId);
							}
						};
						await server.connect(transport);
					} else if (sessionId && !sessions.has(sessionId)) {
						if (options.requestLogging)
							logRequest(req.method, url.pathname, 404, startTime);
						return finalize(new Response("Session not found", { status: 404 }));
					} else {
						if (options.requestLogging)
							logRequest(req.method, url.pathname, 400, startTime);
						return finalize(new Response("Bad Request", { status: 400 }));
					}

					// Handle the MCP request
					const response = await transport.handleRequest(req);

					// Add CORS headers to the response
					const cors = corsHeaders(origin, options.corsOrigins, isLocalhost);
					for (const [key, value] of Object.entries(cors)) {
						response.headers.set(key, value);
					}

					if (options.requestLogging) {
						logRequest(
							req.method,
							url.pathname,
							response.status,
							startTime,
							transport.sessionId,
						);
					}

					return finalize(response);
				},
			}) as BunServer;

			isReady = true;
			console.error(
				`cloud-fs-mcp HTTP (Bun) listening on http://${bunServer.hostname}:${bunServer.port}/mcp`,
			);
		},

		async stop() {
			// Close all active sessions
			for (const [, transport] of sessions) {
				await transport.close();
			}
			sessions.clear();
			bunServer?.stop(true);
			bunServer = null;
			isReady = false;
		},
	};
}

// ------------------------------------------------------------------
// Node.js (node:http) HTTP transport
// ------------------------------------------------------------------

function createNodeHttpTransport(options: TransportOptions): ManagedTransport {
	let httpServer: Server | null = null;
	let isReady = false;
	const sessions = new Map<
		string,
		Transport & {
			handleRequest(req: unknown, res: unknown, body?: unknown): Promise<void>;
			sessionId?: string;
		}
	>();

	return {
		transport: null,

		async start(server: McpServer) {
			// Resolve security headers once at startup
			let secHeaders: Record<string, string> = {};
			if (options.enableSecurityHeaders) {
				secHeaders = await createSecurityHeaders(
					options.securityHeadersOptions,
				);
			}

			let StreamableTransport: {
				new (
					opts: Record<string, unknown>,
				): Transport & {
					handleRequest(
						req: unknown,
						res: unknown,
						body?: unknown,
					): Promise<void>;
					sessionId?: string;
				};
			};

			try {
				const mod = await import(
					"@modelcontextprotocol/sdk/server/streamableHttp.js"
				);
				StreamableTransport =
					mod.StreamableHTTPServerTransport as typeof StreamableTransport;
			} catch {
				throw new Error(
					"StreamableHTTPServerTransport not available in SDK. Update @modelcontextprotocol/sdk.",
				);
			}

			const isLocalhost =
				options.host === "127.0.0.1" ||
				options.host === "localhost" ||
				options.host === "::1";

			httpServer = createServer(async (req, res) => {
				const startTime = performance.now();
				const rawOrigin = req.headers.origin;
				const origin = typeof rawOrigin === "string" ? rawOrigin : null;
				const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
				const method = req.method ?? "GET";

				const applyCommonHeaders = () => {
					const cors = corsHeaders(origin, options.corsOrigins, isLocalhost);
					for (const [key, value] of Object.entries(cors)) {
						res.setHeader(key, value);
					}
					for (const [key, value] of Object.entries(secHeaders)) {
						res.setHeader(key, value);
					}
				};

				try {
					applyCommonHeaders();

					if (method === "OPTIONS") {
						if (options.requestLogging)
							logRequest("OPTIONS", pathname, 204, startTime);
						res.statusCode = 204;
						res.end();
						return;
					}

					if (pathname === "/healthz" && method === "GET") {
						if (options.requestLogging)
							logRequest(method, pathname, 200, startTime);
						res.statusCode = 200;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify({ status: "ok" }));
						return;
					}

					if (pathname === "/readyz" && method === "GET") {
						const status = isReady ? "ready" : "starting";
						const code = isReady ? 200 : 503;
						if (options.requestLogging)
							logRequest(method, pathname, code, startTime);
						res.statusCode = code;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify({ status }));
						return;
					}

					if (pathname !== "/mcp") {
						if (options.requestLogging)
							logRequest(method, pathname, 404, startTime);
						res.statusCode = 404;
						res.setHeader("Content-Type", "text/plain");
						res.end("Not Found");
						return;
					}

					let body: unknown;
					if (method === "POST") {
						try {
							body = await readJsonBody(req, DEFAULT_MAX_BODY_BYTES);
						} catch (err) {
							const status = err instanceof HttpBodyError ? err.status : 400;
							const message =
								err instanceof Error ? err.message : "Bad Request";
							if (options.requestLogging)
								logRequest(method, pathname, status, startTime);
							res.statusCode = status;
							res.setHeader("Content-Type", "text/plain");
							res.end(message);
							if (status === 413 && !req.complete) {
								const timer = setTimeout(() => req.destroy(), 5_000);
								timer.unref?.();
								req.once("end", () => clearTimeout(timer));
							}
							return;
						}
					}

					const rawSessionId = req.headers["mcp-session-id"];
					const sessionId =
						typeof rawSessionId === "string" ? rawSessionId : undefined;
					type SessionTransport = InstanceType<typeof StreamableTransport>;
					let transport: SessionTransport;

					if (sessionId && sessions.has(sessionId)) {
						transport = sessions.get(sessionId)!;
					} else if (!sessionId && method === "POST") {
						const newSessionId = await generateSessionId();
						transport = new StreamableTransport({
							sessionIdGenerator: () => newSessionId,
							onsessioninitialized: (sid: string) => {
								sessions.set(sid, transport);
							},
							onsessionclosed: (sid: string) => {
								sessions.delete(sid);
							},
						});
						transport.onclose = () => {
							if (transport.sessionId) {
								sessions.delete(transport.sessionId);
							}
						};
						await server.connect(transport);
					} else if (sessionId && !sessions.has(sessionId)) {
						if (options.requestLogging)
							logRequest(method, pathname, 404, startTime);
						res.statusCode = 404;
						res.setHeader("Content-Type", "text/plain");
						res.end("Session not found");
						return;
					} else {
						if (options.requestLogging)
							logRequest(method, pathname, 400, startTime);
						res.statusCode = 400;
						res.setHeader("Content-Type", "text/plain");
						res.end("Bad Request");
						return;
					}

					await transport.handleRequest(req, res, body);

					if (options.requestLogging) {
						logRequest(
							method,
							pathname,
							res.statusCode,
							startTime,
							transport.sessionId,
						);
					}
				} catch (err) {
					console.error("HTTP transport error:", err);
					if (!res.headersSent) {
						res.statusCode = 500;
						res.setHeader("Content-Type", "text/plain");
						res.end("Internal Server Error");
					} else if (!res.writableEnded) {
						res.end();
					}
				}
			});

			await new Promise<void>((resolve, reject) => {
				const srv = httpServer!;
				const onError = (err: Error) => {
					srv.off("listening", onListening);
					reject(err);
				};
				const onListening = () => {
					srv.off("error", onError);
					isReady = true;
					console.error(
						`cloud-fs-mcp HTTP (Node) listening on http://${options.host}:${options.port}/mcp`,
					);
					resolve();
				};
				srv.once("error", onError);
				srv.once("listening", onListening);
				srv.listen(options.port, options.host);
			});
		},

		async stop() {
			for (const [, transport] of sessions) {
				await transport.close();
			}
			sessions.clear();
			const srv = httpServer;
			if (!srv) {
				isReady = false;
				return;
			}
			await new Promise<void>((resolve, reject) => {
				srv.closeAllConnections?.();
				srv.close((err) => {
					httpServer = null;
					isReady = false;
					if (err) reject(err);
					else resolve();
				});
			});
		},
	};
}

// ------------------------------------------------------------------
// Factory
// ------------------------------------------------------------------

export function createHttpTransport(
	options: TransportOptions,
): ManagedTransport {
	if (isBun()) {
		return createBunHttpTransport(options);
	}
	return createNodeHttpTransport(options);
}
