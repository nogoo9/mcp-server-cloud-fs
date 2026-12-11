// src/tools/shell/commands/ls.ts

import type { ObjectInfo } from "../../../providers/interface.js";
import { resolveShellPath } from "../resolve.js";
import type { ShellCommandHandler } from "../types.js";

/**
 * Strip a listing prefix from a full key, leaving the relative portion.
 * e.g. stripPrefix("data/logs/app.log", "data/") → "logs/app.log"
 */
function stripPrefix(key: string, prefix: string): string {
	if (prefix && key.startsWith(prefix)) return key.slice(prefix.length);
	return key;
}

function formatListing(
	objects: ObjectInfo[],
	prefixes: string[],
	listPrefix: string,
	longFormat: boolean,
): string[] {
	const lines: string[] = [];
	if (longFormat) {
		for (const p of prefixes) {
			const name = stripPrefix(p.replace(/\/$/, ""), listPrefix);
			lines.push(
				`d---------  -  -  -            0  -                 ${name}/`,
			);
		}
		for (const obj of objects) {
			if (obj.key.endsWith("/")) continue;
			const name = stripPrefix(obj.key, listPrefix);
			const modified = obj.lastModified
				.toISOString()
				.slice(0, 16)
				.replace("T", " ");
			const size = String(obj.size).padStart(13);
			lines.push(`----------  -  -  - ${size}  ${modified}  ${name}`);
		}
	} else {
		for (const p of prefixes) {
			lines.push(`${stripPrefix(p.replace(/\/$/, ""), listPrefix)}/`);
		}
		for (const obj of objects) {
			if (obj.key.endsWith("/")) continue;
			lines.push(stripPrefix(obj.key, listPrefix));
		}
	}
	return lines;
}

/**
 * ls [-l] [-a] [-R] [path]
 *
 * Lists directory contents. `-l` shows long format (size, date, permissions placeholder).
 * `-a` is accepted but has no effect (cloud storage has no hidden files).
 * `-R` lists recursively.
 */
export const ls: ShellCommandHandler = async (args, ctx, _stdin) => {
	let longFormat = false;
	let recursive = false;
	const paths: string[] = [];

	for (const arg of args) {
		if (arg.startsWith("-") && !arg.startsWith("-n")) {
			for (const ch of arg.slice(1)) {
				if (ch === "l") longFormat = true;
				else if (ch === "a") {
					/* no-op for cloud */
				} else if (ch === "R") recursive = true;
				else throw new Error(`ls: invalid option — '${ch}'`);
			}
		} else {
			paths.push(arg);
		}
	}

	const output: string[] = [];
	const delimiter = recursive ? undefined : "/";
	const targets: Array<string | null> = paths.length > 0 ? paths : [null];

	for (const target of targets) {
		let root = ctx.roots[0]!;
		let listPrefix: string;

		if (target === null) {
			const cwd = ctx.cwd ?? "";
			const baseParts = [root.prefix, cwd].filter(Boolean).join("/");
			listPrefix = baseParts ? `${baseParts}/` : "";
		} else {
			const resolved = resolveShellPath(ctx.roots, target, ctx.cwd);
			root = resolved.root;
			listPrefix = resolved.key ? `${resolved.key}/` : "";
		}

		const { objects, prefixes } = await ctx.vfs.list(
			root,
			listPrefix,
			delimiter,
		);

		if (paths.length > 1 && target !== null) {
			output.push(`${target}:`);
		}

		output.push(...formatListing(objects, prefixes, listPrefix, longFormat));
	}

	return output.join("\n");
};
