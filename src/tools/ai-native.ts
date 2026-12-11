// src/tools/ai-native.ts
// AI-native tools: get_file_schema and summarize_file.
// Reduce LLM cognitive load by extracting structural metadata server-side.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveToolPath } from "../path-utils.js";
import { err, ok, type TextToolResult, type ToolContext } from "./types.js";

type Ctx = Pick<ToolContext, "vfs" | "roots">;

const SAMPLE_LIMIT_BYTES = 65_536; // 64 KB per boundary read

// ── UTF-8 boundary helpers ────────────────────────────────────────────────

/** Drop incomplete trailing multi-byte UTF-8 sequence when slicing a head buffer. */
function trimTrailingUtf8(buf: Buffer): Buffer {
	if (buf.length === 0) return buf;
	const minStart = Math.max(0, buf.length - 4);
	for (let i = buf.length - 1; i >= minStart; i--) {
		const b = buf[i]!;
		if ((b & 0x80) === 0) {
			// Trailing ASCII byte — boundary is already clean
			return buf;
		}
		if ((b & 0xc0) !== 0x80) {
			// Found leading byte of last UTF-8 character
			let expectedLen = 1;
			if ((b & 0xe0) === 0xc0) expectedLen = 2;
			else if ((b & 0xf0) === 0xe0) expectedLen = 3;
			else if ((b & 0xf8) === 0xf0) expectedLen = 4;
			else return buf.subarray(0, i);

			return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
		}
	}
	return buf;
}

/** Skip leading UTF-8 continuation bytes (0x80-0xBF) when slicing a tail buffer. */
function trimLeadingUtf8(buf: Buffer): Buffer {
	let start = 0;
	while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
		start++;
	}
	return start === 0 ? buf : buf.subarray(start);
}

// ── CSV / TSV schema detection ────────────────────────────────────────────

function inferCsvType(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "") return "string";
	if (trimmed === "true" || trimmed === "false") return "boolean";
	if (/^-?\d+$/.test(trimmed)) return "integer";
	if (/^-?\d+\.\d+$/.test(trimmed)) return "number";
	if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return "date";
	return "string";
}

function parseCsvLine(line: string, delimiter = ","): string[] {
	const fields: string[] = [];
	let current = "";
	let inQuotes = false;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (i + 1 < line.length && line[i + 1] === '"') {
					current += '"';
					i++; // skip escaped quote
				} else {
					inQuotes = false;
				}
			} else {
				current += ch;
			}
		} else if (ch === '"') {
			inQuotes = true;
		} else if (ch === delimiter) {
			fields.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	fields.push(current);
	return fields;
}

interface DelimitedSchema {
	format: "csv" | "tsv";
	columns: Array<{ name: string; inferredType: string; sample: string }>;
	columnCount: number;
	rowCount?: number;
	sampledRowCount: number;
	truncated: boolean;
	sampledBytes: number;
	totalBytes: number;
}

function detectDelimitedSchema(
	text: string,
	format: "csv" | "tsv",
	truncated: boolean,
	sampledBytes: number,
	totalBytes: number,
): DelimitedSchema {
	const delimiter = format === "tsv" ? "\t" : ",";
	const lines = text.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length === 0) {
		return {
			format,
			columns: [],
			columnCount: 0,
			...(!truncated && { rowCount: 0 }),
			sampledRowCount: 0,
			truncated,
			sampledBytes,
			totalBytes,
		};
	}

	const headers = parseCsvLine(lines[0]!, delimiter);
	const sampleRows = lines.slice(1, 6).map((l) => parseCsvLine(l, delimiter));
	const dataRowCount = lines.length - 1;

	const columns = headers.map((name, i) => {
		const sampleValues = sampleRows
			.map((row) => row[i] ?? "")
			.filter((v) => v.trim().length > 0);
		const types = sampleValues.map(inferCsvType);
		const dominantType =
			types.length > 0
				? types.reduce((a, b) =>
						types.filter((t) => t === a).length >=
						types.filter((t) => t === b).length
							? a
							: b,
					)
				: "string";
		return {
			name: name.trim(),
			inferredType: dominantType,
			sample: sampleValues[0] ?? "",
		};
	});

	return {
		format,
		columns,
		columnCount: headers.length,
		...(!truncated && { rowCount: dataRowCount }),
		sampledRowCount: dataRowCount,
		truncated,
		sampledBytes,
		totalBytes,
	};
}

// ── JSON / JSONL schema detection ─────────────────────────────────────────

interface JsonSchema {
	format: "json";
	rootType: "object" | "array" | "primitive";
	keys?: string[];
	elementCount?: number;
	shape?: Record<string, string>;
}

function detectJsonSchema(text: string): JsonSchema {
	const parsed = JSON.parse(text);

	if (Array.isArray(parsed)) {
		const schema: JsonSchema = {
			format: "json",
			rootType: "array",
			elementCount: parsed.length,
		};
		if (parsed.length > 0 && typeof parsed[0] === "object" && parsed[0]) {
			schema.shape = {};
			for (const [k, v] of Object.entries(parsed[0])) {
				schema.shape[k] = Array.isArray(v) ? "array" : typeof v;
			}
		}
		return schema;
	}

	if (typeof parsed === "object" && parsed !== null) {
		const shape: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed)) {
			shape[k] = Array.isArray(v) ? "array" : typeof v;
		}
		return {
			format: "json",
			rootType: "object",
			keys: Object.keys(parsed),
			shape,
		};
	}

	return { format: "json", rootType: "primitive" };
}

function detectJsonlSchema(
	text: string,
	truncated: boolean,
	sampledBytes: number,
	totalBytes: number,
	size: number,
): Record<string, unknown> {
	const lines = text.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length === 0) {
		return {
			format: "jsonl",
			sampledRecords: 0,
			...(!truncated && { recordCount: 0 }),
			keys: [],
			shape: {},
			truncated,
			sampledBytes,
			totalBytes,
		};
	}

	const shape: Record<string, string> = {};
	const keySet = new Set<string>();
	let sampledRecords = 0;

	for (const line of lines.slice(0, 20)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			if (sampledRecords === 0) {
				return {
					format: "jsonl",
					error: "Invalid JSONL",
					size,
					truncated,
					sampledBytes,
					totalBytes,
				};
			}
			break;
		}
		sampledRecords++;
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			!Array.isArray(parsed)
		) {
			for (const [k, v] of Object.entries(parsed)) {
				keySet.add(k);
				shape[k] = Array.isArray(v) ? "array" : typeof v;
			}
		}
	}

	return {
		format: "jsonl",
		sampledRecords,
		...(!truncated && { recordCount: lines.length }),
		keys: [...keySet],
		shape,
		truncated,
		sampledBytes,
		totalBytes,
	};
}

// ── Tool handlers ─────────────────────────────────────────────────────────

export async function handleGetFileSchema(
	args: { path: string },
	ctx: Ctx,
): Promise<TextToolResult> {
	try {
		const { root, key } = resolveToolPath(ctx.roots, args.path);
		const stat = await ctx.vfs.stat(root, key);
		const ext = key.split(".").pop()?.toLowerCase() ?? "";
		const format =
			ext === "csv" || ext === "tsv" || ext === "json" || ext === "jsonl"
				? ext
				: "text";

		if (stat.size === 0) {
			return ok(
				JSON.stringify(
					{
						format,
						size: 0,
						empty: true,
						truncated: false,
						sampledBytes: 0,
						totalBytes: 0,
						...((format === "csv" || format === "tsv") && {
							columns: [],
							columnCount: 0,
							rowCount: 0,
							sampledRowCount: 0,
						}),
						...(format === "text" && {
							lineCount: 0,
							contentType: stat.contentType ?? "text/plain",
						}),
					},
					null,
					2,
				),
			);
		}

		const byteTruncated = stat.size > SAMPLE_LIMIT_BYTES;
		const buffer = await ctx.vfs.get(
			root,
			key,
			byteTruncated
				? { startByte: 0, endByte: SAMPLE_LIMIT_BYTES - 1 }
				: undefined,
		);
		const sampledBytes = buffer.length;
		const totalBytes = stat.size;
		let text = (byteTruncated ? trimTrailingUtf8(buffer) : buffer).toString(
			"utf8",
		);

		if (format === "csv" || format === "tsv") {
			if (byteTruncated) {
				const lastNl = text.lastIndexOf("\n");
				if (lastNl >= 0) text = text.slice(0, lastNl);
			}
			const schema = detectDelimitedSchema(
				text,
				format,
				byteTruncated,
				sampledBytes,
				totalBytes,
			);
			return ok(JSON.stringify(schema, null, 2));
		}

		if (format === "jsonl") {
			if (byteTruncated) {
				const lastNl = text.lastIndexOf("\n");
				if (lastNl === -1) {
					return ok(
						JSON.stringify(
							{
								format: "jsonl",
								truncated: true,
								sampledBytes,
								totalBytes,
								note: "First JSONL record exceeds 64 KB sample limit",
							},
							null,
							2,
						),
					);
				}
				text = text.slice(0, lastNl);
			}
			return ok(
				JSON.stringify(
					detectJsonlSchema(
						text,
						byteTruncated,
						sampledBytes,
						totalBytes,
						stat.size,
					),
					null,
					2,
				),
			);
		}

		if (format === "json") {
			if (byteTruncated) {
				return ok(
					JSON.stringify(
						{
							format: "json",
							truncated: true,
							sampledBytes,
							totalBytes,
						},
						null,
						2,
					),
				);
			}
			try {
				const schema = detectJsonSchema(text);
				return ok(
					JSON.stringify(
						{ ...schema, truncated: false, sampledBytes, totalBytes },
						null,
						2,
					),
				);
			} catch {
				return ok(
					JSON.stringify(
						{
							format: "json",
							error: "Invalid JSON",
							size: stat.size,
							truncated: false,
							sampledBytes,
							totalBytes,
						},
						null,
						2,
					),
				);
			}
		}

		// Generic text file
		if (byteTruncated) {
			const lastNl = text.lastIndexOf("\n");
			if (lastNl >= 0) text = text.slice(0, lastNl);
			const sampledLines = text.split("\n");
			return ok(
				JSON.stringify(
					{
						format: "text",
						sampledLineCount: sampledLines.length,
						size: stat.size,
						contentType: stat.contentType ?? "text/plain",
						truncated: true,
						sampledBytes,
						totalBytes,
					},
					null,
					2,
				),
			);
		}

		const lines = text.split("\n");
		return ok(
			JSON.stringify(
				{
					format: "text",
					lineCount: lines.length,
					size: stat.size,
					contentType: stat.contentType ?? "text/plain",
					truncated: false,
					sampledBytes,
					totalBytes,
				},
				null,
				2,
			),
		);
	} catch (e) {
		return err((e as Error).message);
	}
}

export async function handleSummarizeFile(
	args: { path: string; max_lines?: number | undefined },
	ctx: Ctx,
): Promise<TextToolResult> {
	try {
		const { root, key } = resolveToolPath(ctx.roots, args.path);
		const stat = await ctx.vfs.stat(root, key);
		const ext = key.split(".").pop()?.toLowerCase() ?? "";
		const maxLines = args.max_lines ?? 20;

		if (stat.size === 0) {
			return ok(
				JSON.stringify(
					{
						path: args.path,
						size: 0,
						empty: true,
						lineCount: 0,
						extension: ext || undefined,
						contentType: stat.contentType ?? "text/plain",
						head: "",
						truncated: false,
						sampledBytes: 0,
						totalBytes: 0,
					},
					null,
					2,
				),
			);
		}

		if (stat.size > SAMPLE_LIMIT_BYTES) {
			const [headBuf, tailBuf] = await Promise.all([
				ctx.vfs.get(root, key, {
					startByte: 0,
					endByte: SAMPLE_LIMIT_BYTES - 1,
				}),
				ctx.vfs.get(root, key, {
					startByte: Math.max(0, stat.size - SAMPLE_LIMIT_BYTES),
					endByte: stat.size - 1,
				}),
			]);

			let headText = trimTrailingUtf8(headBuf).toString("utf8");
			const lastNl = headText.lastIndexOf("\n");
			if (lastNl >= 0) headText = headText.slice(0, lastNl);

			let tailText = trimLeadingUtf8(tailBuf).toString("utf8");
			const firstNl = tailText.indexOf("\n");
			if (firstNl >= 0) tailText = tailText.slice(firstNl + 1);

			const headAllLines = headText.split("\n");
			const tailAllLines = tailText.split("\n");

			return ok(
				JSON.stringify(
					{
						path: args.path,
						size: stat.size,
						sampledLineCount: headAllLines.length + tailAllLines.length,
						extension: ext || undefined,
						contentType: stat.contentType ?? "text/plain",
						head: headAllLines.slice(0, maxLines).join("\n"),
						tail: tailAllLines.slice(-5).join("\n"),
						truncated: true,
						sampledBytes: headBuf.length + tailBuf.length,
						totalBytes: stat.size,
					},
					null,
					2,
				),
			);
		}

		const buffer = await ctx.vfs.get(root, key);
		const text = buffer.toString("utf8");
		const lines = text.split("\n");

		const headLines = lines.slice(0, maxLines);
		const tailLines = lines.length > maxLines + 5 ? lines.slice(-5) : undefined;

		const summary: Record<string, unknown> = {
			path: args.path,
			size: stat.size,
			lineCount: lines.length,
			extension: ext || undefined,
			contentType: stat.contentType ?? "text/plain",
			head: headLines.join("\n"),
			truncated: tailLines !== undefined,
			sampledBytes: buffer.length,
			totalBytes: stat.size,
		};

		if (tailLines) {
			summary.tail = tailLines.join("\n");
		}

		return ok(JSON.stringify(summary, null, 2));
	} catch (e) {
		return err((e as Error).message);
	}
}

// ── Registration ──────────────────────────────────────────────────────────

export function registerAiNativeTools(server: McpServer, ctx: Ctx): void {
	server.registerTool(
		"get_file_schema",
		{
			description:
				"Extract structural schema from a file without returning its full contents. " +
				"For CSV: returns column names, inferred types, sample values, and row count. " +
				"For JSON: returns root type, keys, element count, and value shapes. " +
				"For other text: returns line count and size. " +
				"Use this before reading a file to understand its structure.",
			inputSchema: z.object({
				path: z.string().describe("Path to the file to analyze"),
			}),
		},
		async (args) => handleGetFileSchema(args, ctx),
	);

	server.registerTool(
		"summarize_file",
		{
			description:
				"Get a compact summary of a file: size, line count, content type, " +
				"first N lines (head), and last 5 lines (tail). " +
				"Use this to quickly understand a file without loading it entirely.",
			inputSchema: z.object({
				path: z.string().describe("Path to the file to summarize"),
				max_lines: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Maximum number of head lines to include (default: 20)"),
			}),
		},
		async (args) => handleSummarizeFile(args, ctx),
	);
}
