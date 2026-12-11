// src/vfs.test.ts
import { describe, expect, it, mock } from "bun:test";
import { createHash } from "node:crypto";
import type { CacheStore } from "./cache/interface.js";
import { CloudError, CloudErrorCode } from "./errors.js";
import type { ParsedRoot, StorageProvider } from "./providers/interface.js";
import { VirtualFS } from "./vfs.js";

const root: ParsedRoot = {
	scheme: "s3",
	bucket: "test-bucket",
	prefix: "",
	uri: "s3://test-bucket",
};

function makeProvider(overrides?: Partial<StorageProvider>): StorageProvider {
	return {
		getObject: mock(async () => Buffer.from("provider content")),
		putObject: mock(async () => {}),
		deleteObject: mock(async () => {}),
		copyObject: mock(async () => {}),
		headObject: mock(async (_r, key) => ({
			key,
			size: 16,
			lastModified: new Date("2025-01-01"),
			contentType: "text/plain",
		})),
		listObjects: mock(async () => ({ objects: [], prefixes: [] })),
		createPrefix: mock(async () => {}),
		...overrides,
	};
}

function makeCache(): CacheStore {
	const store = new Map<string, Buffer>();
	return {
		get: mock(async (key: string) => store.get(key) ?? null),
		set: mock(async (key: string, val: Buffer) => {
			store.set(key, val);
		}),
		markDirty: mock(() => {}),
		isDirty: mock(() => false),
		dirtyEntries: mock(() => []),
		delete: mock(async (key: string) => {
			store.delete(key);
		}),
		clear: mock(async () => {
			store.clear();
		}),
		flush: mock(async () => {}),
	};
}

describe("VirtualFS.get", () => {
	it("returns cache hit without calling provider", async () => {
		const provider = makeProvider();
		const cache = makeCache();
		const vfs = new VirtualFS(provider, cache);

		// Warm the cache via put
		await vfs.put(root, "file.txt", Buffer.from("cached"));
		const buf = await vfs.get(root, "file.txt");
		expect(buf.toString()).toBe("cached");
		expect(provider.getObject).not.toHaveBeenCalled();
	});

	it("falls back to provider on cache miss and populates inode overlay", async () => {
		const content = Buffer.from("provider content");
		const vfs = new VirtualFS(makeProvider(), makeCache());
		const buf = await vfs.get(root, "file.txt");
		expect(buf.toString()).toBe("provider content");

		const st = await vfs.stat(root, "file.txt");
		expect(st.size).toBe(content.length);
		expect(st.contentType).toBe("text/plain");
		expect(st.etag).toBe(createHash("sha256").update(content).digest("hex"));
	});

	it("skips cache.set on miss when cache is pass-through", async () => {
		const cache: CacheStore = {
			...makeCache(),
			isPassThrough: true,
		};
		const vfs = new VirtualFS(makeProvider(), cache);
		await vfs.get(root, "file.txt");
		expect(cache.set).not.toHaveBeenCalled();
	});

	it("throws for tombstoned keys", async () => {
		const vfs = new VirtualFS(makeProvider(), makeCache());
		await vfs.put(root, "file.txt", Buffer.from("data"));
		await vfs.remove(root, "file.txt");
		await expect(vfs.get(root, "file.txt")).rejects.toThrow("File not found");
	});
});

describe("VirtualFS.stat", () => {
	it("returns inode from overlay after put", async () => {
		const vfs = new VirtualFS(makeProvider(), makeCache());
		await vfs.put(root, "file.txt", Buffer.from("hello"));
		const st = await vfs.stat(root, "file.txt");
		expect(st.size).toBe(5);
	});

	it("falls back to provider headObject on miss", async () => {
		const vfs = new VirtualFS(makeProvider(), makeCache());
		const st = await vfs.stat(root, "file.txt");
		expect(st.size).toBe(16);
		expect(st.contentType).toBe("text/plain");
	});

	it("forwards provider headObject etag on miss (important for --no-cache)", async () => {
		const provider = makeProvider({
			headObject: mock(async (_r, key) => ({
				key,
				size: 16,
				lastModified: new Date("2025-01-01"),
				contentType: "text/plain",
				etag: "remote-etag-123",
			})),
		});
		const vfs = new VirtualFS(provider, makeCache());
		const st = await vfs.stat(root, "file.txt");
		expect(st.etag).toBe("remote-etag-123");
	});

	it("calls headObject for clean cache hits without inode and falls back cleanly when missing or dirty", async () => {
		const content = Buffer.from("cached body");
		const expectedEtag = createHash("sha256").update(content).digest("hex");
		const ck = "s3://test-bucket/cached.txt";

		// Clean cache hit: uses authoritative provider metadata
		const cache1 = makeCache();
		await cache1.set(ck, content);
		const provider1 = makeProvider({
			headObject: mock(async (_r: ParsedRoot, key: string) => ({
				key,
				size: content.length,
				lastModified: new Date("2025-02-02"),
				contentType: "text/markdown",
				etag: "head-etag",
			})),
		});
		const vfs1 = new VirtualFS(provider1, cache1);
		const st1 = await vfs1.stat(root, "cached.txt");
		expect(provider1.headObject).toHaveBeenCalledTimes(1);
		expect(st1.etag).toBe("head-etag");
		expect(st1.contentType).toBe("text/markdown");
		expect(st1.lastModified).toEqual(new Date("2025-02-02"));

		// Provider returns OBJECT_NOT_FOUND -> falls back to computed SHA-256 etag + inferred contentType
		const provider2 = makeProvider({
			headObject: mock(async () => {
				throw new CloudError(CloudErrorCode.OBJECT_NOT_FOUND, "missing", "s3");
			}),
		});
		const vfs2 = new VirtualFS(provider2, cache1);
		const st2 = await vfs2.stat(root, "cached.txt");
		expect(st2.etag).toBe(expectedEtag);
		expect(st2.contentType).toBe("text/plain");

		// Dirty cache hit: skips provider.headObject
		const cache3: CacheStore = {
			...makeCache(),
			isDirty: mock(() => true),
		};
		await cache3.set(ck, content);
		const provider3 = makeProvider();
		const vfs3 = new VirtualFS(provider3, cache3);
		const st3 = await vfs3.stat(root, "cached.txt");
		expect(provider3.headObject).not.toHaveBeenCalled();
		expect(st3.etag).toBe(expectedEtag);
		expect(st3.contentType).toBe("text/plain");
	});

	it("throws for tombstoned keys", async () => {
		const vfs = new VirtualFS(makeProvider(), makeCache());
		await vfs.put(root, "f.txt", Buffer.from("x"));
		await vfs.remove(root, "f.txt");
		await expect(vfs.stat(root, "f.txt")).rejects.toThrow("File not found");
	});
});

describe("VirtualFS.list", () => {
	it("merges provider listing with VFS overlay", async () => {
		const provider = makeProvider({
			listObjects: mock(async () => ({
				objects: [{ key: "existing.txt", size: 10, lastModified: new Date() }],
				prefixes: [],
			})),
		});
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.put(root, "new.txt", Buffer.from("new"));

		const result = await vfs.list(root, "");
		const keys = result.objects.map((o) => o.key).sort();
		expect(keys).toEqual(["existing.txt", "new.txt"]);
	});

	it("excludes tombstoned objects from provider listing", async () => {
		const provider = makeProvider({
			listObjects: mock(async () => ({
				objects: [
					{ key: "alive.txt", size: 1, lastModified: new Date() },
					{ key: "dead.txt", size: 1, lastModified: new Date() },
				],
				prefixes: [],
			})),
		});
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.remove(root, "dead.txt");

		const result = await vfs.list(root, "");
		expect(result.objects.map((o) => o.key)).toEqual(["alive.txt"]);
	});

	it("surfaces VFS writes as sub-prefixes in delimited listing", async () => {
		const provider = makeProvider({
			listObjects: mock(async () => ({ objects: [], prefixes: [] })),
		});
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.put(root, "subdir/file.txt", Buffer.from("x"));

		const result = await vfs.list(root, "", "/");
		expect(result.prefixes).toContain("subdir/");
	});

	it("forwards maxKeys to provider.listObjects", async () => {
		const provider = makeProvider();
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.list(root, "logs/", "/", 42);
		expect(provider.listObjects).toHaveBeenCalledWith(root, "logs/", "/", 42);
	});

	it("does not leak sibling dirIndex entries when prefix has no trailing slash", async () => {
		const provider = makeProvider();
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.put(root, "dir/a.txt", Buffer.from("a"));
		await vfs.put(root, "dir/sub/c.txt", Buffer.from("c"));
		await vfs.put(root, "dir2/b.txt", Buffer.from("b"));

		const result = await vfs.list(root, "dir");
		const keys = result.objects.map((o) => o.key).sort();
		expect(keys).toEqual(["dir/a.txt", "dir/sub/c.txt"]);
		expect(keys).not.toContain("dir2/b.txt");
	});
});

describe("VirtualFS.put / invalidate", () => {
	it("prefers cache.writeDirty over set + markDirty when implemented", async () => {
		const writeDirty = mock(async () => {});
		const cache: CacheStore = {
			...makeCache(),
			writeDirty,
		};
		const vfs = new VirtualFS(makeProvider(), cache);
		await vfs.put(root, "file.txt", Buffer.from("hello"));
		expect(writeDirty).toHaveBeenCalledWith(
			"s3://test-bucket/file.txt",
			root,
			"file.txt",
			Buffer.from("hello"),
		);
		expect(cache.markDirty).not.toHaveBeenCalled();
	});

	it("invalidate clears cache, inode, dirIndex, and tombstone so get/stat re-fetch from provider", async () => {
		const provider = makeProvider({
			getObject: mock(async () => Buffer.from("restored")),
			headObject: mock(async (_r: ParsedRoot, key: string) => ({
				key,
				size: 8,
				lastModified: new Date("2025-03-03"),
				contentType: "text/plain",
				etag: "restored-etag",
			})),
		});
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.put(root, "file.txt", Buffer.from("stale"));

		await vfs.invalidate(root, "file.txt");

		const st = await vfs.stat(root, "file.txt");
		expect(st.etag).toBe("restored-etag");
		expect(st.size).toBe(8);
		const buf = await vfs.get(root, "file.txt");
		expect(buf.toString()).toBe("restored");
	});
});

describe("VirtualFS.copy", () => {
	it("uses server-side copy for same bucket", async () => {
		const provider = makeProvider();
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.copy(root, "src.txt", root, "dst.txt");
		expect(provider.copyObject).toHaveBeenCalledTimes(1);
		expect(provider.getObject).not.toHaveBeenCalled();
	});

	it("uses get+put for cross-scheme copy even with identical bucket names", async () => {
		const gcsRoot: ParsedRoot = {
			scheme: "gs",
			bucket: "test-bucket",
			prefix: "",
			uri: "gs://test-bucket",
		};
		const provider = makeProvider();
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.copy(root, "src.txt", gcsRoot, "dst.txt");
		expect(provider.getObject).toHaveBeenCalledTimes(1);
		expect(provider.putObject).not.toHaveBeenCalled();
		expect(provider.copyObject).not.toHaveBeenCalled();
	});

	it("flushes dirty source entry before server-side copy", async () => {
		const order: string[] = [];
		const provider = makeProvider({
			putObject: mock(async () => {
				order.push("putObject");
			}),
			copyObject: mock(async () => {
				order.push("copyObject");
			}),
		});
		const store = new Map<string, Buffer>();
		let dirty = false;
		const cache: CacheStore = {
			get: mock(async (k: string) => store.get(k) ?? null),
			set: mock(async (k: string, v: Buffer) => {
				store.set(k, v);
			}),
			markDirty: mock(() => {
				dirty = true;
			}),
			isDirty: mock(() => dirty),
			dirtyEntries: mock(() => (dirty ? ["s3://test-bucket/src.txt"] : [])),
			delete: mock(async (k: string) => {
				store.delete(k);
			}),
			clear: mock(async () => {
				store.clear();
				dirty = false;
			}),
			flush: mock(async () => {
				if (dirty) {
					const buf = store.get("s3://test-bucket/src.txt");
					if (buf) await provider.putObject(root, "src.txt", buf);
					dirty = false;
				}
			}),
		};
		const vfs = new VirtualFS(provider, cache);
		await vfs.put(root, "src.txt", Buffer.from("fresh"));
		await vfs.copy(root, "src.txt", root, "dst.txt");
		expect(order).toEqual(["putObject", "copyObject"]);
	});

	it("uses get+put for cross-bucket copy", async () => {
		const root2: ParsedRoot = {
			...root,
			bucket: "other-bucket",
			uri: "s3://other-bucket",
		};
		const provider = makeProvider();
		const vfs = new VirtualFS(provider, makeCache());
		await vfs.copy(root, "src.txt", root2, "dst.txt");
		expect(provider.getObject).toHaveBeenCalledTimes(1);
		expect(provider.copyObject).not.toHaveBeenCalled();
	});
});

describe("VirtualFS.hydrate / persist", () => {
	it("round-trips inode metadata through cache when flushed", async () => {
		const cache = makeCache();
		const vfs1 = new VirtualFS(makeProvider(), cache);
		await vfs1.put(root, "file.txt", Buffer.from("hello"));
		await vfs1.flush();

		// Create a new VFS sharing the same cache and hydrate
		const vfs2 = new VirtualFS(makeProvider(), cache);
		await vfs2.hydrate();

		const st = await vfs2.stat(root, "file.txt");
		expect(st.size).toBe(5);
	});

	it("debounces rapid metadata writes and persists on flush", async () => {
		const cache = makeCache();
		const vfs = new VirtualFS(makeProvider(), cache);
		await vfs.put(root, "a.txt", Buffer.from("a"));
		await vfs.put(root, "b.txt", Buffer.from("b"));
		// Only object sets happened so far (metadata is debounced)
		expect(cache.set).toHaveBeenCalledTimes(2);

		await vfs.flush();
		// flushMetadata writes inodes, dirIndex, tombstones (3 keys)
		expect(cache.set).toHaveBeenCalledTimes(5);
	});

	it("prunes expired tombstones and hydrates both v0.7.x array and v1.0.0 map formats", async () => {
		const store = new Map<string, Buffer>();
		const cache: CacheStore = {
			get: mock(async (k: string) => store.get(k) ?? null),
			set: mock(async (k: string, v: Buffer) => {
				store.set(k, v);
			}),
			markDirty: mock(() => {}),
			isDirty: mock(() => false),
			dirtyEntries: mock(() => []),
			delete: mock(async (k: string) => {
				store.delete(k);
			}),
			clear: mock(async () => {
				store.clear();
			}),
			flush: mock(async () => {}),
		};

		// Expired tombstone (> 5 min old) is pruned on hydrate/get
		store.set(
			"__vfs__/tombstones",
			Buffer.from(
				JSON.stringify({
					"s3://test-bucket/old.txt": Date.now() - 400_000,
					"s3://test-bucket/fresh.txt": Date.now(),
				}),
			),
		);
		const vfsMap = new VirtualFS(makeProvider(), cache);
		await vfsMap.hydrate();
		await expect(vfsMap.stat(root, "old.txt")).resolves.toBeDefined();
		await expect(vfsMap.stat(root, "fresh.txt")).rejects.toThrow(
			"File not found",
		);

		// v0.7.x string[] legacy format stays readable
		store.set(
			"__vfs__/tombstones",
			Buffer.from(JSON.stringify(["s3://test-bucket/legacy.txt"])),
		);
		const vfsLegacy = new VirtualFS(makeProvider(), cache);
		await vfsLegacy.hydrate();
		await expect(vfsLegacy.stat(root, "legacy.txt")).rejects.toThrow(
			"File not found",
		);
	});

	it("hydrate is safe on empty cache (no-op)", async () => {
		const vfs = new VirtualFS(makeProvider(), makeCache());
		await vfs.hydrate(); // should not throw
	});
});

describe("VirtualFS stateless --no-cache mode (PassThroughCache)", () => {
	it("maintains zero overlay state and reflects external provider changes immediately", async () => {
		const { MemoryProvider } = await import("./providers/memory.js");
		const { PassThroughCache } = await import("./cache/passthrough.js");
		const provider = new MemoryProvider();
		const vfs = new VirtualFS(provider, new PassThroughCache());

		// Write via VFS goes directly to provider
		await vfs.put(root, "a.txt", Buffer.from("v1"));
		expect((await provider.getObject(root, "a.txt")).toString()).toBe("v1");

		// External mutation directly in provider is visible without invalidation
		await provider.putObject(root, "a.txt", Buffer.from("v2-external"));
		await provider.putObject(root, "b.txt", Buffer.from("extra"));
		expect((await vfs.get(root, "a.txt")).toString()).toBe("v2-external");
		expect((await vfs.stat(root, "a.txt")).size).toBe(11);
		const listed = await vfs.list(root, "");
		expect(listed.objects.map((o) => o.key).sort()).toEqual(["a.txt", "b.txt"]);

		// Delete via VFS removes from provider without leaving tombstones blocking external recreate
		await vfs.remove(root, "a.txt");
		await expect(vfs.stat(root, "a.txt")).rejects.toThrow();
		await provider.putObject(root, "a.txt", Buffer.from("recreated"));
		expect((await vfs.get(root, "a.txt")).toString()).toBe("recreated");
	});
});
