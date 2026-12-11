// src/tools/patch.ts
// Macro tool: patch_file — apply unified diffs or line-range replacements atomically.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveToolPath } from "../path-utils.js";
import { err, ok, type TextToolResult, type ToolContext } from "./types.js";

type Ctx = Pick<ToolContext, "vfs" | "roots">;
type ToolResult = TextToolResult;

// ── Unified diff parser ───────────────────────────────────────────────────

interface Hunk {
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	lines: string[];
}

export function parseUnifiedDiff(patch: string): Hunk[] {
	const hunks: Hunk[] = [];
	const lines = patch.split("\n");
	let i = 0;

	while (i < lines.length) {
		const line = lines[i]!;

		// Skip file header lines (---, +++, diff, index)
		if (
			line.startsWith("---") ||
			line.startsWith("+++") ||
			line.startsWith("diff") ||
			line.startsWith("index")
		) {
			i++;
			continue;
		}

		// Parse hunk header
		const hunkMatch = line.match(
			/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/,
		);
		if (hunkMatch) {
			const oldStart = Number.parseInt(hunkMatch[1]!, 10);
			const oldCount =
				hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
			const newStart = Number.parseInt(hunkMatch[3]!, 10);
			const newCount =
				hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
			i++;

			const hunkLines: string[] = [];
			let oldSeen = 0;
			let newSeen = 0;
			while (i < lines.length && !lines[i]!.startsWith("@@")) {
				const l = lines[i]!;
				if (l.startsWith(" ")) {
					hunkLines.push(l);
					oldSeen++;
					newSeen++;
					i++;
				} else if (l.startsWith("-")) {
					hunkLines.push(l);
					oldSeen++;
					i++;
				} else if (l.startsWith("+")) {
					hunkLines.push(l);
					newSeen++;
					i++;
				} else if (l === "" && oldSeen < oldCount && newSeen < newCount) {
					hunkLines.push(l);
					oldSeen++;
					newSeen++;
					i++;
				} else {
					break;
				}
			}

			hunks.push({
				oldStart,
				oldCount,
				newStart,
				newCount,
				lines: hunkLines,
			});
			continue;
		}

		i++;
	}

	return hunks;
}

export function applyUnifiedDiff(content: string, hunks: Hunk[]): string {
	let result = content.split("\n");
	let offset = 0;

	// Hunks must be applied sequentially, verifying context/removal lines and adjusting offset
	for (const hunk of hunks) {
		if (hunk.oldStart === 0) {
			if (hunk.oldCount !== 0 || !(result.length === 1 && result[0] === "")) {
				throw new Error(
					"Patch hunk out of bounds: @@ -0,0 ... @@ requires an empty file",
				);
			}
			const additions: string[] = [];
			for (const line of hunk.lines) {
				if (!line.startsWith("+")) {
					throw new Error(
						`Invalid line in empty-file patch hunk: ${JSON.stringify(line)}`,
					);
				}
				additions.push(line.slice(1));
			}
			result = additions;
			offset += additions.length;
			continue;
		}

		const startIdx = hunk.oldStart - 1 + offset;
		if (startIdx < 0 || startIdx > result.length) {
			throw new Error(
				`Patch hunk out of bounds: line ${hunk.oldStart} exceeds file length (${result.length})`,
			);
		}

		let consumed = 0;
		const replacement: string[] = [];
		for (const line of hunk.lines) {
			if (line.startsWith("+")) {
				replacement.push(line.slice(1));
			} else if (line.startsWith("-")) {
				const expected = line.slice(1);
				if (startIdx + consumed >= result.length) {
					throw new Error(
						`Patch removal out of bounds at line ${startIdx + consumed + 1}`,
					);
				}
				if (result[startIdx + consumed] !== expected) {
					throw new Error(
						`Patch mismatch at line ${startIdx + consumed + 1}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(result[startIdx + consumed])}`,
					);
				}
				consumed++;
			} else if (line.startsWith(" ") || line === "") {
				const expected = line.startsWith(" ") ? line.slice(1) : "";
				if (startIdx + consumed >= result.length) {
					throw new Error(
						`Patch context out of bounds at line ${startIdx + consumed + 1}`,
					);
				}
				if (result[startIdx + consumed] !== expected) {
					throw new Error(
						`Patch context mismatch at line ${startIdx + consumed + 1}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(result[startIdx + consumed])}`,
					);
				}
				replacement.push(expected);
				consumed++;
			}
		}

		result.splice(startIdx, consumed, ...replacement);
		offset += replacement.length - consumed;
	}

	return result.join("\n");
}

// ── Line-replace parser ───────────────────────────────────────────────────

interface LineReplacement {
	startLine: number;
	endLine: number;
	replacement: string;
}

export function parseLineReplace(patch: string): LineReplacement[] {
	const blocks: LineReplacement[] = [];
	const lines = patch.split("\n");
	let i = 0;

	while (i < lines.length) {
		const line = lines[i]!.trim();
		// Format: startLine:endLine
		const match = line.match(/^(\d+):(\d+)$/);
		if (match) {
			const startLine = Number.parseInt(match[1]!, 10);
			const endLine = Number.parseInt(match[2]!, 10);
			i++;

			// Collect replacement lines until next block header or end
			const replacementLines: string[] = [];
			while (i < lines.length) {
				const nextLine = lines[i]!;
				if (/^\d+:\d+$/.test(nextLine.trim())) break;
				replacementLines.push(nextLine);
				i++;
			}

			// Remove trailing empty line if patch ends with newline
			if (
				replacementLines.length > 0 &&
				replacementLines[replacementLines.length - 1] === ""
			) {
				replacementLines.pop();
			}

			blocks.push({
				startLine,
				endLine,
				replacement: replacementLines.join("\n"),
			});
		} else {
			i++;
		}
	}

	return blocks;
}

export function applyLineReplace(
	content: string,
	replacements: LineReplacement[],
): string {
	const lines = content.split("\n");

	// Validate bounds and non-overlapping ranges before mutating
	const ascending = [...replacements].sort((a, b) => a.startLine - b.startLine);
	for (let i = 0; i < ascending.length; i++) {
		const r = ascending[i]!;
		if (
			r.startLine < 1 ||
			r.endLine < r.startLine ||
			r.endLine > lines.length
		) {
			throw new Error(
				`Line replace range ${r.startLine}:${r.endLine} is out of bounds (1..${lines.length})`,
			);
		}
		if (i > 0 && ascending[i - 1]!.endLine >= r.startLine) {
			throw new Error(
				`Overlapping line replace ranges: ${ascending[i - 1]!.startLine}:${ascending[i - 1]!.endLine} and ${r.startLine}:${r.endLine}`,
			);
		}
	}

	// Apply in reverse order to preserve line indices
	const sorted = [...replacements].sort((a, b) => b.startLine - a.startLine);
	for (const { startLine, endLine, replacement } of sorted) {
		const idx = startLine - 1; // 1-indexed → 0-indexed
		const count = endLine - startLine + 1;
		const newLines = replacement.split("\n");
		lines.splice(idx, count, ...newLines);
	}

	return lines.join("\n");
}

// ── Tool handler ──────────────────────────────────────────────────────────

function formatUnifiedPreview(hunks: Hunk[]): {
	added: number;
	removed: number;
	preview: string;
} {
	let added = 0;
	let removed = 0;
	const previewLines: string[] = [];
	for (const hunk of hunks) {
		previewLines.push(
			`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`,
		);
		for (const line of hunk.lines) {
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
			previewLines.push(line);
		}
	}
	return { added, removed, preview: previewLines.join("\n") };
}

function formatLineReplacePreview(
	original: string,
	replacements: LineReplacement[],
): { added: number; removed: number; preview: string } {
	const origLines = original.split("\n");
	let added = 0;
	let removed = 0;
	const previewLines: string[] = [];
	const ascending = [...replacements].sort((a, b) => a.startLine - b.startLine);
	for (const r of ascending) {
		previewLines.push(`@@ ${r.startLine}:${r.endLine} @@`);
		for (let ln = r.startLine; ln <= r.endLine; ln++) {
			previewLines.push(`-${origLines[ln - 1] ?? ""}`);
			removed++;
		}
		for (const repLine of r.replacement.split("\n")) {
			previewLines.push(`+${repLine}`);
			added++;
		}
	}
	return { added, removed, preview: previewLines.join("\n") };
}

export async function handlePatchFile(
	args: {
		path: string;
		patch: string;
		format?: "unified" | "line_replace" | undefined;
		dryRun?: boolean | undefined;
		expected_etag?: string | undefined;
	},
	ctx: Ctx,
): Promise<ToolResult> {
	try {
		const { root, key } = resolveToolPath(ctx.roots, args.path);
		const buffer = await ctx.vfs.get(root, key);
		const original = buffer.toString("utf8");
		const format = args.format ?? "unified";

		// Optimistic concurrency check (fail closed if ETag is unavailable)
		if (args.expected_etag) {
			const stat = await ctx.vfs.stat(root, key);
			if (stat.etag === undefined) {
				return err(
					`expected_etag requires an object ETag, but none is available for ${args.path}. ` +
						`Call get_file_info to inspect ETag availability or omit expected_etag to overwrite unconditionally.`,
				);
			}
			if (stat.etag !== args.expected_etag) {
				return err(
					`Conflict: file has been modified since last read. ` +
						`Expected etag: ${args.expected_etag}, current etag: ${stat.etag}. ` +
						`Re-read the file and retry.`,
				);
			}
		}

		let result: string;
		let dryRunSummary: { added: number; removed: number; preview: string };
		if (format === "unified") {
			const hunks = parseUnifiedDiff(args.patch);
			if (hunks.length === 0) {
				return err("No valid hunks found in unified diff");
			}
			result = applyUnifiedDiff(original, hunks);
			dryRunSummary = formatUnifiedPreview(hunks);
		} else {
			const replacements = parseLineReplace(args.patch);
			if (replacements.length === 0) {
				return err("No valid line replacement blocks found");
			}
			result = applyLineReplace(original, replacements);
			dryRunSummary = formatLineReplacePreview(original, replacements);
		}

		if (args.dryRun) {
			return ok(
				`[DRY RUN] Would patch ${args.path} (+${dryRunSummary.added}/-${dryRunSummary.removed} lines; no changes written).\n\n${dryRunSummary.preview}`,
			);
		}

		const originalLineCount = original.split("\n").length;
		const resultLineCount = result.split("\n").length;
		const lineDiff = resultLineCount - originalLineCount;
		const sign = lineDiff >= 0 ? "+" : "";

		await ctx.vfs.put(root, key, Buffer.from(result, "utf8"));
		const newStat = await ctx.vfs.stat(root, key);
		const etagInfo = newStat.etag ? ` (etag: ${newStat.etag})` : "";

		return ok(
			`Successfully patched ${args.path}: ${originalLineCount} → ${resultLineCount} lines (${sign}${lineDiff})${etagInfo}`,
		);
	} catch (e) {
		return err((e as Error).message);
	}
}

// ── Registration ──────────────────────────────────────────────────────────

export function registerPatchTools(server: McpServer, ctx: Ctx): void {
	server.registerTool(
		"patch_file",
		{
			description:
				"Apply a patch to a file atomically. Supports unified diff format " +
				"(standard @@ hunks) and line_replace format (startLine:endLine followed by replacement). " +
				"Combines read + transform + write in a single tool call. " +
				"Optionally pass expected_etag for concurrency safety.",
			inputSchema: z.object({
				path: z.string().describe("Path to the file to patch"),
				patch: z
					.string()
					.describe("The patch content (unified diff or line replacements)"),
				format: z
					.enum(["unified", "line_replace"])
					.optional()
					.describe('Patch format (default: "unified")'),
				dryRun: z
					.boolean()
					.optional()
					.describe("Preview patch without writing changes"),
				expected_etag: z
					.string()
					.optional()
					.describe(
						"If provided, the patch is rejected when the current file etag does not match",
					),
			}),
		},
		async (args) => handlePatchFile(args, ctx),
	);
}
