// src/bootstrap.test.ts
import { describe, expect, it, mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BootstrapArgs, buildVfs, seedDemoContent } from "./bootstrap.js";
import { parseUri } from "./path-utils.js";

function baseArgs(overrides?: Partial<BootstrapArgs>): BootstrapArgs {
	return {
		providerName: "memory",
		rootUris: ["mem://boot-test"],
		cacheStore: "memory",
		cacheTtlMs: 60_000,
		syncDebounceMs: 2_000,
		noCache: false,
		...overrides,
	};
}

describe("buildVfs", () => {
	it("builds memory provider with VFS, provider handle, and cleanup", async () => {
		const root = parseUri("mem://boot-test");
		const res = await buildVfs(baseArgs(), [root]);
		expect(res.roots).toEqual([root]);
		expect(res.provider).toBeDefined();
		await res.vfs.put(root, "hello.txt", Buffer.from("world"));
		await res.cleanup();
		const remote = await res.provider.getObject(root, "hello.txt");
		expect(remote.toString()).toBe("world");
	});

	it("builds pass-through mode when noCache is true", async () => {
		const root = parseUri("mem://nocache-test");
		const res = await buildVfs(baseArgs({ noCache: true }), [root]);
		await res.vfs.put(root, "direct.txt", Buffer.from("sync"));
		expect((await res.provider.getObject(root, "direct.txt")).toString()).toBe(
			"sync",
		);
		await res.cleanup();
	});

	it("throws when --cache-store fs is set without --cache-dir", async () => {
		const root = parseUri("mem://fs-err");
		await expect(
			buildVfs(baseArgs({ cacheStore: "fs" }), [root]),
		).rejects.toThrow("--cache-dir is required");
	});

	it("closes sqlite provider cleanly inside cleanup()", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cloud-fs-boot-sqlite-"));
		const dbPath = join(dir, "test.db");
		try {
			const root = parseUri("sqlite://boot-db");
			const res = await buildVfs(
				baseArgs({
					providerName: "sqlite",
					rootUris: ["sqlite://boot-db"],
					sqliteDb: dbPath,
				}),
				[root],
			);
			const origClose = res.provider.close?.bind(res.provider);
			const closeSpy = mock(async () => {
				await origClose?.();
			});
			res.provider.close = closeSpy;
			await res.vfs.put(root, "a.txt", Buffer.from("abc"));
			await res.cleanup();
			expect(closeSpy).toHaveBeenCalledTimes(1);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("seedDemoContent", () => {
	it("seeds files under unprefixed root", async () => {
		const root = parseUri("mem://demo-root");
		const res = await buildVfs(baseArgs({ noCache: true }), [root]);
		await seedDemoContent(res.vfs, [root]);
		const readme = await res.vfs.get(root, "README.md");
		expect(readme.toString()).toContain("Cloud FS Demo");
		const csv = await res.vfs.get(root, "data/users.csv");
		expect(csv.toString()).toContain("alice@example.com");
		await res.cleanup();
	});

	it("respects root.prefix when seeding demo content", async () => {
		const root = parseUri("mem://demo-prefixed/team-a");
		const res = await buildVfs(baseArgs({ noCache: true }), [root]);
		await seedDemoContent(res.vfs, [root]);
		const readme = await res.vfs.get(root, "team-a/README.md");
		expect(readme.toString()).toContain("Cloud FS Demo");
		const cfg = await res.vfs.get(root, "team-a/data/config.json");
		expect(cfg.toString()).toContain("cloud-fs-demo");
		await res.cleanup();
	});
});
