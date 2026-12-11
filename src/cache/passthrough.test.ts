// src/cache/passthrough.test.ts
import { describe, expect, it, mock } from "bun:test";
import type { ParsedRoot, StorageProvider } from "../providers/interface.js";
import { VirtualFS } from "../vfs.js";
import { PassThroughCache } from "./passthrough.js";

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
			etag: "provider-etag",
		})),
		listObjects: mock(async () => ({ objects: [], prefixes: [] })),
		createPrefix: mock(async () => {}),
		...overrides,
	};
}

describe("PassThroughCache", () => {
	it("is marked as pass-through and performs no-op cache operations", async () => {
		const provider = makeProvider();
		const cache = new PassThroughCache(provider);

		expect(cache.isPassThrough).toBe(true);
		await cache.set("s3://test-bucket/a.txt", Buffer.from("data"));
		cache.markDirty("s3://test-bucket/a.txt", root, "a.txt");
		expect(await cache.get("s3://test-bucket/a.txt")).toBeNull();
		expect(cache.isDirty("s3://test-bucket/a.txt")).toBe(false);
		expect(cache.dirtyEntries()).toEqual([]);
		expect(provider.putObject).not.toHaveBeenCalled();

		await cache.delete("s3://test-bucket/a.txt");
		await cache.clear();
		await cache.flush();
		cache.dispose();
	});

	it("VirtualFS.put awaits provider.putObject directly and propagates errors", async () => {
		const provider = makeProvider({
			putObject: mock(async () => {
				throw new Error("S3 unavailable");
			}),
		});
		const cache = new PassThroughCache();
		const vfs = new VirtualFS(provider, cache);

		await expect(vfs.put(root, "a.txt", Buffer.from("hello"))).rejects.toThrow(
			"S3 unavailable",
		);
		expect(provider.putObject).toHaveBeenCalledTimes(1);
	});

	it("VirtualFS with PassThroughCache skips caching on reads and metadata persistence", async () => {
		const provider = makeProvider();
		const cache = new PassThroughCache();
		const setSpy = mock(cache.set.bind(cache));
		cache.set = setSpy;
		const vfs = new VirtualFS(provider, cache);

		await vfs.put(root, "a.txt", Buffer.from("hello"));
		const read = await vfs.get(root, "b.txt");
		expect(read.toString()).toBe("provider content");
		expect(setSpy).not.toHaveBeenCalled();
	});
});
