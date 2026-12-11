// src/auth/verifier.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import * as jose from "jose";
import { SCOPES } from "./scopes.js";
import {
	buildAuthContext,
	ExternalTokenVerifier,
	extractBearerToken,
} from "./verifier.js";

describe("ExternalTokenVerifier & AuthContext", () => {
	let jwksServer: Server;
	let jwksUri: string;
	let privateKey: jose.CryptoKey;

	beforeAll(async () => {
		const pair = await jose.generateKeyPair("RS256");
		privateKey = pair.privateKey;
		const publicJwk = await jose.exportJWK(pair.publicKey);
		publicJwk.kid = "test-key-1";
		publicJwk.use = "sig";
		publicJwk.alg = "RS256";

		jwksServer = createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ keys: [publicJwk] }));
		});

		await new Promise<void>((resolve) => {
			jwksServer.listen(0, "127.0.0.1", () => resolve());
		});
		const addr = jwksServer.address();
		if (!addr || typeof addr === "string") {
			throw new Error("Failed to bind JWKS test server");
		}
		jwksUri = `http://127.0.0.1:${addr.port}/jwks.json`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
	});

	async function signJwt(
		claims: Record<string, unknown>,
		opts: { exp?: string | number; iss?: string; aud?: string } = {},
	): Promise<string> {
		let builder = new jose.SignJWT(claims)
			.setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
			.setIssuedAt()
			.setIssuer(opts.iss ?? "https://issuer.example.com")
			.setAudience(opts.aud ?? "cloud-fs-api");

		if (opts.exp !== undefined) {
			builder = builder.setExpirationTime(opts.exp);
		} else {
			builder = builder.setExpirationTime("5m");
		}
		return builder.sign(privateKey);
	}

	test("verifies valid JWT and extracts AuthContext across claim formats", async () => {
		const verifier = new ExternalTokenVerifier({
			jwksUri,
			issuer: "https://issuer.example.com",
			audience: "cloud-fs-api",
		});

		const token = await signJwt({
			sub: "user-123",
			client_id: "cli-abc",
			scope: "cloud-fs:read profile",
			scp: ["cloud-fs:search"],
			permissions: ["cloud-fs:write"],
		});

		const ctx = await verifier.verifyContext(token);
		expect(ctx.subject).toBe("user-123");
		expect(ctx.clientId).toBe("cli-abc");
		expect(ctx.grantedScopes).toEqual([
			SCOPES.READ,
			SCOPES.SEARCH,
			SCOPES.WRITE,
		]);
		expect(ctx.scopeHash).toMatch(/^[a-f0-9]{64}$/);
		expect(typeof ctx.exp).toBe("number");
	});

	test("produces deterministic scopeHash regardless of claim order", () => {
		const a = buildAuthContext({
			sub: "u1",
			scope: "cloud-fs:write cloud-fs:read",
		});
		const b = buildAuthContext({
			sub: "u1",
			permissions: ["cloud-fs:read", "cloud-fs:write"],
		});
		expect(a.scopeHash).toBe(b.scopeHash);
	});

	test("falls back to client_id when sub is absent and rejects missing both", () => {
		const ctx = buildAuthContext({ client_id: "svc-worker" });
		expect(ctx.subject).toBe("svc-worker");
		expect(ctx.clientId).toBe("svc-worker");

		expect(() => buildAuthContext({ scope: "cloud-fs:read" })).toThrow(
			"Token missing subject claim",
		);
	});

	test("rejects expired, wrong-issuer, and wrong-audience tokens", async () => {
		const verifier = new ExternalTokenVerifier({
			jwksUri,
			issuer: "https://issuer.example.com",
			audience: "cloud-fs-api",
		});

		const expired = await signJwt(
			{ sub: "u1" },
			{ exp: Math.floor(Date.now() / 1000) - 60 },
		);
		await expect(verifier.verifyContext(expired)).rejects.toThrow();

		const wrongIss = await signJwt(
			{ sub: "u1" },
			{ iss: "https://evil.example.com" },
		);
		await expect(verifier.verifyContext(wrongIss)).rejects.toThrow();

		const wrongAud = await signJwt({ sub: "u1" }, { aud: "other-api" });
		await expect(verifier.verifyContext(wrongAud)).rejects.toThrow();
	});

	test("extractBearerToken parses Bearer headers case-insensitively", () => {
		expect(extractBearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
		expect(extractBearerToken("bearer token123")).toBe("token123");
		expect(extractBearerToken("Basic xyz")).toBeNull();
		expect(extractBearerToken(null)).toBeNull();
	});
});
