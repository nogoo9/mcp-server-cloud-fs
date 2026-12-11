// src/tools/shell.test.ts
// Unit tests for the shell tool — parser, individual commands, pipelines.

import { describe, expect, mock, test } from "bun:test";
import { SCOPES } from "../auth/scopes.js";
import type { ParsedRoot } from "../providers/interface.js";
import { makeCache, makeProvider, makeVfs } from "./__test-helpers.js";
// Commands
import { cat } from "./shell/commands/cat.js";
import { cd } from "./shell/commands/cd.js";
import { cp } from "./shell/commands/cp.js";
import { diff } from "./shell/commands/diff.js";
import { echo } from "./shell/commands/echo.js";
import { find } from "./shell/commands/find.js";
import { grep } from "./shell/commands/grep.js";
import { head } from "./shell/commands/head.js";
import { jq } from "./shell/commands/jq.js";
import { ls } from "./shell/commands/ls.js";
import { mkdir } from "./shell/commands/mkdir.js";
import { mv } from "./shell/commands/mv.js";
import { rm } from "./shell/commands/rm.js";
import { stat } from "./shell/commands/stat.js";
import { tail } from "./shell/commands/tail.js";
import { touch } from "./shell/commands/touch.js";
import { wc } from "./shell/commands/wc.js";
// Integration
import { executeShell, resolveShellPath } from "./shell/index.js";
import { parseCommand, parseCommandList, tokenize } from "./shell/parser.js";
import type { ShellContext } from "./shell/types.js";

const ROOT: ParsedRoot = {
	scheme: "s3",
	bucket: "test-bucket",
	prefix: "",
	uri: "s3://test-bucket",
};

function makeCtx(overrides?: {
	content?: string;
	enableDelete?: boolean;
}): ShellContext {
	const content = overrides?.content ?? "line1\nline2\nline3\nline4\nline5";
	const provider = makeProvider({
		getObject: mock(async () => Buffer.from(content)),
	});
	const cache = makeCache();
	const vfs = makeVfs(provider, cache);
	return {
		vfs,
		roots: [ROOT],
		enableDelete: overrides?.enableDelete ?? false,
	};
}

// ── Parser tests ──────────────────────────────────────────────────────────

describe("tokenize", () => {
	test("splits simple command", () => {
		expect(tokenize("ls -l s3://bucket")).toEqual(["ls", "-l", "s3://bucket"]);
	});

	test("handles single quotes", () => {
		expect(tokenize("grep 'hello world' s3://b/f")).toEqual([
			"grep",
			"hello world",
			"s3://b/f",
		]);
	});

	test("handles double quotes", () => {
		expect(tokenize('echo "hello world"')).toEqual(["echo", "hello world"]);
	});

	test("handles backslash escapes", () => {
		expect(tokenize("echo hello\\ world")).toEqual(["echo", "hello world"]);
	});

	test("handles pipe token", () => {
		expect(tokenize("cat s3://b/f | grep test")).toEqual([
			"cat",
			"s3://b/f",
			"|",
			"grep",
			"test",
		]);
	});

	test("handles redirect tokens", () => {
		expect(tokenize("echo hello > s3://b/out")).toEqual([
			"echo",
			"hello",
			">",
			"s3://b/out",
		]);
	});
});

describe("parseCommand", () => {
	test("parses single command", () => {
		const result = parseCommand("ls -l s3://bucket");
		expect(result.stages).toHaveLength(1);
		expect(result.stages[0]!.command).toBe("ls");
		expect(result.stages[0]!.args).toEqual(["-l", "s3://bucket"]);
	});

	test("parses pipeline", () => {
		const result = parseCommand("cat s3://b/f | grep test | wc -l");
		expect(result.stages).toHaveLength(3);
		expect(result.stages[0]!.command).toBe("cat");
		expect(result.stages[1]!.command).toBe("grep");
		expect(result.stages[2]!.command).toBe("wc");
	});

	test("parses output redirect", () => {
		const result = parseCommand("echo hello > s3://b/out");
		expect(result.stages).toHaveLength(1);
		expect(result.stages[0]!.command).toBe("echo");
		expect(result.outputRedirect).toEqual({
			mode: "write",
			path: "s3://b/out",
		});
	});

	test("parses append redirect", () => {
		const result = parseCommand("echo hello >> s3://b/out");
		expect(result.outputRedirect).toEqual({
			mode: "append",
			path: "s3://b/out",
		});
	});

	test("parses input redirect", () => {
		const result = parseCommand("grep test < s3://b/in");
		expect(result.inputRedirect).toEqual({
			mode: "read",
			path: "s3://b/in",
		});
	});

	test("throws on empty command", () => {
		expect(() => parseCommand("")).toThrow("empty command");
	});

	test("throws on empty command before pipe", () => {
		expect(() => parseCommand("| grep test")).toThrow("empty command");
	});
});

describe("parseCommandList", () => {
	test("single pipeline treated as list of one with null operator", () => {
		const list = parseCommandList("ls s3://bucket");
		expect(list).toHaveLength(1);
		expect(list[0]!.pipeline.stages[0]!.command).toBe("ls");
		expect(list[0]!.operator).toBeNull();
	});

	test("&& splits into two entries", () => {
		const list = parseCommandList("echo a && echo b");
		expect(list).toHaveLength(2);
		expect(list[0]!.pipeline.stages[0]!.command).toBe("echo");
		expect(list[0]!.operator).toBe("&&");
		expect(list[1]!.pipeline.stages[0]!.command).toBe("echo");
		expect(list[1]!.operator).toBeNull();
	});

	test("|| splits into two entries", () => {
		const list = parseCommandList("echo a || echo b");
		expect(list).toHaveLength(2);
		expect(list[0]!.operator).toBe("||");
		expect(list[1]!.operator).toBeNull();
	});

	test("; splits into two entries", () => {
		const list = parseCommandList("echo a ; echo b");
		expect(list).toHaveLength(2);
		expect(list[0]!.operator).toBe(";");
	});

	test("three entries with mixed operators", () => {
		const list = parseCommandList("echo a && echo b || echo c");
		expect(list).toHaveLength(3);
		expect(list[0]!.operator).toBe("&&");
		expect(list[1]!.operator).toBe("||");
		expect(list[2]!.operator).toBeNull();
	});

	test("pipeline inside each entry is preserved", () => {
		const list = parseCommandList("cat s3://b/f | grep x && echo done");
		expect(list).toHaveLength(2);
		expect(list[0]!.pipeline.stages).toHaveLength(2);
		expect(list[0]!.pipeline.stages[0]!.command).toBe("cat");
		expect(list[0]!.pipeline.stages[1]!.command).toBe("grep");
		expect(list[1]!.pipeline.stages[0]!.command).toBe("echo");
	});

	test("&& inside double-quoted string is not treated as operator", () => {
		const list = parseCommandList('echo "a&&b"');
		expect(list).toHaveLength(1);
		expect(list[0]!.pipeline.stages[0]!.args[0]).toBe("a&&b");
	});

	test("throws on trailing &&", () => {
		expect(() => parseCommandList("echo a &&")).toThrow();
	});
});

// ── Command tests ─────────────────────────────────────────────────────────

describe("echo", () => {
	test("returns text", async () => {
		const ctx = makeCtx();
		expect(await echo(["hello", "world"], ctx, null)).toBe("hello world");
	});

	test("handles -n flag", async () => {
		const ctx = makeCtx();
		expect(await echo(["-n", "hello"], ctx, null)).toBe("hello");
	});

	test("returns empty string with no args", async () => {
		const ctx = makeCtx();
		expect(await echo([], ctx, null)).toBe("");
	});
});

describe("cat", () => {
	test("reads file content", async () => {
		const ctx = makeCtx({ content: "hello world" });
		const result = await cat(["s3://test-bucket/file.txt"], ctx, null);
		expect(result).toBe("hello world");
	});

	test("passes through stdin with no args", async () => {
		const ctx = makeCtx();
		expect(await cat([], ctx, "piped input")).toBe("piped input");
	});
});

describe("head", () => {
	test("returns first 10 lines by default", async () => {
		const ctx = makeCtx();
		const result = await head(["s3://test-bucket/f"], ctx, null);
		expect(result).toBe("line1\nline2\nline3\nline4\nline5");
	});

	test("returns first N lines", async () => {
		const ctx = makeCtx();
		const result = await head(["-n", "2", "s3://test-bucket/f"], ctx, null);
		expect(result).toBe("line1\nline2");
	});

	test("works on stdin", async () => {
		const ctx = makeCtx();
		const result = await head(["-n", "1"], ctx, "a\nb\nc");
		expect(result).toBe("a");
	});
});

describe("tail", () => {
	test("returns last N lines", async () => {
		const ctx = makeCtx();
		const result = await tail(["-n", "2", "s3://test-bucket/f"], ctx, null);
		expect(result).toBe("line4\nline5");
	});

	test("works on stdin", async () => {
		const ctx = makeCtx();
		const result = await tail(["-n", "1"], ctx, "a\nb\nc");
		expect(result).toBe("c");
	});
});

describe("grep", () => {
	test("finds matching lines", async () => {
		const ctx = makeCtx({ content: "foo\nbar\nbaz\nfoo2" });
		const result = await grep(["foo", "s3://test-bucket/f"], ctx, null);
		expect(result).toBe("foo\nfoo2");
	});

	test("with -n shows line numbers", async () => {
		const ctx = makeCtx({ content: "foo\nbar\nbaz" });
		const result = await grep(["-n", "bar", "s3://test-bucket/f"], ctx, null);
		expect(result).toBe("2:bar");
	});

	test("with -i is case insensitive", async () => {
		const ctx = makeCtx({ content: "Hello\nhello\nHELLO" });
		const result = await grep(["-i", "hello", "s3://test-bucket/f"], ctx, null);
		expect(result).toBe("Hello\nhello\nHELLO");
	});

	test("reads from stdin", async () => {
		const ctx = makeCtx();
		const result = await grep(["line2"], ctx, "line1\nline2\nline3");
		expect(result).toBe("line2");
	});

	test("with -c returns count", async () => {
		const ctx = makeCtx({ content: "a\nb\na" });
		const result = await grep(["-c", "a", "s3://test-bucket/f"], ctx, null);
		expect(result).toBe("2");
	});
});

describe("wc", () => {
	test("counts all by default", async () => {
		const ctx = makeCtx({ content: "hello world\nfoo bar" });
		const result = await wc(["s3://test-bucket/f"], ctx, null);
		expect(result).toContain("2"); // 2 lines
		expect(result).toContain("4"); // 4 words
	});

	test("-l counts lines only", async () => {
		const ctx = makeCtx({ content: "a\nb\nc" });
		const result = await wc(["-l", "s3://test-bucket/f"], ctx, null);
		expect(result.trim()).toBe("3 s3://test-bucket/f");
	});

	test("reads from stdin", async () => {
		const ctx = makeCtx();
		const result = await wc(["-l"], ctx, "a\nb");
		expect(result.trim()).toBe("2");
	});
});

describe("stat", () => {
	test("shows file metadata", async () => {
		const ctx = makeCtx();
		const result = await stat(["s3://test-bucket/file.txt"], ctx, null);
		expect(result).toContain("File:");
		expect(result).toContain("Size:");
		expect(result).toContain("n/a — cloud object storage has no permissions");
	});
});

describe("cp", () => {
	test("copies a file", async () => {
		const ctx = makeCtx();
		await expect(
			cp(["s3://test-bucket/a.txt", "s3://test-bucket/b.txt"], ctx, null),
		).resolves.toBe("");
	});

	test("fails without enough args", async () => {
		const ctx = makeCtx();
		await expect(cp(["s3://test-bucket/a.txt"], ctx, null)).rejects.toThrow(
			"missing file operand",
		);
	});
});

describe("mv", () => {
	test("fails without enable-delete", async () => {
		const ctx = makeCtx({ enableDelete: false });
		await expect(
			mv(["s3://test-bucket/a.txt", "s3://test-bucket/b.txt"], ctx, null),
		).rejects.toThrow("--enable-delete");
	});

	test("moves with enable-delete", async () => {
		const ctx = makeCtx({ enableDelete: true });
		await expect(
			mv(["s3://test-bucket/a.txt", "s3://test-bucket/b.txt"], ctx, null),
		).resolves.toBe("");
	});
});

describe("rm", () => {
	test("fails without enable-delete", async () => {
		const ctx = makeCtx({ enableDelete: false });
		await expect(rm(["s3://test-bucket/a.txt"], ctx, null)).rejects.toThrow(
			"--enable-delete",
		);
	});

	test("removes with enable-delete", async () => {
		const ctx = makeCtx({ enableDelete: true });
		await expect(rm(["s3://test-bucket/a.txt"], ctx, null)).resolves.toBe("");
	});
});

describe("mkdir", () => {
	test("creates a directory", async () => {
		const ctx = makeCtx();
		await expect(mkdir(["s3://test-bucket/newdir"], ctx, null)).resolves.toBe(
			"",
		);
	});
});

describe("touch", () => {
	test("creates an empty file", async () => {
		const provider = makeProvider({
			getObject: mock(async () => {
				throw new Error("not found");
			}),
		});
		const cache = makeCache();
		const vfs = makeVfs(provider, cache);
		const ctx: ShellContext = { vfs, roots: [ROOT] };
		await expect(touch(["s3://test-bucket/new.txt"], ctx, null)).resolves.toBe(
			"",
		);
	});
});

describe("diff", () => {
	test("returns empty for identical files", async () => {
		const ctx = makeCtx({ content: "same content" });
		const result = await diff(
			["s3://test-bucket/a.txt", "s3://test-bucket/b.txt"],
			ctx,
			null,
		);
		expect(result).toBe("");
	});

	test("shows differences", async () => {
		let callCount = 0;
		const provider = makeProvider({
			getObject: mock(async () => {
				callCount++;
				return Buffer.from(callCount <= 1 ? "line A" : "line B");
			}),
		});
		const cache = makeCache();
		const vfs = makeVfs(provider, cache);
		const ctx: ShellContext = { vfs, roots: [ROOT] };
		const result = await diff(
			["s3://test-bucket/a.txt", "s3://test-bucket/b.txt"],
			ctx,
			null,
		);
		expect(result).toContain("-line A");
		expect(result).toContain("+line B");
	});
});

describe("jq", () => {
	test("selects simple key", async () => {
		const ctx = makeCtx({ content: '{"version": "1.0.0"}' });
		const result = await jq(
			[".version", "s3://test-bucket/config.json"],
			ctx,
			null,
		);
		expect(result).toBe("1.0.0");
	});

	test("handles nested keys", async () => {
		const ctx = makeCtx({ content: '{"app": {"metadata": {"name": "test"}}}' });
		const result = await jq(
			[".app.metadata.name", "s3://test-bucket/config.json"],
			ctx,
			null,
		);
		expect(result).toBe("test");
	});

	test("handles array access", async () => {
		const ctx = makeCtx({ content: '{"items": [{"id": 1}, {"id": 2}]}' });
		const result = await jq(
			[".items[1].id", "s3://test-bucket/config.json"],
			ctx,
			null,
		);
		expect(result).toBe("2");
	});

	test("pretty prints objects", async () => {
		const ctx = makeCtx({ content: '{"a":1}' });
		const result = await jq([".", "s3://test-bucket/config.json"], ctx, null);
		expect(result).toBe('{\n  "a": 1\n}');
	});

	test("works on stdin", async () => {
		const ctx = makeCtx();
		const result = await jq([".foo"], ctx, '{"foo": "bar"}');
		expect(result).toBe("bar");
	});

	test("throws on invalid JSON", async () => {
		const ctx = makeCtx();
		await expect(jq(["."], ctx, "{invalid")).rejects.toThrow("invalid JSON");
	});
});

// ── Pipeline / executeShell integration tests ─────────────────────────────

describe("executeShell", () => {
	test("runs simple command", async () => {
		const ctx = makeCtx({ content: "hello" });
		const result = await executeShell("cat s3://test-bucket/file.txt", ctx);
		expect(result).toBe("hello");
	});

	test("runs pipeline", async () => {
		const ctx = makeCtx({ content: "foo\nbar\nbaz" });
		const result = await executeShell("cat s3://test-bucket/f | grep bar", ctx);
		expect(result).toBe("bar");
	});

	test("handles echo pipe", async () => {
		const ctx = makeCtx();
		const result = await executeShell("echo hello world | wc -w", ctx);
		expect(result.trim()).toBe("2");
	});

	test("output redirect writes to VFS", async () => {
		const provider = makeProvider();
		const cache = makeCache();
		const vfs = makeVfs(provider, cache);
		const ctx: ShellContext = { vfs, roots: [ROOT] };

		await executeShell("echo hello > s3://test-bucket/out.txt", ctx);
		// Output should be consumed (redirected to file)
		const result = await executeShell(
			"echo hello > s3://test-bucket/out.txt",
			ctx,
		);
		expect(result).toBe("");
	});

	test("unknown command throws", async () => {
		const ctx = makeCtx();
		await expect(
			executeShell("nonexistent s3://test-bucket/f", ctx),
		).rejects.toThrow("command not found");
	});

	test("path outside roots throws", async () => {
		const ctx = makeCtx();
		await expect(
			executeShell("cat s3://other-bucket/secret", ctx),
		).rejects.toThrow("Access denied");
	});
});

// ── Command list operator tests ────────────────────────────────────────────

describe("executeShell — command list operators", () => {
	test("&& runs both commands on success", async () => {
		const ctx = makeCtx();
		const result = await executeShell("echo a && echo b", ctx);
		expect(result).toBe("a\nb");
	});

	test("&& skips second command on first failure", async () => {
		const ctx = makeCtx();
		await expect(
			executeShell("nonexistent s3://test-bucket/f && echo b", ctx),
		).rejects.toThrow("command not found");
	});

	test("|| skips second command when first succeeds", async () => {
		const ctx = makeCtx();
		const result = await executeShell("echo ok || echo skip", ctx);
		expect(result).toBe("ok");
	});

	test("|| runs second command when first fails", async () => {
		const ctx = makeCtx();
		const result = await executeShell(
			"nonexistent s3://test-bucket/f || echo fallback",
			ctx,
		);
		expect(result).toBe("fallback");
	});

	test("; always runs both commands regardless of first result", async () => {
		const ctx = makeCtx();
		const result = await executeShell("echo x ; echo y", ctx);
		expect(result).toBe("x\ny");
	});

	test("; continues after a failing command", async () => {
		const ctx = makeCtx();
		const result = await executeShell(
			"nonexistent s3://test-bucket/f ; echo continued",
			ctx,
		);
		expect(result).toBe("continued");
	});

	test("three commands: a && b && c", async () => {
		const ctx = makeCtx();
		const result = await executeShell("echo a && echo b && echo c", ctx);
		expect(result).toBe("a\nb\nc");
	});

	test("mixed: pipeline then &&", async () => {
		const ctx = makeCtx({ content: "foo\nbar" });
		const result = await executeShell(
			"cat s3://test-bucket/file.txt | grep foo && echo found",
			ctx,
		);
		expect(result).toBe("foo\nfound");
	});
});

describe("resolveShellPath & cd security", () => {
	const prefixedRoot: ParsedRoot = {
		scheme: "s3",
		bucket: "test-bucket",
		prefix: "team-a",
		uri: "s3://test-bucket/team-a",
	};

	test("leading / resolves root-relative even when cwd is non-empty", () => {
		const resolved = resolveShellPath(
			[prefixedRoot],
			"/sub/file.txt",
			"deep/dir",
		);
		expect(resolved.key).toBe("team-a/sub/file.txt");
	});

	test("cd .. clamps at root cwd and strips root.prefix on valid navigation", async () => {
		const provider = makeProvider({
			listObjects: mock(async (_r, prefix) => ({
				objects: [
					{
						key: `${prefix}item.txt`,
						size: 4,
						lastModified: new Date("2025-01-01"),
					},
				],
				prefixes: [],
			})),
		});
		const ctx: ShellContext = {
			vfs: makeVfs(provider, makeCache()),
			roots: [prefixedRoot],
			cwd: "",
		};

		await cd([".."], ctx, null);
		expect(ctx.cwd).toBe("");

		await cd(["nested/sub"], ctx, null);
		expect(ctx.cwd).toBe("nested/sub");

		await cd([".."], ctx, null);
		expect(ctx.cwd).toBe("nested");

		await cd(["/other"], ctx, null);
		expect(ctx.cwd).toBe("other");

		await cd([".."], ctx, null);
		expect(ctx.cwd).toBe("");
	});

	test("cd rejects traversal outside prefixed root and cross-root URIs", async () => {
		const otherRoot: ParsedRoot = {
			scheme: "s3",
			bucket: "other-bucket",
			prefix: "",
			uri: "s3://other-bucket",
		};
		const ctx: ShellContext = {
			vfs: makeVfs(makeProvider(), makeCache()),
			roots: [prefixedRoot, otherRoot],
			cwd: "nested",
		};

		await expect(cd(["../.."], ctx, null)).rejects.toThrow("Access denied");
		await expect(cd(["s3://other-bucket/dir"], ctx, null)).rejects.toThrow(
			"cd: cannot switch outside primary root",
		);
	});
});

describe("jq prototype hardening", () => {
	test("rejects __proto__, constructor, and prototype lookups", async () => {
		const ctx = makeCtx();
		await expect(jq([".__proto__"], ctx, '{"a":1}')).rejects.toThrow(
			"forbidden property access",
		);
		await expect(jq([".constructor"], ctx, '{"a":1}')).rejects.toThrow(
			"forbidden property access",
		);
		await expect(jq([".prototype"], ctx, '{"a":1}')).rejects.toThrow(
			"forbidden property access",
		);
	});

	test("ignores inherited Object.prototype properties like toString", async () => {
		const ctx = makeCtx();
		expect(await jq([".toString"], ctx, '{"a":1}')).toBe("");
	});
});

describe("find -type d, ls parity, mv self-move, grep hardening", () => {
	test("find -type d discovers intermediate directories from flat keys", async () => {
		const provider = makeProvider({
			listObjects: mock(async () => ({
				objects: [
					{ key: "src/app/index.ts", size: 10, lastModified: new Date() },
					{ key: "src/lib/util.ts", size: 20, lastModified: new Date() },
					{ key: "empty/", size: 0, lastModified: new Date() },
				],
				prefixes: [],
			})),
		});
		const ctx: ShellContext = {
			vfs: makeVfs(provider, makeCache()),
			roots: [ROOT],
		};

		const allDirs = await find(["-type", "d"], ctx, null);
		expect(allDirs.split("\n")).toEqual([
			"empty/",
			"src/",
			"src/app/",
			"src/lib/",
		]);

		const filtered = await find(["-type", "d", "-name", "app"], ctx, null);
		expect(filtered).toBe("src/app/");
	});

	test("ls default cwd matches explicit root path output", async () => {
		const provider = makeProvider({
			listObjects: mock(async () => ({
				objects: [
					{
						key: "readme.md",
						size: 12,
						lastModified: new Date("2025-01-01T00:00:00Z"),
					},
				],
				prefixes: ["docs/"],
			})),
		});
		const ctx: ShellContext = {
			vfs: makeVfs(provider, makeCache()),
			roots: [ROOT],
		};
		expect(await ls([], ctx, null)).toBe("docs/\nreadme.md");
		expect(await ls(["s3://test-bucket"], ctx, null)).toBe("docs/\nreadme.md");
		expect(await ls(["-l"], ctx, null)).toBe(await ls(["-l", "/"], ctx, null));
	});

	test("mv self-move returns no-op without removing source object", async () => {
		const vfs = makeVfs(makeProvider(), makeCache());
		await vfs.put(ROOT, "keep.txt", Buffer.from("important"));
		const ctx: ShellContext = { vfs, roots: [ROOT], enableDelete: true };

		const msg = await mv(
			["s3://test-bucket/keep.txt", "s3://test-bucket/keep.txt"],
			ctx,
			null,
		);
		expect(msg).toBe("Source and destination are identical; no changes made");
		expect((await vfs.get(ROOT, "keep.txt")).toString()).toBe("important");

		const failProvider = makeProvider({
			headObject: mock(async () => {
				throw new Error("File not found: s3://test-bucket/missing.txt");
			}),
		});
		await expect(
			mv(
				["s3://test-bucket/missing.txt", "s3://test-bucket/missing.txt"],
				{
					vfs: makeVfs(failProvider, makeCache()),
					roots: [ROOT],
					enableDelete: true,
				},
				null,
			),
		).rejects.toThrow("File not found");
	});

	test("grep rejects ReDoS patterns and skips oversized files with summary line", async () => {
		const ctx = makeCtx();
		await expect(
			grep(["(a+)+", "s3://test-bucket/f"], ctx, null),
		).rejects.toThrow("Invalid or unsafe regex pattern");

		const provider = makeProvider({
			listObjects: mock(async () => ({
				objects: [
					{ key: "small.txt", size: 100, lastModified: new Date() },
					{ key: "huge.bin", size: 6 * 1024 * 1024, lastModified: new Date() },
				],
				prefixes: [],
			})),
			getObject: mock(async (_r, key) =>
				key === "small.txt"
					? Buffer.from("needle here")
					: Buffer.from("needle"),
			),
			headObject: mock(async (_r, key) => ({
				key,
				size: key === "huge.bin" ? 6 * 1024 * 1024 : 11,
				lastModified: new Date(),
			})),
		});
		const grepCtx: ShellContext = {
			vfs: makeVfs(provider, makeCache()),
			roots: [ROOT],
		};

		const recOut = await grep(
			["-r", "needle", "s3://test-bucket"],
			grepCtx,
			null,
		);
		expect(recOut).toBe(
			"s3://test-bucket/small.txt:needle here\n[skipped 1 files > 5 MB]",
		);
		expect(provider.getObject).toHaveBeenCalledTimes(1);

		const singleOut = await grep(
			["needle", "s3://test-bucket/huge.bin"],
			grepCtx,
			null,
		);
		expect(singleOut).toBe("[skipped 1 files > 5 MB]");
	});

	test("enforces per-command and redirection scopes across all 19 commands", async () => {
		const { MemoryProvider } = await import("../providers/memory.js");
		const { PassThroughCache } = await import("../cache/passthrough.js");
		const memRoot: ParsedRoot = {
			scheme: "mem",
			bucket: "scope-sh",
			prefix: "",
			uri: "mem://scope-sh",
		};
		const { VirtualFS } = await import("../vfs.js");
		const provider = new MemoryProvider();
		const vfs = new VirtualFS(provider, new PassThroughCache());
		await vfs.put(memRoot, "a.txt", Buffer.from("line1\nhello\n"));
		await vfs.put(memRoot, "j.json", Buffer.from('{"k":"v"}'));
		await vfs.put(memRoot, "b.txt", Buffer.from("world\n"));

		const baseCtx = (
			grantedScopes: ShellContext["grantedScopes"],
		): ShellContext => ({
			vfs,
			roots: [memRoot],
			enableDelete: true,
			grantedScopes,
		});

		// echo and piped grep require no extra scope beyond cloud-fs:shell
		expect(
			await executeShell("echo hi | grep hi", baseCtx([SCOPES.SHELL])),
		).toBe("hi");

		// < input redirection requires cloud-fs:read
		await expect(
			executeShell("wc -l < mem://scope-sh/a.txt", baseCtx([SCOPES.SHELL])),
		).rejects.toThrow("Insufficient scope: cloud-fs:read");
		expect(
			await executeShell(
				"wc -l < mem://scope-sh/a.txt",
				baseCtx([SCOPES.SHELL, SCOPES.READ]),
			),
		).toBeDefined();

		// > requires cloud-fs:write; >> requires cloud-fs:read + cloud-fs:write
		await expect(
			executeShell("echo x > mem://scope-sh/out.txt", baseCtx([SCOPES.READ])),
		).rejects.toThrow("Insufficient scope: cloud-fs:write");
		await expect(
			executeShell("echo x >> mem://scope-sh/out.txt", baseCtx([SCOPES.WRITE])),
		).rejects.toThrow("Insufficient scope: cloud-fs:read");
		await executeShell(
			"echo x >> mem://scope-sh/out.txt",
			baseCtx([SCOPES.READ, SCOPES.WRITE]),
		);

		// READ commands: cat, head, tail, wc, diff, jq, stat, grep file
		for (const cmd of [
			"cat mem://scope-sh/a.txt",
			"head mem://scope-sh/a.txt",
			"tail mem://scope-sh/a.txt",
			"wc mem://scope-sh/a.txt",
			"diff mem://scope-sh/a.txt mem://scope-sh/b.txt",
			"jq .k mem://scope-sh/j.json",
			"stat mem://scope-sh/a.txt",
			"grep hello mem://scope-sh/a.txt",
		]) {
			await expect(executeShell(cmd, baseCtx([SCOPES.SEARCH]))).rejects.toThrow(
				"Insufficient scope: cloud-fs:read",
			);
			await expect(
				executeShell(cmd, baseCtx([SCOPES.READ])),
			).resolves.toBeDefined();
		}

		// SEARCH commands: ls, find, du, cd, grep -r / dir
		for (const cmd of [
			"ls mem://scope-sh/",
			"find mem://scope-sh/",
			"du mem://scope-sh/",
			"cd mem://scope-sh",
			"grep -r hello mem://scope-sh",
			"grep -r hello mem://scope-sh/",
		]) {
			await expect(executeShell(cmd, baseCtx([SCOPES.READ]))).rejects.toThrow(
				"Insufficient scope: cloud-fs:search",
			);
			await expect(
				executeShell(cmd, baseCtx([SCOPES.SEARCH])),
			).resolves.toBeDefined();
		}

		// WRITE commands: tee, mkdir, touch
		for (const cmd of [
			"echo hi | tee mem://scope-sh/t.txt",
			"mkdir mem://scope-sh/dir",
			"touch mem://scope-sh/touched.txt",
		]) {
			await expect(executeShell(cmd, baseCtx([SCOPES.READ]))).rejects.toThrow(
				"Insufficient scope: cloud-fs:write",
			);
			await expect(
				executeShell(cmd, baseCtx([SCOPES.WRITE])),
			).resolves.toBeDefined();
		}

		// cp requires READ + WRITE
		await expect(
			executeShell(
				"cp mem://scope-sh/a.txt mem://scope-sh/c.txt",
				baseCtx([SCOPES.WRITE]),
			),
		).rejects.toThrow("Insufficient scope: cloud-fs:read");
		await expect(
			executeShell(
				"cp mem://scope-sh/a.txt mem://scope-sh/c.txt",
				baseCtx([SCOPES.READ]),
			),
		).rejects.toThrow("Insufficient scope: cloud-fs:write");
		await expect(
			executeShell(
				"cp mem://scope-sh/a.txt mem://scope-sh/c.txt",
				baseCtx([SCOPES.READ, SCOPES.WRITE]),
			),
		).resolves.toBeDefined();

		// mv requires WRITE + DELETE; rm requires DELETE
		await expect(
			executeShell(
				"mv mem://scope-sh/c.txt mem://scope-sh/d.txt",
				baseCtx([SCOPES.WRITE]),
			),
		).rejects.toThrow("Insufficient scope: cloud-fs:delete");
		await expect(
			executeShell(
				"mv mem://scope-sh/c.txt mem://scope-sh/d.txt",
				baseCtx([SCOPES.DELETE]),
			),
		).rejects.toThrow("Insufficient scope: cloud-fs:write");
		await expect(
			executeShell(
				"mv mem://scope-sh/c.txt mem://scope-sh/d.txt",
				baseCtx([SCOPES.WRITE, SCOPES.DELETE]),
			),
		).resolves.toBeDefined();

		await expect(
			executeShell("rm mem://scope-sh/d.txt", baseCtx([SCOPES.WRITE])),
		).rejects.toThrow("Insufficient scope: cloud-fs:delete");
		await expect(
			executeShell("rm mem://scope-sh/d.txt", baseCtx([SCOPES.DELETE])),
		).resolves.toBeDefined();

		// admin satisfies everything
		await expect(
			executeShell("cat mem://scope-sh/a.txt | wc -l", baseCtx([SCOPES.ADMIN])),
		).resolves.toBeDefined();
	});
});
