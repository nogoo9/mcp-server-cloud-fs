// src/transports/ws.ts
// WebSocket transport — Bun-native using Bun.serve() WebSocket upgrade.
// Implements the SDK Transport interface over JSON-RPC WebSocket framing
// with shared Host/Origin/OAuth 2.1/Rate-limit preflight and per-message enforcement.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
	Transport,
	TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
	JSONRPCMessage,
	MessageExtraInfo,
} from "@modelcontextprotocol/sdk/types.js";
import type { AuthContext } from "../auth/verifier.js";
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

const SESSION_SWEEP_INTERVAL_MS = 60_000;
const MAX_CONSECUTIVE_THROTTLED = 10;

/** Generate a UUID v7 session ID. Falls back to crypto.randomUUID() if uuidv7 is unavailable. */
async function generateSessionId(): Promise<string> {
	try {
		const { uuidv7 } = await import("uuidv7");
		return uuidv7();
	} catch {
		return crypto.randomUUID();
	}
}

/**
 * WebSocket server transport adapter.
 * Wraps a Bun WebSocket connection to implement the MCP SDK Transport interface.
 *
 * @category Transports
 */
export class WebSocketServerTransport implements Transport {
	sessionId?: string;
	onclose?: () => void;
	onerror?: (error: Error) => void;
	onmessage?: <T extends JSONRPCMessage>(
		message: T,
		extra?: MessageExtraInfo,
	) => void;

	private _ws: {
		send(data: string | ArrayBuffer | Uint8Array): void;
		close(code?: number, reason?: string): void;
		readyState: number;
	} | null = null;

	constructor(sessionId: string) {
		this.sessionId = sessionId;
	}

	/** Attach the underlying WebSocket. Called internally when WS is upgraded. */
	attachSocket(ws: {
		send(data: string | ArrayBuffer | Uint8Array): void;
		close(code?: number, reason?: string): void;
		readyState: number;
	}): void {
		this._ws = ws;
	}

	/** Process an incoming text message from the WebSocket. */
	handleMessage(data: string): void {
		try {
			const message = JSON.parse(data) as JSONRPCMessage;
			this.onmessage?.(message);
		} catch (err) {
			this.onerror?.(err instanceof Error ? err : new Error(String(err)));
		}
	}

	/** Called when the WebSocket is closed. */
	handleClose(): void {
		this._ws = null;
		this.onclose?.();
	}

	async start(): Promise<void> {
		// No-op: WebSocket transport is ready once the socket is attached.
	}

	async send(
		message: JSONRPCMessage,
		_options?: TransportSendOptions,
	): Promise<void> {
		if (!this._ws || this._ws.readyState !== 1) {
			throw new Error("WebSocket is not open");
		}
		this._ws.send(JSON.stringify(message));
	}

	async close(): Promise<void> {
		this._ws?.close(1000, "Server closing");
		this._ws = null;
		this.onclose?.();
	}
}

// ------------------------------------------------------------------
// Bun-native WebSocket transport
// ------------------------------------------------------------------

interface BunServer {
	stop(closeActiveConnections?: boolean): void;
	requestIP?(req: Request): { address: string } | null;
	port: number;
	hostname: string;
}

interface WsData {
	sessionId: string;
	authContext?: AuthContext;
	rateLimitKey: string;
}

interface WsSessionEntry {
	transport: WebSocketServerTransport;
	ownedServer?: McpServer | undefined;
	authContext?: AuthContext | undefined;
	rateLimitKey: string;
	consecutiveThrottled: number;
	lastActivityAt: number;
	connected: boolean;
	pendingMessages: string[];
}

function logWsEvent(
	event: string,
	sessionId: string,
	extra?: Record<string, unknown>,
): void {
	console.error(
		JSON.stringify({
			ts: new Date().toISOString(),
			event,
			sessionId,
			...extra,
		}),
	);
}

export function createWsTransport(options: TransportOptions): ManagedTransport {
	if (!isBun()) {
		throw new Error(
			"WebSocket transport requires Bun runtime. Use --transport http on Node.js.",
		);
	}

	let bunServer: BunServer | null = null;
	let sweepTimer: ReturnType<typeof setInterval> | null = null;
	let preflight: PreflightMiddleware | null = null;
	let isReady = false;
	const sessions = new Map<string, WsSessionEntry>();

	const maxBodyBytes = options.maxBodyBytes ?? 10_485_760;
	const maxSessions = options.maxSessions ?? 100;
	const idleTtlMs = options.sessionIdleTtlMs ?? 1_800_000;

	return {
		transport: null,

		async start(serverOrFactory: McpServer | SessionServerFactory) {
			preflight = createPreflightMiddleware(options);

			let secHeaders: Record<string, string> = {};
			if (options.enableSecurityHeaders) {
				secHeaders = await createSecurityHeaders(
					options.securityHeadersOptions,
				);
			}

			sweepTimer = setInterval(() => {
				const now = Date.now();
				for (const [sid, entry] of sessions) {
					if (now - entry.lastActivityAt > idleTtlMs) {
						sessions.delete(sid);
						void entry.transport.close().catch(() => {});
						void entry.ownedServer?.close().catch(() => {});
					}
				}
			}, SESSION_SWEEP_INTERVAL_MS);
			if ("unref" in sweepTimer) {
				(sweepTimer as NodeJS.Timeout).unref();
			}

			const finalize = (res: Response): Response => {
				for (const [key, value] of Object.entries(secHeaders)) {
					res.headers.set(key, value);
				}
				return res;
			};

			// biome-ignore lint/suspicious/noExplicitAny: Bun.serve generic typing requires any for the websocket data interface
			bunServer = (Bun as any).serve({
				port: options.port,
				hostname: options.host,

				async fetch(
					req: Request,
					bunServerRef: {
						upgrade(
							req: Request,
							opts: { data: WsData; headers?: Record<string, string> },
						): boolean;
						requestIP?(req: Request): { address: string } | null;
					},
				): Promise<Response | undefined> {
					const url = new URL(req.url);

					const pre = await preflight!.check({
						method: req.method,
						pathname: url.pathname,
						hostHeader: req.headers.get("Host"),
						originHeader: req.headers.get("Origin"),
						authorizationHeader: req.headers.get("Authorization"),
						secWebSocketProtocol: req.headers.get("Sec-WebSocket-Protocol"),
						xForwardedFor: req.headers.get("X-Forwarded-For"),
						xRealIp: req.headers.get("X-Real-IP"),
						remoteAddress: bunServerRef.requestIP?.(req)?.address ?? null,
						isWebSocketUpgrade: url.pathname === "/mcp",
					});

					if (pre.kind === "bypass") {
						if (url.pathname === "/healthz") {
							return finalize(
								new Response(JSON.stringify({ status: "ok" }), {
									status: 200,
									headers: { "Content-Type": "application/json" },
								}),
							);
						}
						if (url.pathname === "/readyz") {
							return finalize(
								new Response(
									JSON.stringify({ status: isReady ? "ready" : "starting" }),
									{
										status: isReady ? 200 : 503,
										headers: { "Content-Type": "application/json" },
									},
								),
							);
						}
					}

					if (pre.kind === "response") {
						return finalize(
							new Response(pre.body ?? null, {
								status: pre.status,
								headers: pre.headers,
							}),
						);
					}

					const cors = pre.kind === "allow" ? pre.corsHeaders : {};

					// WebSocket upgrade on /mcp
					if (url.pathname === "/mcp") {
						if (sessions.size >= maxSessions) {
							return finalize(
								new Response("Service Unavailable: Too many sessions", {
									status: 503,
									headers: cors,
								}),
							);
						}

						const sessionId = await generateSessionId();
						const wsData: WsData = {
							sessionId,
							...(pre.kind === "allow" &&
								pre.authContext && { authContext: pre.authContext }),
							rateLimitKey:
								pre.kind === "allow" ? pre.rateLimitKey : "ip:unknown",
						};
						// Echo ONLY "mcp" subprotocol — never echo bearer.<token> back to client
						const upgradeHeaders =
							pre.kind === "allow" && pre.wsSubprotocol
								? { "Sec-WebSocket-Protocol": pre.wsSubprotocol }
								: undefined;
						const upgraded = bunServerRef.upgrade(req, {
							data: wsData,
							...(upgradeHeaders && { headers: upgradeHeaders }),
						});
						if (!upgraded) {
							return finalize(
								new Response("WebSocket upgrade failed", {
									status: 426,
									headers: cors,
								}),
							);
						}
						return undefined;
					}

					return finalize(
						new Response("Not Found", { status: 404, headers: cors }),
					);
				},

				websocket: {
					maxPayloadLength: maxBodyBytes,

					// biome-ignore lint/suspicious/noExplicitAny: Bun ServerWebSocket generic data type
					open(ws: any) {
						const { sessionId, authContext, rateLimitKey } = ws.data as WsData;
						const transport = new WebSocketServerTransport(sessionId);
						transport.attachSocket(ws);

						const entry: WsSessionEntry = {
							transport,
							...(authContext && { authContext }),
							rateLimitKey,
							consecutiveThrottled: 0,
							lastActivityAt: Date.now(),
							connected: false,
							pendingMessages: [],
						};
						sessions.set(sessionId, entry);

						if (options.requestLogging) {
							logWsEvent("ws_open", sessionId, {
								...(authContext && { subject: authContext.subject }),
							});
						}

						void (async () => {
							let sessionServer: McpServer;
							let owned = false;
							if (typeof serverOrFactory === "function") {
								sessionServer = await serverOrFactory({
									sessionId,
									...(authContext && {
										subject: authContext.subject,
										grantedScopes: authContext.grantedScopes,
									}),
								});
								owned = true;
							} else {
								sessionServer = serverOrFactory;
							}
							entry.ownedServer = owned ? sessionServer : undefined;
							await sessionServer.connect(transport);
							entry.connected = true;
							for (const queued of entry.pendingMessages) {
								transport.handleMessage(queued);
							}
							entry.pendingMessages.length = 0;
						})().catch((err) => {
							console.error("WS session connect error:", err);
							sessions.delete(sessionId);
							try {
								ws.close(1011, "Session initialization failed");
							} catch {
								// ignore close error
							}
						});
					},

					// biome-ignore lint/suspicious/noExplicitAny: Bun ServerWebSocket generic data type
					async message(ws: any, message: string | ArrayBuffer | Uint8Array) {
						const { sessionId } = ws.data as WsData;
						const entry = sessions.get(sessionId);
						if (!entry) return;

						// Per-message token expiration check
						if (
							entry.authContext?.exp !== undefined &&
							Date.now() / 1000 >= entry.authContext.exp
						) {
							ws.close(4401, "Token expired");
							return;
						}

						const text =
							typeof message === "string"
								? message
								: new TextDecoder().decode(message);

						// Per-message rate limiting
						if (preflight) {
							const rl = await preflight.checkWsMessageRate(entry.rateLimitKey);
							if (!rl.allowed) {
								entry.consecutiveThrottled++;
								let msgId: unknown = null;
								try {
									const parsed = JSON.parse(text) as { id?: unknown };
									if (parsed && typeof parsed === "object" && "id" in parsed) {
										msgId = parsed.id;
									}
								} catch {
									// ignore parse errors
								}
								ws.send(
									JSON.stringify({
										jsonrpc: "2.0",
										id: msgId,
										error: {
											code: -32029,
											message: "Rate limit exceeded",
											data: {
												retryAfterSeconds: Math.max(1, rl.retryAfterSeconds),
											},
										},
									}),
								);
								if (entry.consecutiveThrottled >= MAX_CONSECUTIVE_THROTTLED) {
									ws.close(1008, "Rate limit burst exceeded");
								}
								return;
							}
						}

						entry.consecutiveThrottled = 0;
						entry.lastActivityAt = Date.now();

						if (entry.connected) {
							entry.transport.handleMessage(text);
						} else {
							entry.pendingMessages.push(text);
						}
					},

					// biome-ignore lint/suspicious/noExplicitAny: Bun ServerWebSocket generic data type
					close(ws: any) {
						const { sessionId } = ws.data as WsData;
						const entry = sessions.get(sessionId);
						if (entry) {
							entry.transport.handleClose();
							sessions.delete(sessionId);
							if (entry.ownedServer) {
								void entry.ownedServer.close().catch(() => {});
							}
						}
						if (options.requestLogging) {
							logWsEvent("ws_close", sessionId);
						}
					},
				},
			}) as BunServer;

			isReady = true;
			console.error(
				`cloud-fs-mcp WS (Bun) listening on ws://${bunServer.hostname}:${bunServer.port}/mcp`,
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
