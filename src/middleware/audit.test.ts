// src/middleware/audit.test.ts
import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AuditEntry,
	AuditLogger,
	type AuditSink,
	FileAuditSink,
} from "./audit.js";
import { DEFAULT_DLP_PATTERNS } from "./dlp.js";

/** In-memory sink that captures entries for assertions. */
class CaptureSink implements AuditSink {
	readonly entries: AuditEntry[] = [];
	write(entry: AuditEntry): void {
		this.entries.push(entry);
	}
}

describe("AuditLogger", () => {
	it("logs a successful tool invocation", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		logger.logToolCall(
			"read_file",
			{ path: "s3://bucket/file.txt" },
			{ success: true, duration_ms: 42.567 },
		);

		expect(sink.entries).toHaveLength(1);
		const entry = sink.entries[0]!;
		expect(entry.event).toBe("tool_invocation");
		expect(entry.tool).toBe("read_file");
		expect(entry.level).toBe("info");
		expect(entry.success).toBe(true);
		expect(entry.resource).toBe("s3://bucket/file.txt");
		expect(entry.duration_ms).toBe(42.57);
		expect(entry.error).toBeUndefined();
		expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	it("logs a failed tool invocation with error message", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		logger.logToolCall(
			"write_file",
			{ path: "s3://bucket/data.json", content: "some data" },
			{ success: false, error: "Access denied", duration_ms: 10 },
		);

		const entry = sink.entries[0]!;
		expect(entry.level).toBe("error");
		expect(entry.success).toBe(false);
		expect(entry.error).toBe("Access denied");
		expect(entry.tool).toBe("write_file");
	});

	it("resolves scope for known tools", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		logger.logToolCall(
			"read_file",
			{ path: "s3://b/f" },
			{ success: true, duration_ms: 1 },
		);

		expect(sink.entries[0]!.scope).toBe("cloud-fs:read");
	});

	it("scope is undefined for unknown tools", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		logger.logToolCall("unknown_tool", {}, { success: true, duration_ms: 1 });

		expect(sink.entries[0]!.scope).toBeUndefined();
	});

	it("extracts resource URI from path arg", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		logger.logToolCall(
			"get_file_info",
			{ path: "gs://my-bucket/docs/readme.md" },
			{ success: true, duration_ms: 5 },
		);

		expect(sink.entries[0]!.resource).toBe("gs://my-bucket/docs/readme.md");
	});

	it("extracts resource URI from source arg", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		logger.logToolCall(
			"copy_file",
			{ source: "s3://a/src.txt", destination: "s3://a/dst.txt" },
			{ success: true, duration_ms: 5 },
		);

		expect(sink.entries[0]!.resource).toBe("s3://a/src.txt");
	});

	it("sanitizes large content bodies", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		const largeContent = "x".repeat(500);
		logger.logToolCall(
			"write_file",
			{ path: "s3://b/f.txt", content: largeContent },
			{ success: true, duration_ms: 1 },
		);

		const args = sink.entries[0]!.args;
		expect(typeof args.content).toBe("string");
		expect((args.content as string).length).toBeLessThan(largeContent.length);
		expect(args.content).toContain("[500 chars]");
	});

	it("preserves small content bodies", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink);

		logger.logToolCall(
			"write_file",
			{ path: "s3://b/f.txt", content: "small" },
			{ success: true, duration_ms: 1 },
		);

		expect(sink.entries[0]!.args.content).toBe("small");
	});

	it("redacts secrets in args and error when dlpPatterns are provided and records session metadata", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink, DEFAULT_DLP_PATTERNS);

		logger.logToolCall(
			"edit_file",
			{
				path: "s3://b/f.txt",
				edits: [{ oldText: "alice@example.com", newText: "redacted" }],
				content: "key=AKIAIOSFODNN7EXAMPLE",
			},
			{
				success: false,
				error: "Failed near alice@example.com",
				duration_ms: 12.345,
				redactionCount: 2,
				sessionId: "sess-1",
				subject: "user-42",
			},
		);

		const entry = sink.entries[0]!;
		expect(entry.args.content).toBe("key=[REDACTED:AWS_KEY]");
		expect((entry.args.edits as Array<{ oldText: string }>)[0]?.oldText).toBe(
			"[REDACTED:EMAIL]",
		);
		expect(entry.error).toBe("Failed near [REDACTED:EMAIL]");
		expect(entry.redactionCount).toBe(2);
		expect(entry.sessionId).toBe("sess-1");
		expect(entry.subject).toBe("user-42");
	});

	it("logs resource reads for both success and error cases", () => {
		const sink = new CaptureSink();
		const logger = new AuditLogger(sink, DEFAULT_DLP_PATTERNS);

		logger.logResourceRead(
			"cloud-fs://s3://b/doc.txt",
			"cloud-fs:read",
			1,
			undefined,
			"sess-2",
			"sub-1",
			4.2,
		);
		logger.logResourceRead(
			"cloud-fs://s3://b/../secret",
			"cloud-fs:read",
			0,
			"Access denied for alice@example.com",
		);

		expect(sink.entries).toHaveLength(2);
		expect(sink.entries[0]).toMatchObject({
			event: "resource_read",
			level: "info",
			scope: "cloud-fs:read",
			resource: "cloud-fs://s3://b/doc.txt",
			resourceUri: "cloud-fs://s3://b/doc.txt",
			success: true,
			redactionCount: 1,
			sessionId: "sess-2",
			subject: "sub-1",
		});
		expect(sink.entries[1]).toMatchObject({
			event: "resource_read",
			level: "error",
			success: false,
			error: "Access denied for [REDACTED:EMAIL]",
			redactionCount: 0,
		});
	});
});

describe("FileAuditSink", () => {
	it("writes JSONL entries and flushes cleanly on close()", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cloud-fs-audit-"));
		const logPath = join(dir, "audit.log");
		try {
			const sink = new FileAuditSink(logPath);
			const logger = new AuditLogger(sink);
			logger.logToolCall(
				"read_file",
				{ path: "mem://test/a.txt" },
				{ success: true, duration_ms: 3 },
			);
			await logger.close();

			const contents = await readFile(logPath, "utf8");
			const lines = contents.trim().split("\n");
			expect(lines).toHaveLength(1);
			const parsed = JSON.parse(lines[0]!) as AuditEntry;
			expect(parsed.tool).toBe("read_file");
			expect(parsed.success).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
