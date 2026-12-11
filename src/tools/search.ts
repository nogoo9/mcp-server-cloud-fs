// src/tools/search.ts

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { minimatch } from "minimatch";
import { z } from "zod";
import { resolveToolPath } from "../path-utils.js";
import { err, ok, type TextToolResult, type ToolContext } from "./types.js";

type Ctx = Pick<ToolContext, "vfs" | "roots">;

export async function handleSearchFiles(
	args: {
		path: string;
		pattern: string;
		excludePatterns?: string[] | undefined;
	},
	ctx: Ctx,
): Promise<TextToolResult> {
	try {
		const { root, key } = resolveToolPath(ctx.roots, args.path);
		const prefix = key ? `${key}/` : "";
		const { objects } = await ctx.vfs.list(root, prefix);
		const exclude = args.excludePatterns ?? [];

		const matches = objects
			.map((o) => o.key)
			.filter((k) => minimatch(k, args.pattern, { dot: true }))
			.filter((k) => !exclude.some((p) => minimatch(k, p, { dot: true })));

		if (matches.length === 0) {
			return ok(`No matches found for pattern: ${args.pattern}`);
		}
		return ok(matches.join("\n"));
	} catch (e) {
		return err((e as Error).message);
	}
}

export function registerSearchTools(server: McpServer, ctx: Ctx): void {
	server.registerTool(
		"search_files",
		{
			description:
				"Search for files matching a glob pattern under a path. Supports excludePatterns.",
			inputSchema: z.object({
				path: z.string(),
				pattern: z.string(),
				excludePatterns: z.array(z.string()).optional(),
			}),
		},
		async (args) => handleSearchFiles(args, ctx),
	);
}
