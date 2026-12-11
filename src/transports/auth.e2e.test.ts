// src/transports/auth.e2e.test.ts
//
// E2E tests for v1.0.0 transport security & OAuth 2.1 Resource Server:
// RFC 9728 metadata, per-session OAuth scope isolation, Mcp-Session-Id binding,
// loopback DNS rebinding Host validation, strict CORS/WS Origin,
// bounded rate limiting (HTTP 429 & WS -32029/1008), maxSessions (503),
// and WS Sec-WebSocket-Protocol auth + per-message exp check (4401).

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as jose from "jose";
import { PassThroughCache } from "../cache/passthrough.js";
import {
	type AuditEntry,
	AuditLogger,
	type AuditSink,
} from "../middleware/audit.js";
import { parseUri } from "../path-utils.js";
import { MemoryProvider } from "../providers/memory.js";
import { createAppKernel, createSessionMcpServer } from "../server.js";
import { VirtualFS } from "../vfs.js";
import { createTransport, DEFAULT_TRANSPORT_OPTIONS } from "./index.js";

class MemoryAuditSink implements AuditSink {
	readonly entries: AuditEntry[] = [];
	write(entry: AuditEntry): void {
		this.entries.push(entry);
	}
}

async function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createNetServer();
		srv.unref();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			if (!addr || typeof addr === "string") {
				srv.close();
				reject(new Error("Failed to get free port"));
				return;
			}
			const { port } = addr;
			srv.close(() => resolve(port));
		});
	});
}

describe("v1.0.0 HTTP & WS security, OAuth 2.1, and per-session isolation E2E", () => {
	let jwksServer: Server;
	let jwksUri: string;
	let privateKey: jose.CryptoKey;

	beforeAll(async () => {
		const pair = await jose.generateKeyPair("RS256");
		privateKey = pair.privateKey;
		const pubJwk = await jose.exportJWK(pair.publicKey);
		pubJwk.kid = "e2e-kid";
		pubJwk.use = "sig";
		pubJwk.alg = "RS256";

		jwksServer = createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ keys: [pubJwk] }));
		});
		await new Promise<void>((resolve) =>
			jwksServer.listen(0, "127.0.0.1", () => resolve()),
		);
		const addr = jwksServer.address();
		if (!addr || typeof addr === "string") throw new Error("Bad JWKS address");
		jwksUri = `http://127.0.0.1:${addr.port}/jwks.json`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
	});

	async function issueToken(opts: {
		sub: string;
		scope?: string;
		exp?: string | number;
	}): Promise<string> {
		let builder = new jose.SignJWT({
			sub: opts.sub,
			scope: opts.scope ?? "cloud-fs:read",
		})
			.setProtectedHeader({ alg: "RS256", kid: "e2e-kid" })
			.setIssuedAt()
			.setIssuer("https://idp.example.com")
			.setAudience("cloud-fs-mcp");
		builder = builder.setExpirationTime(opts.exp ?? "5m");
		return builder.sign(privateKey);
	}

	async function buildTestKernel() {
		const root = parseUri("mem://auth-e2e");
		const baseProvider = new MemoryProvider();
		// Add presign support so get_presigned_url(put) scope enforcement can be tested live
		const provider = baseProvider as MemoryProvider & {
			getPresignedUrl: (
				r: unknown,
				k: string,
				o: { operation: string },
			) => Promise<string>;
		};
		provider.getPresignedUrl = async (_r, k, o) =>
			`https://signed.example.com/${k}?op=${o.operation}`;

		await provider.putObject(root, "readme.txt", Buffer.from("secret info"));
		const vfs = new VirtualFS(provider, new PassThroughCache());
		const sink = new MemoryAuditSink();
		const auditLogger = new AuditLogger(sink);

		const kernel = await createAppKernel({
			vfs,
			roots: [root],
			provider,
			auditLogger,
			enableDelete: true,
			enableShell: true,
		});
		return { kernel, sink };
	}

	it("enforces RFC 9728 metadata, 401 WWW-Authenticate, per-session scopes, and Mcp-Session-Id binding on HTTP", async () => {
		const { kernel, sink } = await buildTestKernel();
		const port = await getFreePort();
		const baseUrl = `http://127.0.0.1:${port}`;
		const managed = await createTransport("http", {
			...DEFAULT_TRANSPORT_OPTIONS,
			port,
			host: "127.0.0.1",
			auth: "external",
			authIssuer: "https://idp.example.com",
			authJwksUri: jwksUri,
			authAudience: "cloud-fs-mcp",
			enableSecurityHeaders: true,
		});
		await managed.start((sessionAuth) =>
			createSessionMcpServer(kernel, sessionAuth),
		);

		try {
			// RFC 9728 metadata endpoints (unauthenticated GET per RFC 9728)
			for (const path of [
				"/.well-known/oauth-protected-resource",
				"/.well-known/oauth-protected-resource/mcp",
			]) {
				const metaRes = await fetch(`${baseUrl}${path}`);
				expect(metaRes.status).toBe(200);
				expect(metaRes.headers.get("x-content-type-options")).toBe("nosniff");
				const meta = (await metaRes.json()) as {
					resource: string;
					authorization_servers: string[];
					bearer_methods_supported: string[];
					scopes_supported: string[];
				};
				expect(meta.resource).toBe(`${baseUrl}/mcp`);
				expect(meta.authorization_servers).toEqual(["https://idp.example.com"]);
				expect(meta.bearer_methods_supported).toEqual(["header"]);
				expect(meta.scopes_supported).toContain("cloud-fs:read");
			}

			// Missing token -> 401 + WWW-Authenticate
			const noAuth = await fetch(`${baseUrl}/mcp`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
			});
			expect(noAuth.status).toBe(401);
			expect(noAuth.headers.get("www-authenticate")).toContain(
				`resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
			);
			expect(noAuth.headers.get("x-content-type-options")).toBe("nosniff");

			// Concurrent read-only session (alice) and read+write session (bob)
			const aliceToken = await issueToken({
				sub: "alice",
				scope: "cloud-fs:read",
			});
			const bobToken = await issueToken({
				sub: "bob",
				scope: "cloud-fs:read cloud-fs:write",
			});

			const aliceTransport = new StreamableHTTPClientTransport(
				new URL(`${baseUrl}/mcp`),
				{
					requestInit: {
						headers: { Authorization: `Bearer ${aliceToken}` },
					},
				},
			);
			const bobTransport = new StreamableHTTPClientTransport(
				new URL(`${baseUrl}/mcp`),
				{
					requestInit: {
						headers: { Authorization: `Bearer ${bobToken}` },
					},
				},
			);

			const aliceClient = new Client({ name: "alice", version: "1.0.0" });
			const bobClient = new Client({ name: "bob", version: "1.0.0" });
			await Promise.all([
				aliceClient.connect(
					aliceTransport as Parameters<typeof aliceClient.connect>[0],
				),
				bobClient.connect(
					bobTransport as Parameters<typeof bobClient.connect>[0],
				),
			]);

			try {
				const aliceTools = (await aliceClient.listTools()).tools.map(
					(t) => t.name,
				);
				const bobTools = (await bobClient.listTools()).tools.map((t) => t.name);

				expect(aliceTools).toContain("read_text_file");
				expect(aliceTools).not.toContain("write_file");
				expect(bobTools).toContain("write_file");
				// move_file requires both write and delete scopes
				expect(bobTools).not.toContain("move_file");

				// alice cannot generate a "put" presigned URL under cloud-fs:read
				const putDenied = await aliceClient.callTool({
					name: "get_presigned_url",
					arguments: { path: "mem://auth-e2e/readme.txt", operation: "put" },
				});
				expect(putDenied.isError).toBe(true);
				expect(
					(putDenied.content as Array<{ text: string }>)[0]?.text,
				).toContain("Insufficient scope: cloud-fs:write");

				// bob CAN generate a "put" presigned URL
				const putOk = await bobClient.callTool({
					name: "get_presigned_url",
					arguments: { path: "mem://auth-e2e/readme.txt", operation: "put" },
				});
				expect(putOk.isError).toBeUndefined();

				// Session hijacking check: bob presents alice's Mcp-Session-Id -> 403
				const aliceSid = aliceTransport.sessionId!;
				expect(aliceSid).toBeTruthy();
				const hijack = await fetch(`${baseUrl}/mcp`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${bobToken}`,
						"Mcp-Session-Id": aliceSid,
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
				});
				expect(hijack.status).toBe(403);

				// Audit entries include subject and sessionId
				expect(
					sink.entries.some(
						(e) => e.subject === "alice" && e.sessionId === aliceSid,
					),
				).toBe(true);
			} finally {
				await aliceClient.close();
				await bobClient.close();
			}
		} finally {
			await managed.stop();
		}
	});

	it("enforces loopback DNS rebinding Host check, strict default-deny CORS, rate limiting with trustProxy, and maxSessions 503", async () => {
		const { kernel } = await buildTestKernel();
		const port = await getFreePort();
		const baseUrl = `http://127.0.0.1:${port}`;
		const managed = await createTransport("http", {
			...DEFAULT_TRANSPORT_OPTIONS,
			port,
			host: "127.0.0.1",
			allowedHosts: ["allowed.local:3000"],
			rateLimit: 60,
			rateLimitBurst: 2,
			trustProxy: true,
			maxSessions: 1,
		});
		await managed.start((sessionAuth) =>
			createSessionMcpServer(kernel, sessionAuth),
		);

		try {
			// /healthz exempts DNS rebinding Host check
			const hz = await fetch(`${baseUrl}/healthz`, {
				headers: { Host: "evil.example.com" },
			});
			expect(hz.status).toBe(200);

			// Disallowed Host on loopback bind -> 403
			const badHost = await fetch(`${baseUrl}/mcp`, {
				method: "GET",
				headers: { Host: "evil.example.com" },
			});
			expect(badHost.status).toBe(403);

			// Disallowed non-localhost Origin with empty --cors-origin -> 403
			const badOrigin = await fetch(`${baseUrl}/mcp`, {
				method: "GET",
				headers: { Origin: "https://evil.example.com" },
			});
			expect(badOrigin.status).toBe(403);
			expect(badOrigin.headers.get("access-control-allow-origin")).toBeNull();

			// Allowed localhost Origin passes CORS check (reaches 400 GET without session)
			const okOrigin = await fetch(`${baseUrl}/mcp`, {
				method: "GET",
				headers: { Origin: "http://localhost:5173" },
			});
			expect(okOrigin.status).toBe(400);
			expect(okOrigin.headers.get("access-control-allow-origin")).toBe(
				"http://localhost:5173",
			);

			// Explicit allowed Host passes Host check
			const okHost = await fetch(`${baseUrl}/mcp`, {
				method: "GET",
				headers: {
					Host: "allowed.local:3000",
					"X-Forwarded-For": "203.0.113.10",
				},
			});
			expect(okHost.status).toBe(400);

			// Rate limiting per X-Forwarded-For IP (burst = 2 for 203.0.113.11)
			const reqForIp = (ip: string) =>
				fetch(`${baseUrl}/mcp`, {
					method: "GET",
					headers: { "X-Forwarded-For": ip },
				});
			expect((await reqForIp("203.0.113.11")).status).toBe(400);
			expect((await reqForIp("203.0.113.11")).status).toBe(400);
			const limited = await reqForIp("203.0.113.11");
			expect(limited.status).toBe(429);
			expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(
				1,
			);

			// Distinct XFF IP has independent bucket & can create 1 session, second hits maxSessions 503
			const initBody = JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-03-26",
					capabilities: {},
					clientInfo: { name: "max-sess", version: "1.0.0" },
				},
			});
			const s1 = await fetch(`${baseUrl}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"X-Forwarded-For": "203.0.113.20",
				},
				body: initBody,
			});
			expect(s1.status).toBe(200);

			const s2 = await fetch(`${baseUrl}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"X-Forwarded-For": "203.0.113.21",
				},
				body: initBody,
			});
			expect(s2.status).toBe(503);
		} finally {
			await managed.stop();
		}
	});

	it("enforces WS Origin rejection, Sec-WebSocket-Protocol bearer auth, per-message exp 4401, and -32029/1008 rate limit", async () => {
		const { kernel } = await buildTestKernel();
		const port = await getFreePort();
		const baseUrl = `http://127.0.0.1:${port}`;
		const wsUrl = `ws://127.0.0.1:${port}/mcp`;

		const managed = await createTransport("ws", {
			...DEFAULT_TRANSPORT_OPTIONS,
			port,
			host: "127.0.0.1",
			auth: "external",
			authIssuer: "https://idp.example.com",
			authJwksUri: jwksUri,
			authAudience: "cloud-fs-mcp",
			rateLimit: 60,
			rateLimitBurst: 2, // 1 consumed on upgrade, 1 message allowed, next 10 throttled -> close 1008
		});
		await managed.start((sessionAuth) =>
			createSessionMcpServer(kernel, sessionAuth),
		);

		try {
			// Disallowed WS Origin upgrade returns 403
			const badWsOrigin = await fetch(`${baseUrl}/mcp`, {
				headers: {
					Origin: "https://evil.example.com",
					Upgrade: "websocket",
					Connection: "Upgrade",
				},
			});
			expect(badWsOrigin.status).toBe(403);

			// Valid auth via Sec-WebSocket-Protocol: mcp, bearer.<token> echoes only "mcp"
			const shortToken = await issueToken({
				sub: "ws-user",
				scope: "cloud-fs:read",
				exp: Math.floor(Date.now() / 1000) + 2,
			});

			const ws1 = new WebSocket(wsUrl, ["mcp", `bearer.${shortToken}`]);
			const msgs1: Array<{ id?: unknown; error?: { code: number } }> = [];
			await new Promise<void>((resolve, reject) => {
				ws1.addEventListener("open", () => resolve());
				ws1.addEventListener("error", (e) => reject(e));
			});
			expect(ws1.protocol).toBe("mcp");

			ws1.addEventListener("message", (ev) => {
				msgs1.push(
					JSON.parse(String(ev.data)) as {
						id?: unknown;
						error?: { code: number };
					},
				);
			});

			// Wait for token expiry (> 2s) then send message -> expect close code 4401
			await Bun.sleep(2300);
			const closeCodePromise = new Promise<number>((resolve) => {
				ws1.addEventListener("close", (ev) => resolve(ev.code));
			});
			ws1.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
			expect(await closeCodePromise).toBe(4401);

			// Fresh user hits WS message rate limit: upgrade uses 1 token, 1st message uses 2nd, next 10 get -32029 and 10th closes with 1008
			const longToken = await issueToken({
				sub: "ws-rate-user",
				scope: "cloud-fs:read",
				exp: "5m",
			});
			const ws2 = new WebSocket(wsUrl, ["mcp", `bearer.${longToken}`]);
			const msgs2: Array<{
				id?: unknown;
				error?: { code: number; message: string };
			}> = [];
			await new Promise<void>((resolve, reject) => {
				ws2.addEventListener("open", () => resolve());
				ws2.addEventListener("error", (e) => reject(e));
			});
			ws2.addEventListener("message", (ev) => {
				msgs2.push(
					JSON.parse(String(ev.data)) as {
						id?: unknown;
						error?: { code: number; message: string };
					},
				);
			});
			const closeCode2Promise = new Promise<number>((resolve) => {
				ws2.addEventListener("close", (ev) => resolve(ev.code));
			});

			for (let i = 1; i <= 11; i++) {
				ws2.send(JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" }));
			}

			expect(await closeCode2Promise).toBe(1008);
			const throttledErrors = msgs2.filter((m) => m.error?.code === -32029);
			expect(throttledErrors.length).toBe(10);
		} finally {
			await managed.stop();
		}
	});
});
