// src/resources/index.test.ts
import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	type AuditEntry,
	AuditLogger,
	type AuditSink,
} from "../middleware/audit.js";
import { parseUri } from "../path-utils.js";
import { MemoryProvider } from "../providers/memory.js";
import { createMcpServer, type ServerContext } from "../server.js";
import { makeCache } from "../tools/__test-helpers.js";
import { VirtualFS } from "../vfs.js";
import { registerResources } from "./index.js";

class CaptureSink implements AuditSink {
	readonly entries: AuditEntry[] = [];
	write(entry: AuditEntry): void {
		this.entries.push(entry);
	}
}

async function createCtx(prefix = "") {
	const provider = new MemoryProvider();
	const uri = prefix ? `mem://res-test/${prefix}` : "mem://res-test";
	const root = parseUri(uri);
	const vfs = new VirtualFS(provider, makeCache());

	const readmeKey = prefix ? `${prefix}/readme.md` : "readme.md";
	const csvKey = prefix ? `${prefix}/data/report.csv` : "data/report.csv";
	await provider.putObject(root, readmeKey, Buffer.from("# Hello"));
	await provider.putObject(root, csvKey, Buffer.from("a,b,c\n1,2,3"));

	const ctx: ServerContext = {
		vfs,
		roots: [root],
		provider,
	};
	return { ctx, provider, vfs, root };
}

async function connectClient(server: McpServer) {
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test-client", version: "1.0.0" });
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);
	return {
		client,
		close: async () => {
			await Promise.all([client.close(), server.close()]);
		},
	};
}

describe("registerResources", () => {
	it("registers without errors", async () => {
		const { ctx } = await createCtx();
		const server = new McpServer({
			name: "test",
			version: "0.0.0",
		});
		registerResources(server, ctx);
	});

	it("registers a static root resource for each root", async () => {
		const { ctx } = await createCtx();
		const server = new McpServer({
			name: "test",
			version: "0.0.0",
		});
		registerResources(server, ctx);

		// biome-ignore lint/suspicious/noExplicitAny: accessing internal McpServer state for testing
		const registered = (server as any)._registeredResources;
		expect(registered).toBeDefined();
		const keys =
			registered instanceof Map
				? [...registered.keys()]
				: Object.keys(registered);
		expect(keys.length).toBeGreaterThanOrEqual(1);
	});

	it("registers a resource template for browsing", async () => {
		const { ctx } = await createCtx();
		const server = new McpServer({
			name: "test",
			version: "0.0.0",
		});
		registerResources(server, ctx);

		// biome-ignore lint/suspicious/noExplicitAny: accessing internal McpServer state for testing
		const templates = (server as any)._registeredResourceTemplates;
		expect(templates).toBeDefined();
		const keys =
			templates instanceof Map ? [...templates.keys()] : Object.keys(templates);
		expect(keys.length).toBeGreaterThanOrEqual(1);
	});

	it("lists prefixed root correctly and enforces path confinement", async () => {
		const { ctx, provider } = await createCtx("pub");
		await provider.putObject(
			parseUri("mem://res-test"),
			"pub-secret/secret.txt",
			Buffer.from("TOP SECRET"),
		);

		const server = new McpServer({ name: "test", version: "0.0.0" });
		registerResources(server, ctx);
		const { client, close } = await connectClient(server);
		try {
			// Static root resource
			const staticRes = await client.readResource({
				uri: "cloud-fs://mem://res-test/pub/",
			});
			const staticBody = JSON.parse(
				(staticRes.contents[0] as { text: string }).text,
			) as { objects: Array<{ key: string }>; prefixes: string[] };
			expect(staticBody.objects.map((o) => o.key)).toEqual(["pub/readme.md"]);
			expect(staticBody.prefixes).toEqual(["pub/data/"]);

			// Template listing with trailing slash on nested directory
			const nestedRes = await client.readResource({
				uri: "cloud-fs://mem://res-test/pub/data/",
			});
			const nestedBody = JSON.parse(
				(nestedRes.contents[0] as { text: string }).text,
			) as { objects: Array<{ key: string }> };
			expect(nestedBody.objects.map((o) => o.key)).toEqual([
				"pub/data/report.csv",
			]);

			// Template root URI without trailing slash also returns directory listing
			const rootNoSlashRes = await client.readResource({
				uri: "cloud-fs://mem://res-test/pub",
			});
			const rootNoSlashBody = JSON.parse(
				(rootNoSlashRes.contents[0] as { text: string }).text,
			) as { prefixes: string[] };
			expect(rootNoSlashBody.prefixes).toEqual(["pub/data/"]);

			// Sibling prefix bypass is rejected
			await expect(
				client.readResource({
					uri: "cloud-fs://mem://res-test/pub-secret/secret.txt",
				}),
			).rejects.toThrow();

			// Parent traversal is rejected
			await expect(
				client.readResource({
					uri: "cloud-fs://mem://res-test/pub/../pub-secret/secret.txt",
				}),
			).rejects.toThrow();
		} finally {
			await close();
		}
	});

	it("routes createMcpServer resource reads through DLP and audit logging", async () => {
		const { ctx, provider, root } = await createCtx("pub");
		await provider.putObject(
			root,
			"pub/secrets.txt",
			Buffer.from("email alice@example.com and key AKIAIOSFODNN7EXAMPLE"),
		);

		const sink = new CaptureSink();
		const server = await createMcpServer({
			...ctx,
			enableDlp: true,
			auditLogger: new AuditLogger(sink),
		});
		const { client, close } = await connectClient(server);
		try {
			const res = await client.readResource({
				uri: "cloud-fs://mem://res-test/pub/secrets.txt",
			});
			const text = (res.contents[0] as { text: string }).text;
			expect(text).toBe("email [REDACTED:EMAIL] and key [REDACTED:AWS_KEY]");

			expect(sink.entries).toHaveLength(1);
			expect(sink.entries[0]).toMatchObject({
				event: "resource_read",
				level: "info",
				scope: "cloud-fs:read",
				resourceUri: "cloud-fs://mem://res-test/pub/secrets.txt",
				redactionCount: 2,
				success: true,
			});

			// Denied resource read records failure in audit log
			await expect(
				client.readResource({
					uri: "cloud-fs://mem://res-test/pub-secret/x.txt",
				}),
			).rejects.toThrow();

			expect(sink.entries).toHaveLength(2);
			expect(sink.entries[1]).toMatchObject({
				event: "resource_read",
				level: "error",
				scope: "cloud-fs:read",
				resourceUri: "cloud-fs://mem://res-test/pub-secret/x.txt",
				success: false,
			});
		} finally {
			await close();
		}
	});

	it("enforces cloud-fs:read for files and cloud-fs:search for directory/root listings", async () => {
		const { ctx, provider, root } = await createCtx("pub");
		await provider.putObject(root, "pub/readme.txt", Buffer.from("hello"));

		// Read-only session can read files but NOT directory/root listings
		const readOnlyServer = await createMcpServer({
			...ctx,
			grantedScopes: ["cloud-fs:read"],
		});
		const ro = await connectClient(readOnlyServer);
		try {
			const fileRes = await ro.client.readResource({
				uri: "cloud-fs://mem://res-test/pub/readme.txt",
			});
			expect((fileRes.contents[0] as { text: string }).text).toBe("hello");

			await expect(
				ro.client.readResource({ uri: "cloud-fs://mem://res-test/pub/" }),
			).rejects.toThrow("Insufficient scope: cloud-fs:search required");
		} finally {
			await ro.close();
		}

		// Search-only session can list directories/roots but NOT read file contents
		const searchOnlyServer = await createMcpServer({
			...ctx,
			grantedScopes: ["cloud-fs:search"],
		});
		const so = await connectClient(searchOnlyServer);
		try {
			const dirRes = await so.client.readResource({
				uri: "cloud-fs://mem://res-test/pub/",
			});
			expect(dirRes.contents).toHaveLength(1);

			await expect(
				so.client.readResource({
					uri: "cloud-fs://mem://res-test/pub/readme.txt",
				}),
			).rejects.toThrow("Insufficient scope: cloud-fs:read required");
		} finally {
			await so.close();
		}

		// Admin session can access both
		const adminServer = await createMcpServer({
			...ctx,
			grantedScopes: ["cloud-fs:admin"],
		});
		const adm = await connectClient(adminServer);
		try {
			await expect(
				adm.client.readResource({ uri: "cloud-fs://mem://res-test/pub/" }),
			).resolves.toBeDefined();
			await expect(
				adm.client.readResource({
					uri: "cloud-fs://mem://res-test/pub/readme.txt",
				}),
			).resolves.toBeDefined();
		} finally {
			await adm.close();
		}
	});
});
