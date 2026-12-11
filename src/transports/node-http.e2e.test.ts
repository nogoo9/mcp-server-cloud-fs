// src/transports/node-http.e2e.test.ts
//
// E2E integration test for the Node.js native node:http Streamable HTTP transport.
// Spawns `node dist/index.js` and connects via StreamableHTTPClientTransport.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomInt } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Subprocess } from "bun";

const PORT = 21384 + randomInt(1000);
const BASE_URL = `http://127.0.0.1:${PORT}`;

let proc: Subprocess | null = null;
let client: Client | null = null;

async function waitForReady(url: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const r = await fetch(`${url}/healthz`, {
				signal: AbortSignal.timeout(500),
			});
			if (r.ok) return;
		} catch {
			// not ready yet
		}
		await Bun.sleep(100);
	}
	throw new Error(
		`Node HTTP server at ${url} did not become ready within ${timeoutMs}ms`,
	);
}

describe("MCP e2e — Node.js native http transport (dist/index.js)", () => {
	beforeAll(async () => {
		proc = Bun.spawn(
			[
				"node",
				"dist/index.js",
				"memory",
				"mem://e2e-node-http",
				"--transport",
				"http",
				"--port",
				String(PORT),
				"--host",
				"127.0.0.1",
				"--security-headers",
				"--seed-demo",
			],
			{
				stdout: "ignore",
				stderr: "pipe",
			},
		);

		await waitForReady(BASE_URL);

		const transport = new StreamableHTTPClientTransport(
			new URL(`${BASE_URL}/mcp`),
		);
		client = new Client({ name: "node-http-e2e-test", version: "1.0.0" });
		await client.connect(transport as Parameters<typeof client.connect>[0]);
	});

	afterAll(async () => {
		try {
			await client?.close();
		} catch {
			/* ignore */
		}
		proc?.kill();
		proc = null;
	});

	it("healthz and readyz return ok/ready with security headers", async () => {
		const hz = await fetch(`${BASE_URL}/healthz`);
		expect(hz.status).toBe(200);
		expect(hz.headers.get("x-content-type-options")).toBe("nosniff");
		expect((await hz.json()) as { status: string }).toEqual({ status: "ok" });

		const rz = await fetch(`${BASE_URL}/readyz`);
		expect(rz.status).toBe(200);
		expect(rz.headers.get("x-content-type-options")).toBe("nosniff");
		expect((await rz.json()) as { status: string }).toEqual({
			status: "ready",
		});
	});

	it("returns 404, 400 invalid JSON, and 413 payload too large with security headers", async () => {
		const notFound = await fetch(`${BASE_URL}/missing`);
		expect(notFound.status).toBe(404);
		expect(notFound.headers.get("x-content-type-options")).toBe("nosniff");

		const badReq = await fetch(`${BASE_URL}/mcp`, { method: "GET" });
		expect(badReq.status).toBe(400);
		expect(badReq.headers.get("x-content-type-options")).toBe("nosniff");

		const invalidJson = await fetch(`${BASE_URL}/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{invalid json",
		});
		expect(invalidJson.status).toBe(400);
		expect(invalidJson.headers.get("x-content-type-options")).toBe("nosniff");

		const oversized = await fetch(`${BASE_URL}/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "a".repeat(10_485_800),
		});
		expect(oversized.status).toBe(413);
		expect(oversized.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it("lists tools, reads seeded content, and completes write_file + read_file round-trip", async () => {
		const { tools } = await client!.listTools();
		const names = tools.map((t) => t.name);
		expect(names).toContain("read_file");
		expect(names).toContain("write_file");

		const readme = await client!.callTool({
			name: "read_file",
			arguments: { path: "mem://e2e-node-http/README.md" },
		});
		const readmeText =
			(readme.content as Array<{ text?: string }>)[0]?.text ?? "";
		expect(readmeText).toContain("Cloud FS Demo");

		await client!.callTool({
			name: "write_file",
			arguments: {
				path: "mem://e2e-node-http/node-roundtrip.txt",
				content: "hello from node:http",
			},
		});
		const readback = await client!.callTool({
			name: "read_file",
			arguments: { path: "mem://e2e-node-http/node-roundtrip.txt" },
		});
		const readText =
			(readback.content as Array<{ text?: string }>)[0]?.text ?? "";
		expect(readText).toContain("hello from node:http");
	});
});
