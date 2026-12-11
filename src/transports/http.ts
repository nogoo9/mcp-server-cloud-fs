// src/transports/http.ts
// Streamable HTTP transport — dual-runtime: Bun-native and Node.js (node:http).

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
	ManagedTransport,
	SessionServerFactory,
	TransportOptions,
} from "./index.js";
import { isBun } from "./index.js";
import {
	createPreflightMiddleware,
	type PreflightMiddleware,
} from "./middleware.js";
import { createSecurityHeaders } from "./security-headers.js";

const DEFAULT_MAX_BODY_BYTES = 10_485_760; // 10 MB
const SESSION_SWEEP_INTERVAL_MS = 60_000;

class HttpBodyError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Read and parse a JSON request body bounded at maxBytes for Node IncomingMessage. */
async function readNodeJsonBody(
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

/** Read and parse a JSON request body bounded at maxBytes for Web Request (Bun). */
async function readWebJsonBody(
	req: Request,
	maxBytes: number,
): Promise<unknown> {
	const rawLen = req.headers.get("content-length");
	if (rawLen !== null) {
		const declared = Number(rawLen);
		if (Number.isFinite(declared) && declared > maxBytes) {
			throw new HttpBodyError(413, "Payload Too Large");
		}
	}

	if (!req.body) return undefined;

	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new HttpBodyError(413, "Payload Too Large");
			}
			chunks.push(value);
		}
	} catch (err) {
		if (err instanceof HttpBodyError) throw err;
		throw new HttpBodyError(400, "Failed to read request body");
	}

	if (totalBytes === 0) return undefined;
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const c of chunks) {
		combined.set(c, offset);
		offset += c.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder().decode(combined)) as unknown;
	} catch {
		throw new HttpBodyError(400, "Invalid JSON body");
	}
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

async function resolveSessionServer(
	serverOrFactory: McpServer | SessionServerFactory,
	sessionId: string,
	subject?: string,
	grantedScopes?: readonly import("../auth/scopes.js").Scope[],
): Promise<{ server: McpServer; owned: boolean }> {
	if (typeof serverOrFactory === "function") {
		const server = await serverOrFactory({
			sessionId,
			...(subject !== undefined && { subject }),
			...(grantedScopes !== undefined && { grantedScopes }),
		});
		return { server, owned: true };
	}
	return { server: serverOrFactory, owned: false };
}

interface HttpSessionEntry<TTransport extends Transport> {
	transport: TTransport;
	ownedServer?: McpServer | undefined;
	subject?: string | undefined;
	scopeHash?: string | undefined;
	lastActivityAt: number;
}

function startIdleSweeper<TTransport extends Transport>(
	sessions: Map<string, HttpSessionEntry<TTransport>>,
	idleTtlMs: number,
): ReturnType<typeof setInterval> {
	const timer = setInterval(() => {
		const now = Date.now();
		for (const [sid, entry] of sessions) {
			if (now - entry.lastActivityAt > idleTtlMs) {
				sessions.delete(sid);
				void entry.transport.close().catch(() => {});
				void entry.ownedServer?.close().catch(() => {});
			}
		}
	}, SESSION_SWEEP_INTERVAL_MS);
	if ("unref" in timer) {
		(timer as NodeJS.Timeout).unref();
	}
	return timer;
}

// ------------------------------------------------------------------
// Bun-native HTTP transport
// ------------------------------------------------------------------

interface BunServer {
	stop(closeActiveConnections?: boolean): void;
	requestIP?(req: Request): { address: string } | null;
	port: number | undefined;
	hostname: string | undefined;
}

function createBunHttpTransport(options: TransportOptions): ManagedTransport {
	let bunServer: BunServer | null = null;
	let sweepTimer: ReturnType<typeof setInterval> | null = null;
	let preflight: PreflightMiddleware | null = null;
	let isReady = false;

	const sessions = new Map<
		string,
		HttpSessionEntry<WebStandardStreamableHTTPServerTransport>
	>();
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	const maxSessions = options.maxSessions ?? 100;
	const idleTtlMs = options.sessionIdleTtlMs ?? 1_800_000;

	return {
		transport: null,

		async start(serverOrFactory: McpServer | SessionServerFactory) {
			preflight = createPreflightMiddleware(options);
			sweepTimer = startIdleSweeper(sessions, idleTtlMs);

			let secHeaders: Record<string, string> = {};
			if (options.enableSecurityHeaders) {
				secHeaders = await createSecurityHeaders(
					options.securityHeadersOptions,
				);
			}

			bunServer = Bun.serve({
				port: options.port,
				hostname: options.host,

				async fetch(req: Request, serverRef: BunServer): Promise<Response> {
					const startTime = performance.now();
					const url = new URL(req.url);

					const finalize = (response: Response): Response => {
						for (const [key, value] of Object.entries(secHeaders)) {
							response.headers.set(key, value);
						}
						return response;
					};

					const withHeaders = (
						response: Response,
						extraHeaders: Record<string, string>,
					): Response => {
						for (const [key, value] of Object.entries(extraHeaders)) {
							response.headers.set(key, value);
						}
						return finalize(response);
					};

					const pre = await preflight!.check({
						method: req.method,
						pathname: url.pathname,
						hostHeader: req.headers.get("Host"),
						originHeader: req.headers.get("Origin"),
						authorizationHeader: req.headers.get("Authorization"),
						xForwardedFor: req.headers.get("X-Forwarded-For"),
						xRealIp: req.headers.get("X-Real-IP"),
						remoteAddress: serverRef.requestIP?.(req)?.address ?? null,
					});

					if (pre.kind === "bypass") {
						const healthResp = healthResponse(url.pathname, isReady);
						if (healthResp) {
							if (options.requestLogging) {
								logRequest(
									req.method,
									url.pathname,
									healthResp.status,
									startTime,
								);
							}
							return finalize(healthResp);
						}
					}

					if (pre.kind === "response") {
						if (options.requestLogging) {
							logRequest(req.method, url.pathname, pre.status, startTime);
						}
						return finalize(
							new Response(pre.body ?? null, {
								status: pre.status,
								headers: pre.headers,
							}),
						);
					}

					const cors = pre.kind === "allow" ? pre.corsHeaders : {};
					const authContext =
						pre.kind === "allow" ? pre.authContext : undefined;

					// Only handle /mcp path beyond preflight
					if (url.pathname !== "/mcp") {
						if (options.requestLogging)
							logRequest(req.method, url.pathname, 404, startTime);
						return withHeaders(
							new Response("Not Found", { status: 404 }),
							cors,
						);
					}

					// Bounded JSON body parsing for POST
					let parsedBody: unknown;
					let hasParsedBody = false;
					if (req.method === "POST") {
						try {
							parsedBody = await readWebJsonBody(req, maxBodyBytes);
							hasParsedBody = parsedBody !== undefined;
						} catch (err) {
							const status = err instanceof HttpBodyError ? err.status : 400;
							const msg = err instanceof Error ? err.message : "Bad Request";
							if (options.requestLogging) {
								logRequest(req.method, url.pathname, status, startTime);
							}
							return withHeaders(new Response(msg, { status }), cors);
						}
					}

					const sessionId = req.headers.get("Mcp-Session-Id");
					let entry: HttpSessionEntry<WebStandardStreamableHTTPServerTransport>;

					if (sessionId && sessions.has(sessionId)) {
						entry = sessions.get(sessionId)!;
						if (options.auth === "external") {
							if (
								!authContext ||
								entry.subject !== authContext.subject ||
								entry.scopeHash !== authContext.scopeHash
							) {
								if (options.requestLogging) {
									logRequest(
										req.method,
										url.pathname,
										403,
										startTime,
										sessionId,
									);
								}
								return withHeaders(
									new Response("Forbidden: Session mismatch", { status: 403 }),
									cors,
								);
							}
						}
						entry.lastActivityAt = Date.now();
					} else if (!sessionId && req.method === "POST") {
						if (sessions.size >= maxSessions) {
							if (options.requestLogging) {
								logRequest(req.method, url.pathname, 503, startTime);
							}
							return withHeaders(
								new Response("Service Unavailable: Too many sessions", {
									status: 503,
								}),
								cors,
							);
						}

						const newSessionId = await generateSessionId();
						const { server: sessionServer, owned } = await resolveSessionServer(
							serverOrFactory,
							newSessionId,
							authContext?.subject,
							authContext?.grantedScopes,
						);

						const transport = new WebStandardStreamableHTTPServerTransport({
							sessionIdGenerator: () => newSessionId,
							onsessioninitialized: (sid) => {
								sessions.set(sid, entry);
							},
							onsessionclosed: (sid) => {
								const closing = sessions.get(sid);
								sessions.delete(sid);
								if (closing?.ownedServer) {
									void closing.ownedServer.close().catch(() => {});
								}
							},
						});

						entry = {
							transport,
							...(owned && { ownedServer: sessionServer }),
							...(authContext && {
								subject: authContext.subject,
								scopeHash: authContext.scopeHash,
							}),
							lastActivityAt: Date.now(),
						};

						transport.onclose = () => {
							if (transport.sessionId) {
								sessions.delete(transport.sessionId);
							}
							if (owned) {
								void sessionServer.close().catch(() => {});
							}
						};

						await sessionServer.connect(transport);
					} else if (sessionId && !sessions.has(sessionId)) {
						if (options.requestLogging)
							logRequest(req.method, url.pathname, 404, startTime);
						return withHeaders(
							new Response("Session not found", { status: 404 }),
							cors,
						);
					} else {
						if (options.requestLogging)
							logRequest(req.method, url.pathname, 400, startTime);
						return withHeaders(
							new Response("Bad Request", { status: 400 }),
							cors,
						);
					}

					const response = await entry.transport.handleRequest(
						req,
						hasParsedBody ? { parsedBody } : undefined,
					);

					if (options.requestLogging) {
						logRequest(
							req.method,
							url.pathname,
							response.status,
							startTime,
							entry.transport.sessionId,
						);
					}

					return withHeaders(response, cors);
				},
			}) as unknown as BunServer;

			isReady = true;
			console.error(
				`cloud-fs-mcp HTTP (Bun) listening on http://${bunServer.hostname}:${bunServer.port}/mcp`,
			);
		},

		async stop() {
			if (sweepTimer) {
				clearInterval(sweepTimer);
				sweepTimer = null;
			}
			for (const [, entry] of sessions) {
				await entry.transport.close();
				if (entry.ownedServer) {
					await entry.ownedServer.close().catch(() => {});
				}
			}
			sessions.clear();
			preflight?.destroy();
			preflight = null;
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
	let sweepTimer: ReturnType<typeof setInterval> | null = null;
	let preflight: PreflightMiddleware | null = null;
	let isReady = false;

	type NodeSessionTransport = Transport & {
		handleRequest(req: unknown, res: unknown, body?: unknown): Promise<void>;
		sessionId?: string;
	};

	const sessions = new Map<string, HttpSessionEntry<NodeSessionTransport>>();
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	const maxSessions = options.maxSessions ?? 100;
	const idleTtlMs = options.sessionIdleTtlMs ?? 1_800_000;

	return {
		transport: null,

		async start(serverOrFactory: McpServer | SessionServerFactory) {
			preflight = createPreflightMiddleware(options);
			sweepTimer = startIdleSweeper(sessions, idleTtlMs);

			let secHeaders: Record<string, string> = {};
			if (options.enableSecurityHeaders) {
				secHeaders = await createSecurityHeaders(
					options.securityHeadersOptions,
				);
			}

			let StreamableTransport: {
				new (opts: Record<string, unknown>): NodeSessionTransport;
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

			httpServer = createServer(async (req, res) => {
				const startTime = performance.now();
				const headerVal = (name: string): string | null => {
					const v = req.headers[name];
					return typeof v === "string"
						? v
						: Array.isArray(v)
							? v.join(", ")
							: null;
				};
				const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
				const method = req.method ?? "GET";

				const applyHeaderMap = (headers: Record<string, string>) => {
					for (const [key, value] of Object.entries(headers)) {
						res.setHeader(key, value);
					}
					for (const [key, value] of Object.entries(secHeaders)) {
						res.setHeader(key, value);
					}
				};

				try {
					const pre = await preflight!.check({
						method,
						pathname,
						hostHeader: headerVal("host"),
						originHeader: headerVal("origin"),
						authorizationHeader: headerVal("authorization"),
						xForwardedFor: headerVal("x-forwarded-for"),
						xRealIp: headerVal("x-real-ip"),
						remoteAddress: req.socket.remoteAddress ?? null,
					});

					if (pre.kind === "bypass") {
						applyHeaderMap({});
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
					}

					if (pre.kind === "response") {
						applyHeaderMap(pre.headers);
						if (options.requestLogging)
							logRequest(method, pathname, pre.status, startTime);
						res.statusCode = pre.status;
						res.end(pre.body);
						return;
					}

					const cors = pre.kind === "allow" ? pre.corsHeaders : {};
					const authContext =
						pre.kind === "allow" ? pre.authContext : undefined;
					applyHeaderMap(cors);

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
							body = await readNodeJsonBody(req, maxBodyBytes);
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

					const sessionId = headerVal("mcp-session-id") ?? undefined;
					let entry: HttpSessionEntry<NodeSessionTransport>;

					if (sessionId && sessions.has(sessionId)) {
						entry = sessions.get(sessionId)!;
						if (options.auth === "external") {
							if (
								!authContext ||
								entry.subject !== authContext.subject ||
								entry.scopeHash !== authContext.scopeHash
							) {
								if (options.requestLogging) {
									logRequest(method, pathname, 403, startTime, sessionId);
								}
								res.statusCode = 403;
								res.setHeader("Content-Type", "text/plain");
								res.end("Forbidden: Session mismatch");
								return;
							}
						}
						entry.lastActivityAt = Date.now();
					} else if (!sessionId && method === "POST") {
						if (sessions.size >= maxSessions) {
							if (options.requestLogging)
								logRequest(method, pathname, 503, startTime);
							res.statusCode = 503;
							res.setHeader("Content-Type", "text/plain");
							res.end("Service Unavailable: Too many sessions");
							return;
						}

						const newSessionId = await generateSessionId();
						const { server: sessionServer, owned } = await resolveSessionServer(
							serverOrFactory,
							newSessionId,
							authContext?.subject,
							authContext?.grantedScopes,
						);

						const transport = new StreamableTransport({
							sessionIdGenerator: () => newSessionId,
							onsessioninitialized: (sid: string) => {
								sessions.set(sid, entry);
							},
							onsessionclosed: (sid: string) => {
								const closing = sessions.get(sid);
								sessions.delete(sid);
								if (closing?.ownedServer) {
									void closing.ownedServer.close().catch(() => {});
								}
							},
						});

						entry = {
							transport,
							...(owned && { ownedServer: sessionServer }),
							...(authContext && {
								subject: authContext.subject,
								scopeHash: authContext.scopeHash,
							}),
							lastActivityAt: Date.now(),
						};

						transport.onclose = () => {
							if (transport.sessionId) {
								sessions.delete(transport.sessionId);
							}
							if (owned) {
								void sessionServer.close().catch(() => {});
							}
						};

						await sessionServer.connect(transport);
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

					await entry.transport.handleRequest(req, res, body);

					if (options.requestLogging) {
						logRequest(
							method,
							pathname,
							res.statusCode,
							startTime,
							entry.transport.sessionId,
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
			if (sweepTimer) {
				clearInterval(sweepTimer);
				sweepTimer = null;
			}
			for (const [, entry] of sessions) {
				await entry.transport.close();
				if (entry.ownedServer) {
					await entry.ownedServer.close().catch(() => {});
				}
			}
			sessions.clear();
			preflight?.destroy();
			preflight = null;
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
