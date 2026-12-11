// src/tools/shell/commands/cd.ts

import { resolveShellPath } from "../resolve.js";
import type { ShellCommandHandler } from "../types.js";

/**
 * cd [path]
 *
 * Change the current working directory. Only meaningful in TUI mode.
 * `cd` with no args returns to root. `cd ..` goes up one level.
 * The target must be a valid directory (prefix) within the primary root.
 */
export const cd: ShellCommandHandler = async (args, ctx, _stdin) => {
	const target = args[0] ?? "";

	// cd with no args or "/" -> reset to root
	if (!target || target === "/") {
		ctx.cwd = "";
		return "";
	}

	// Clamp "cd .." when already at root
	if (target === ".." && !ctx.cwd) {
		ctx.cwd = "";
		return "";
	}

	const primaryRoot = ctx.roots[0]!;
	const resolved = resolveShellPath(ctx.roots, target, ctx.cwd);
	if (resolved.root.uri !== primaryRoot.uri) {
		throw new Error("cd: cannot switch outside primary root");
	}

	let relCwd: string;
	if (primaryRoot.prefix) {
		if (resolved.key === primaryRoot.prefix) {
			relCwd = "";
		} else if (resolved.key.startsWith(`${primaryRoot.prefix}/`)) {
			relCwd = resolved.key.slice(primaryRoot.prefix.length + 1);
		} else {
			relCwd = resolved.key;
		}
	} else {
		relCwd = resolved.key;
	}
	relCwd = relCwd.replace(/^\/+|\/+$/g, "");

	if (relCwd === "") {
		ctx.cwd = "";
		return "";
	}

	// Verify the directory exists by listing it using the full key prefix
	const listPrefix = resolved.key ? `${resolved.key}/` : "";
	const result = await ctx.vfs.list(resolved.root, listPrefix, "/");
	if (result.objects.length === 0 && result.prefixes.length === 0) {
		throw new Error(`cd: ${target}: No such directory`);
	}

	ctx.cwd = relCwd;
	return "";
};
