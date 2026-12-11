// src/tools/ai-native.test.ts
import { describe, expect, mock, test } from "bun:test";
import { makeProvider, makeVfs } from "./__test-helpers.js";
import { handleGetFileSchema, handleSummarizeFile } from "./ai-native.js";

const root = {
	scheme: "mem" as const,
	bucket: "test",
	prefix: "",
	uri: "mem://test",
};

function ctxWith(content: string | Buffer) {
	const buf = typeof content === "string" ? Buffer.from(content) : content;
	const getObject = mock(
		async (
			_r: typeof root,
			_key: string,
			range?: { startByte: number; endByte?: number },
		) => {
			if (!range) return buf;
			return buf.subarray(
				range.startByte,
				range.endByte !== undefined ? range.endByte + 1 : undefined,
			);
		},
	);
	const provider = makeProvider({
		getObject,
		headObject: mock(async (_r, key) => ({
			key,
			size: buf.length,
			lastModified: new Date(),
			contentType: "text/plain",
		})),
	});
	const vfs = makeVfs(provider);
	return { vfs, roots: [root], provider };
}

describe("handleGetFileSchema", () => {
	test("detects CSV schema with column types", async () => {
		const csv =
			"id,name,active,created\n1,Alice,true,2024-01-01\n2,Bob,false,2024-02-15\n";
		const ctx = ctxWith(csv);
		const result = await handleGetFileSchema(
			{ path: "mem://test/data.csv" },
			ctx,
		);

		const schema = JSON.parse(result.content[0].text);
		expect(schema.format).toBe("csv");
		expect(schema.columnCount).toBe(4);
		expect(schema.rowCount).toBe(2);
		expect(schema.columns[0].name).toBe("id");
		expect(schema.columns[0].inferredType).toBe("integer");
		expect(schema.columns[1].name).toBe("name");
		expect(schema.columns[1].inferredType).toBe("string");
		expect(schema.columns[2].name).toBe("active");
		expect(schema.columns[2].inferredType).toBe("boolean");
		expect(schema.columns[3].name).toBe("created");
		expect(schema.columns[3].inferredType).toBe("date");
	});

	test("detects CSV with empty content", async () => {
		const ctx = ctxWith("");
		const result = await handleGetFileSchema(
			{ path: "mem://test/empty.csv" },
			ctx,
		);
		const schema = JSON.parse(result.content[0].text);
		expect(schema.format).toBe("csv");
		expect(schema.columnCount).toBe(0);
	});

	test("detects JSON object schema", async () => {
		const json = '{"name": "Alice", "age": 30, "tags": ["admin"]}';
		const ctx = ctxWith(json);
		const result = await handleGetFileSchema(
			{ path: "mem://test/data.json" },
			ctx,
		);

		const schema = JSON.parse(result.content[0].text);
		expect(schema.format).toBe("json");
		expect(schema.rootType).toBe("object");
		expect(schema.keys).toContain("name");
		expect(schema.keys).toContain("age");
		expect(schema.shape.name).toBe("string");
		expect(schema.shape.age).toBe("number");
		expect(schema.shape.tags).toBe("array");
	});

	test("detects JSON array schema", async () => {
		const json = '[{"id": 1, "name": "Alice"}, {"id": 2, "name": "Bob"}]';
		const ctx = ctxWith(json);
		const result = await handleGetFileSchema(
			{ path: "mem://test/list.json" },
			ctx,
		);

		const schema = JSON.parse(result.content[0].text);
		expect(schema.format).toBe("json");
		expect(schema.rootType).toBe("array");
		expect(schema.elementCount).toBe(2);
		expect(schema.shape.id).toBe("number");
		expect(schema.shape.name).toBe("string");
	});

	test("handles invalid JSON gracefully", async () => {
		const ctx = ctxWith("{invalid json}");
		const result = await handleGetFileSchema(
			{ path: "mem://test/bad.json" },
			ctx,
		);
		const schema = JSON.parse(result.content[0].text);
		expect(schema.format).toBe("json");
		expect(schema.error).toBe("Invalid JSON");
	});

	test("handles plain text files", async () => {
		const ctx = ctxWith("line1\nline2\nline3\n");
		const result = await handleGetFileSchema(
			{ path: "mem://test/notes.txt" },
			ctx,
		);
		const schema = JSON.parse(result.content[0].text);
		expect(schema.format).toBe("text");
		expect(schema.lineCount).toBe(4); // includes trailing newline empty
	});

	test("short-circuits stat.size === 0 without calling getObject", async () => {
		const ctx = ctxWith("");
		const res = await handleGetFileSchema(
			{ path: "mem://test/zero.json" },
			ctx,
		);
		const schema = JSON.parse(res.content[0].text);
		expect(schema).toMatchObject({
			format: "json",
			size: 0,
			empty: true,
			truncated: false,
			sampledBytes: 0,
			totalBytes: 0,
		});
		expect(ctx.provider.getObject).not.toHaveBeenCalled();
	});

	test("parses .tsv with tab delimiter and .jsonl line-by-line", async () => {
		const tsvCtx = ctxWith("id\tname\n1\tAlice\n2\tBob\n");
		const tsvRes = await handleGetFileSchema(
			{ path: "mem://test/data.tsv" },
			tsvCtx,
		);
		const tsv = JSON.parse(tsvRes.content[0].text);
		expect(tsv.format).toBe("tsv");
		expect(tsv.columnCount).toBe(2);
		expect(tsv.columns[1].name).toBe("name");
		expect(tsv.rowCount).toBe(2);

		const jsonlCtx = ctxWith(
			'{"id":1,"name":"a"}\n{"id":2,"name":"b","extra":true}\n',
		);
		const jsonlRes = await handleGetFileSchema(
			{ path: "mem://test/events.jsonl" },
			jsonlCtx,
		);
		const jsonl = JSON.parse(jsonlRes.content[0].text);
		expect(jsonl.format).toBe("jsonl");
		expect(jsonl.sampledRecords).toBe(2);
		expect(jsonl.recordCount).toBe(2);
		expect(jsonl.keys).toEqual(["id", "name", "extra"]);
	});

	test("handles >64 KB JSON, oversized JSONL first line, and >64 KB CSV with UTF-8 boundary slicing", async () => {
		// > 64 KB JSON returns truncated summary instead of false Invalid JSON
		const bigJson = `${JSON.stringify({ big: "x".repeat(70_000) })}`;
		const jsonCtx = ctxWith(bigJson);
		const jsonRes = await handleGetFileSchema(
			{ path: "mem://test/huge.json" },
			jsonCtx,
		);
		const jsonSchema = JSON.parse(jsonRes.content[0].text);
		expect(jsonSchema).toEqual({
			format: "json",
			truncated: true,
			sampledBytes: 65_536,
			totalBytes: Buffer.byteLength(bigJson),
		});
		expect(jsonCtx.provider.getObject).toHaveBeenCalledWith(root, "huge.json", {
			startByte: 0,
			endByte: 65_535,
		});

		// Oversized single JSONL line (>64 KB)
		const bigJsonl = JSON.stringify({ data: "y".repeat(70_000) });
		const jsonlCtx = ctxWith(bigJsonl);
		const jsonlRes = await handleGetFileSchema(
			{ path: "mem://test/single.jsonl" },
			jsonlCtx,
		);
		const jsonlSchema = JSON.parse(jsonlRes.content[0].text);
		expect(jsonlSchema.note).toContain("exceeds 64 KB sample limit");

		// >64 KB CSV trims partial final line and omits total rowCount
		const rows = [
			"id,val",
			...Array.from({ length: 5000 }, (_, i) => `${i},row-${i}-é`),
		].join("\n");
		const csvCtx = ctxWith(rows);
		const csvRes = await handleGetFileSchema(
			{ path: "mem://test/big.csv" },
			csvCtx,
		);
		const csvSchema = JSON.parse(csvRes.content[0].text);
		expect(csvSchema.truncated).toBe(true);
		expect(csvSchema.rowCount).toBeUndefined();
		expect(csvSchema.sampledRowCount).toBeGreaterThan(100);
	});
});

describe("handleSummarizeFile", () => {
	test("returns summary with head lines", async () => {
		const content = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join(
			"\n",
		);
		const ctx = ctxWith(content);
		const result = await handleSummarizeFile(
			{ path: "mem://test/big.txt" },
			ctx,
		);

		const summary = JSON.parse(result.content[0].text);
		expect(summary.lineCount).toBe(50);
		expect(summary.head).toContain("line 1");
		expect(summary.head).toContain("line 20");
		expect(summary.head).not.toContain("line 21");
		expect(summary.tail).toContain("line 50");
		expect(summary.truncated).toBe(true);
	});

	test("custom max_lines", async () => {
		const content = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join(
			"\n",
		);
		const ctx = ctxWith(content);
		const result = await handleSummarizeFile(
			{ path: "mem://test/big.txt", max_lines: 5 },
			ctx,
		);

		const summary = JSON.parse(result.content[0].text);
		expect(summary.head).toContain("line 5");
		expect(summary.head).not.toContain("line 6");
	});

	test("short file — no tail section", async () => {
		const content = "line1\nline2\nline3";
		const ctx = ctxWith(content);
		const result = await handleSummarizeFile(
			{ path: "mem://test/short.txt" },
			ctx,
		);

		const summary = JSON.parse(result.content[0].text);
		expect(summary.lineCount).toBe(3);
		expect(summary.tail).toBeUndefined();
		expect(summary.truncated).toBe(false);
	});

	test("includes size and content type", async () => {
		const content = "hello world";
		const ctx = ctxWith(content);
		const result = await handleSummarizeFile(
			{ path: "mem://test/hello.txt" },
			ctx,
		);

		const summary = JSON.parse(result.content[0].text);
		expect(summary.size).toBe(Buffer.byteLength(content));
		expect(summary.contentType).toBe("text/plain");
	});

	test("short-circuits stat.size === 0 without calling getObject", async () => {
		const ctx = ctxWith("");
		const result = await handleSummarizeFile(
			{ path: "mem://test/empty.txt" },
			ctx,
		);
		const summary = JSON.parse(result.content[0].text);
		expect(summary).toMatchObject({
			size: 0,
			empty: true,
			truncated: false,
			sampledBytes: 0,
			totalBytes: 0,
		});
		expect(ctx.provider.getObject).not.toHaveBeenCalled();
	});

	test("uses bounded head + tail range reads for >64 KB files and reports sampledLineCount", async () => {
		const lines = Array.from(
			{ length: 3000 },
			(_, i) => `line-${String(i + 1).padStart(4, "0")}-éé-${"a".repeat(30)}`,
		);
		const content = lines.join("\n");
		const ctx = ctxWith(content);
		const result = await handleSummarizeFile(
			{ path: "mem://test/large.txt", max_lines: 3 },
			ctx,
		);

		expect(ctx.provider.getObject).toHaveBeenCalledTimes(2);
		expect(ctx.provider.getObject).toHaveBeenCalledWith(root, "large.txt", {
			startByte: 0,
			endByte: 65_535,
		});
		const totalBytes = Buffer.byteLength(content);
		expect(ctx.provider.getObject).toHaveBeenCalledWith(root, "large.txt", {
			startByte: totalBytes - 65_536,
			endByte: totalBytes - 1,
		});

		const summary = JSON.parse(result.content[0].text);
		expect(summary.truncated).toBe(true);
		expect(summary.lineCount).toBeUndefined();
		expect(summary.sampledLineCount).toBeGreaterThan(0);
		expect(summary.totalBytes).toBe(totalBytes);
		expect(summary.head).toContain("line-0001");
		expect(summary.tail).toContain("line-3000");
		expect(summary.head).not.toContain("\uFFFD");
		expect(summary.tail).not.toContain("\uFFFD");
	});
});
