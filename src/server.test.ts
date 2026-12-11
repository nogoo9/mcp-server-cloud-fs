// src/server.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Scope } from "./auth/scopes.js";
import {
	type AuditEntry,
	AuditLogger,
	type AuditSink,
} from "./middleware/audit.js";
import { parseUri } from "./path-utils.js";
import { MemoryProvider } from "./providers/memory.js";
import {
	createAppKernel,
	createMcpServer,
	createSessionMcpServer,
} from "./server.js";
import { makeCache } from "./tools/__test-helpers.js";
import { VirtualFS } from "./vfs.js";

class CaptureSink implements AuditSink {
	readonly entries: AuditEntry[] = [];
	write(entry: AuditEntry): void {
		this.entries.push(entry);
	}
}

async function connectTestServer(
	opts: {
		enableDlp?: boolean;
		enableShell?: boolean;
		grantedScopes?: Scope[];
	} = {},
) {
	const root = parseUri("mem://srv-test");
	const provider = new MemoryProvider();
	const vfs = new VirtualFS(provider, makeCache());
	const sink = new CaptureSink();
	const auditLogger = new AuditLogger(sink);

	await provider.putObject(
		root,
		"secret.txt",
		Buffer.from("email alice@example.com token AKIAIOSFODNN7EXAMPLE"),
	);

	const server = await createMcpServer({
		vfs,
		roots: [root],
		provider,
		auditLogger,
		enableDlp: opts.enableDlp ?? true,
		enableShell: opts.enableShell ?? false,
		...(opts.grantedScopes && { grantedScopes: opts.grantedScopes }),
	});

	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test-client", version: "1.0.0" });
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);

	return {
		client,
		sink,
		root,
		close: async () => {
			await Promise.all([client.close(), server.close()]);
		},
	};
}

describe("createMcpServer middleware & metadata", () => {
	it("uses package.json version instead of hardcoded 0.4.0", async () => {
		const pkg = JSON.parse(
			readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
		) as { version: string };
		const { client, close } = await connectTestServer();
		try {
			const info = client.getServerVersion();
			expect(info?.name).toBe("mcp-server-cloud-fs");
			expect(info?.version).toBe(pkg.version);
		} finally {
			await close();
		}
	});

	it("sanitizes tool responses and args via DLP and records redactionCount & errors in AuditLogger", async () => {
		const { client, sink, close } = await connectTestServer({
			enableDlp: true,
		});
		try {
			// Tool call returning sensitive content
			const readRes = await client.callTool({
				name: "read_text_file",
				arguments: { path: "mem://srv-test/secret.txt" },
			});
			expect(readRes.isError).toBeUndefined();
			const readText = (readRes.content as Array<{ text: string }>)[0]?.text;
			expect(readText).toStartWith(
				"email [REDACTED:EMAIL] token [REDACTED:AWS_KEY]",
			);
			expect(readText).not.toContain("alice@example.com");
			expect(readText).not.toContain("AKIAIOSFODNN7EXAMPLE");

			expect(sink.entries).toHaveLength(1);
			expect(sink.entries[0]).toMatchObject({
				event: "tool_invocation",
				tool: "read_text_file",
				success: true,
				level: "info",
				redactionCount: 2,
			});

			// Tool call writing a secret in args -> AuditEntry.args must be DLP-redacted
			await client.callTool({
				name: "write_file",
				arguments: {
					path: "mem://srv-test/out.txt",
					content: "contact alice@example.com",
				},
			});
			expect(sink.entries[1]?.args.content).toBe("contact [REDACTED:EMAIL]");

			// Tool call returning isError: true -> logged as success: false
			const errRes = await client.callTool({
				name: "read_text_file",
				arguments: { path: "mem://srv-test/../escape" },
			});
			expect(errRes.isError).toBe(true);
			expect(sink.entries[2]).toMatchObject({
				event: "tool_invocation",
				tool: "read_text_file",
				success: false,
				level: "error",
			});
			expect(sink.entries[2]?.error).toContain("Access denied");
		} finally {
			await close();
		}
	});

	it("filters tools by grantedScopes without double-wrapping handlers", async () => {
		const { client, sink, close } = await connectTestServer({
			grantedScopes: ["cloud-fs:read"],
		});
		try {
			const { tools } = await client.listTools();
			const names = tools.map((t) => t.name);
			expect(names).toContain("read_text_file");
			expect(names).not.toContain("write_file");
			expect(names).not.toContain("delete_file");

			await client.callTool({
				name: "read_text_file",
				arguments: { path: "mem://srv-test/secret.txt" },
			});
			// Only 1 audit entry (not duplicated by stacked wrappers)
			expect(sink.entries).toHaveLength(1);
		} finally {
			await close();
		}
	});

	it("bypasses DLP and audit logging for ui:// shell-app.html resource", async () => {
		const { client, sink, close } = await connectTestServer({
			enableDlp: true,
			enableShell: true,
		});
		try {
			const uiRes = await client.readResource({
				uri: "ui://cloud-fs/shell-app.html",
			});
			expect(uiRes.contents).toHaveLength(1);
			// No resource_read audit entry should be emitted for ui:// app resources
			expect(
				sink.entries.filter((e) => e.event === "resource_read"),
			).toHaveLength(0);

			// Normal cloud-fs:// resource read IS audited and DLP-redacted
			const fileRes = await client.readResource({
				uri: "cloud-fs://mem://srv-test/secret.txt",
			});
			expect((fileRes.contents[0] as { text: string }).text).toBe(
				"email [REDACTED:EMAIL] token [REDACTED:AWS_KEY]",
			);
			const resAudits = sink.entries.filter((e) => e.event === "resource_read");
			expect(resAudits).toHaveLength(1);
			expect(resAudits[0]?.redactionCount).toBe(2);
		} finally {
			await close();
		}
	});

	it("shares AppKernel across concurrent sessions with isolated scopes and audit identity", async () => {
		const root = parseUri("mem://kernel-test");
		const provider = new MemoryProvider();
		const vfs = new VirtualFS(provider, makeCache());
		const sink = new CaptureSink();
		const auditLogger = new AuditLogger(sink);
		await provider.putObject(root, "doc.txt", Buffer.from("hello world"));

		const kernel = await createAppKernel({
			vfs,
			roots: [root],
			provider,
			auditLogger,
			enableDelete: false,
		});

		const readServer = await createSessionMcpServer(kernel, {
			sessionId: "sess-ro",
			subject: "alice",
			grantedScopes: ["cloud-fs:read"],
		});
		const writeServer = await createSessionMcpServer(kernel, {
			sessionId: "sess-rw",
			subject: "bob",
			grantedScopes: ["cloud-fs:read", "cloud-fs:write"],
		});

		const [roClientT, roServerT] = InMemoryTransport.createLinkedPair();
		const [rwClientT, rwServerT] = InMemoryTransport.createLinkedPair();
		const roClient = new Client({ name: "ro-client", version: "1.0.0" });
		const rwClient = new Client({ name: "rw-client", version: "1.0.0" });
		await Promise.all([
			readServer.connect(roServerT),
			roClient.connect(roClientT),
			writeServer.connect(rwServerT),
			rwClient.connect(rwClientT),
		]);

		try {
			const roTools = (await roClient.listTools()).tools.map((t) => t.name);
			const rwTools = (await rwClient.listTools()).tools.map((t) => t.name);

			expect(roTools).toContain("read_text_file");
			expect(roTools).not.toContain("write_file");
			expect(rwTools).toContain("write_file");
			// enableDelete: false excludes move_file and delete_file
			expect(rwTools).not.toContain("move_file");
			expect(rwTools).not.toContain("delete_file");

			await roClient.callTool({
				name: "read_text_file",
				arguments: { path: "mem://kernel-test/doc.txt" },
			});
			await rwClient.callTool({
				name: "write_file",
				arguments: { path: "mem://kernel-test/new.txt", content: "updated" },
			});

			expect(sink.entries[0]).toMatchObject({
				event: "tool_invocation",
				tool: "read_text_file",
				sessionId: "sess-ro",
				subject: "alice",
			});
			expect(sink.entries[1]).toMatchObject({
				event: "tool_invocation",
				tool: "write_file",
				sessionId: "sess-rw",
				subject: "bob",
			});
		} finally {
			await Promise.all([
				roClient.close(),
				readServer.close(),
				rwClient.close(),
				writeServer.close(),
			]);
		}
	});
});
