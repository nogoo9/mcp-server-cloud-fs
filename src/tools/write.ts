// src/tools/write.ts

import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveToolPath } from "../path-utils.js";
import { err, ok, type TextToolResult, type ToolContext } from "./types.js";

type Ctx = Pick<ToolContext, "vfs" | "roots">;
type ToolResult = TextToolResult;

export async function handleWriteFile(
	args: { path: string; content: string },
	ctx: Ctx,
): Promise<ToolResult> {
	try {
		const { root, key } = resolveToolPath(ctx.roots, args.path);
		const buffer = Buffer.from(args.content, "utf8");
		await ctx.vfs.put(root, key, buffer);
		const stat = await ctx.vfs.stat(root, key).catch(() => undefined);
		const etag =
			stat?.etag ?? createHash("sha256").update(buffer).digest("hex");
		return ok(
			`Successfully wrote ${args.path} (${buffer.length} bytes, etag: ${etag})`,
		);
	} catch (e) {
		return err((e as Error).message);
	}
}

export async function handleEditFile(
	args: {
		path: string;
		edits: Array<{ oldText: string; newText: string }>;
		dryRun?: boolean | undefined;
		expected_etag?: string | undefined;
	},
	ctx: Ctx,
): Promise<ToolResult> {
	try {
		const { root, key } = resolveToolPath(ctx.roots, args.path);

		// Read via VFS (cache-first, then provider)
		const buffer = await ctx.vfs.get(root, key);
		const original = buffer.toString("utf8");
		let content = original;

		// Optimistic concurrency: check etag before editing (fail closed if ETag is unavailable)
		if (args.expected_etag) {
			const stat = await ctx.vfs.stat(root, key);
			if (stat.etag === undefined) {
				return err(
					`expected_etag requires an object ETag, but none is available for ${args.path}. ` +
						`Call get_file_info to inspect ETag availability or omit expected_etag to overwrite unconditionally.`,
				);
			}
			if (stat.etag !== args.expected_etag) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text:
								`Conflict: file has been modified since last read. ` +
								`Expected etag: ${args.expected_etag}, current etag: ${stat.etag}. ` +
								`Re-read the file and retry.`,
						},
					],
				};
			}
		}

		// Apply edits sequentially (callback avoids interpreting $&/$$/$1 tokens)
		for (const { oldText, newText } of args.edits) {
			if (!content.includes(oldText)) {
				throw new Error(
					`edit_file: oldText not found in ${args.path}: ${JSON.stringify(oldText.slice(0, 40))}`,
				);
			}
			content = content.replace(oldText, () => newText);
		}

		if (args.dryRun) {
			return ok(formatDiff(args.path, args.edits, original));
		}

		const newBuffer = Buffer.from(content, "utf8");
		await ctx.vfs.put(root, key, newBuffer);
		const newStat = await ctx.vfs.stat(root, key);
		const etagInfo = newStat.etag ? ` (etag: ${newStat.etag})` : "";
		return ok(`Successfully edited ${args.path}${etagInfo}`);
	} catch (e) {
		return err((e as Error).message);
	}
}

function formatDiff(
	path: string,
	edits: Array<{ oldText: string; newText: string }>,
	original: string,
): string {
	let out = `Dry run — edits to ${path}:\n\n`;
	for (let i = 0; i < edits.length; i++) {
		const { oldText, newText } = edits[i]!;
		const found = original.includes(oldText);
		out += `Edit ${i + 1}${found ? "" : " (NOT FOUND — would error)"}:\n`;
		for (const line of oldText.split("\n")) out += `- ${line}\n`;
		for (const line of newText.split("\n")) out += `+ ${line}\n`;
		out += "\n";
	}
	return out.trimEnd();
}

export function registerWriteTools(server: McpServer, ctx: Ctx): void {
	server.registerTool(
		"write_file",
		{
			description: "Write content to a file, creating it if it does not exist.",
			inputSchema: z.object({ path: z.string(), content: z.string() }),
		},
		async (args) => handleWriteFile(args, ctx),
	);

	server.registerTool(
		"edit_file",
		{
			description:
				"Apply text edits to a file. Each edit replaces oldText with newText. Use dryRun to preview. " +
				"Optionally pass expected_etag for optimistic concurrency control.",
			inputSchema: z.object({
				path: z.string(),
				edits: z.array(z.object({ oldText: z.string(), newText: z.string() })),
				dryRun: z.boolean().optional(),
				expected_etag: z
					.string()
					.optional()
					.describe(
						"If provided, the edit is rejected when the current file etag does not match (conflict detection)",
					),
			}),
		},
		async (args) => handleEditFile(args, ctx),
	);
}
