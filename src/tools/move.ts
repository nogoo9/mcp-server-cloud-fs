// src/tools/move.ts

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveToolPath } from "../path-utils.js";
import { err, ok, type TextToolResult, type ToolContext } from "./types.js";

type Ctx = Pick<ToolContext, "vfs" | "roots" | "enableDelete">;

export async function handleMoveFile(
	args: { source: string; destination: string },
	ctx: Ctx,
): Promise<TextToolResult> {
	try {
		const { root: srcRoot, key: srcKey } = resolveToolPath(
			ctx.roots,
			args.source,
		);
		const { root: dstRoot, key: dstKey } = resolveToolPath(
			ctx.roots,
			args.destination,
		);

		if (
			srcRoot.scheme === dstRoot.scheme &&
			srcRoot.bucket === dstRoot.bucket &&
			srcKey === dstKey
		) {
			await ctx.vfs.stat(srcRoot, srcKey);
			return ok("Source and destination are identical; no changes made");
		}

		// Copy then remove source
		await ctx.vfs.copy(srcRoot, srcKey, dstRoot, dstKey);
		await ctx.vfs.remove(srcRoot, srcKey);

		return ok(`Successfully moved ${args.source} to ${args.destination}`);
	} catch (e) {
		return err((e as Error).message);
	}
}

export function registerMoveTools(server: McpServer, ctx: Ctx): void {
	if (!ctx.enableDelete) return;
	server.registerTool(
		"move_file",
		{
			description:
				"Move a file from source to destination. Both paths must be within allowed roots.",
			inputSchema: z.object({ source: z.string(), destination: z.string() }),
		},
		async (args) => handleMoveFile(args, ctx),
	);
}
