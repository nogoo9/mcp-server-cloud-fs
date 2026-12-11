// src/cache/redis.test.ts
import { describe, expect, it, mock } from "bun:test";
import type { ParsedRoot, StorageProvider } from "../providers/interface.js";
import { createRedisStore, RedisStore } from "./redis.js";

const mockRoot: ParsedRoot = {
	scheme: "s3",
	bucket: "test-bucket",
	prefix: "",
	uri: "s3://test-bucket",
};
const KEY_A = "s3://test-bucket/a.txt";

function makeProvider(): StorageProvider {
	return {
		getObject: mock(async () => Buffer.from("remote")),
		putObject: mock(async () => {}),
		deleteObject: mock(async () => {}),
		copyObject: mock(async () => {}),
		headObject: mock(async () => ({
			key: "a.txt",
			size: 6,
			lastModified: new Date(),
		})),
		listObjects: mock(async () => ({ objects: [], prefixes: [] })),
		createPrefix: mock(async () => {}),
	};
}

function makeRedisClient(storedValue: Buffer | null = null) {
	const store = new Map<string, Buffer>();
	if (storedValue) store.set(KEY_A, storedValue);
	return {
		getBuffer: mock(async (key: string) => store.get(key) ?? null),
		setex: mock(async (key: string, _ttl: number, value: Buffer) => {
			store.set(key, value);
		}),
		set: mock(async (key: string, value: Buffer) => {
			store.set(key, value);
		}),
		expire: mock(async (_key: string, _ttl: number) => 1),
		del: mock(async (key: string) => {
			store.delete(key);
		}),
		quit: mock(async () => "OK"),
	};
}

describe("RedisStore.get / set", () => {
	it("returns null on miss", async () => {
		const store = new RedisStore(makeProvider(), makeRedisClient(), {
			ttlMs: 60_000,
			syncDebounceMs: 100,
		});
		expect(await store.get(KEY_A)).toBeNull();
	});

	it("returns cached value on hit", async () => {
		const store = new RedisStore(
			makeProvider(),
			makeRedisClient(Buffer.from("cached")),
			{ ttlMs: 60_000, syncDebounceMs: 100 },
		);
		expect((await store.get(KEY_A))?.toString()).toBe("cached");
	});

	it("calls setex with correct TTL seconds", async () => {
		const client = makeRedisClient();
		const store = new RedisStore(makeProvider(), client, {
			ttlMs: 30_000,
			syncDebounceMs: 100,
		});
		await store.set(KEY_A, Buffer.from("data"));
		expect(client.setex).toHaveBeenCalledWith(KEY_A, 30, Buffer.from("data"));
	});

	it("rounds TTL up to nearest second", async () => {
		const client = makeRedisClient();
		const store = new RedisStore(makeProvider(), client, {
			ttlMs: 1_500,
			syncDebounceMs: 100,
		});
		await store.set(KEY_A, Buffer.from("data"));
		expect(client.setex).toHaveBeenCalledWith(KEY_A, 2, Buffer.from("data"));
	});
});

describe("RedisStore.flush / writeDirty / dispose", () => {
	it("flushes dirty entries to provider and applies EXPIRE after upload", async () => {
		const provider = makeProvider();
		const client = makeRedisClient(Buffer.from("content"));
		const store = new RedisStore(provider, client, {
			ttlMs: 30_000,
			syncDebounceMs: 100_000,
		});
		store.markDirty(KEY_A, mockRoot, "a.txt");
		await store.flush();
		expect(provider.putObject).toHaveBeenCalledWith(
			mockRoot,
			"a.txt",
			Buffer.from("content"),
		);
		expect(client.expire).toHaveBeenCalledWith(KEY_A, 30);
		expect(store.isDirty(KEY_A)).toBe(false);
	});

	it("writeDirty writes without TTL via set and falls back to setex when set is absent", async () => {
		const client = makeRedisClient();
		const store = new RedisStore(makeProvider(), client, {
			ttlMs: 30_000,
			syncDebounceMs: 100_000,
		});
		await store.writeDirty(KEY_A, mockRoot, "a.txt", Buffer.from("dirty-val"));
		expect(client.set).toHaveBeenCalledWith(KEY_A, Buffer.from("dirty-val"));
		expect(client.setex).not.toHaveBeenCalled();
		expect(store.isDirty(KEY_A)).toBe(true);
		await store.dispose();

		const minimalClient = {
			getBuffer: mock(async () => null),
			setex: mock(async () => {}),
			del: mock(async () => {}),
		};
		const fallbackStore = new RedisStore(makeProvider(), minimalClient, {
			ttlMs: 15_000,
			syncDebounceMs: 100_000,
		});
		await fallbackStore.writeDirty(
			KEY_A,
			mockRoot,
			"a.txt",
			Buffer.from("fallback"),
		);
		expect(minimalClient.setex).toHaveBeenCalledWith(
			KEY_A,
			15,
			Buffer.from("fallback"),
		);
		await fallbackStore.dispose();
	});

	it("retains failed dirty entry, skips expire, logs error, and retries", async () => {
		let shouldFail = true;
		const provider = makeProvider();
		provider.putObject = mock(async () => {
			if (shouldFail) throw new Error("redis flush failed");
		});
		const client = makeRedisClient();
		const store = new RedisStore(provider, client, {
			ttlMs: 20_000,
			syncDebounceMs: 100_000,
		});
		await store.writeDirty(KEY_A, mockRoot, "a.txt", Buffer.from("important"));

		const errSpy = mock((_msg?: unknown) => {});
		const origErr = console.error;
		console.error = errSpy;
		try {
			await expect(store.flush()).rejects.toThrow("Failed to flush 1");
		} finally {
			console.error = origErr;
		}

		expect(store.isDirty(KEY_A)).toBe(true);
		expect(client.expire).not.toHaveBeenCalled();
		expect(errSpy).toHaveBeenCalledTimes(1);
		const logged = JSON.parse(String(errSpy.mock.calls[0]?.[0])) as Record<
			string,
			unknown
		>;
		expect(logged.store).toBe("redis");
		expect(logged.event).toBe("cache_flush_error");

		shouldFail = false;
		await store.flush();
		expect(store.isDirty(KEY_A)).toBe(false);
		expect(client.expire).toHaveBeenCalledWith(KEY_A, 20);
	});

	it("dispose clears debounce timer and closes redis client", async () => {
		const provider = makeProvider();
		const client = makeRedisClient();
		const store = new RedisStore(provider, client, {
			ttlMs: 60_000,
			syncDebounceMs: 30,
		});
		await store.writeDirty(KEY_A, mockRoot, "a.txt", Buffer.from("x"));
		await store.dispose();
		expect(client.quit).toHaveBeenCalledTimes(1);
		await Bun.sleep(60);
		expect(provider.putObject).not.toHaveBeenCalled();
	});

	it("createRedisStore throws an Error instead of exiting when ioredis is unavailable", async () => {
		await expect(
			createRedisStore(
				makeProvider(),
				"redis://localhost:6379",
				{
					ttlMs: 60_000,
					syncDebounceMs: 100,
				},
				undefined,
				async () => {
					throw new Error("Cannot find module 'ioredis'");
				},
			),
		).rejects.toThrow("ioredis");
	});
});

describe("RedisStore.delete", () => {
	it("calls del and clears dirty flag", async () => {
		const client = makeRedisClient();
		const store = new RedisStore(makeProvider(), client, {
			ttlMs: 60_000,
			syncDebounceMs: 100_000,
		});
		store.markDirty(KEY_A, mockRoot, "a.txt");
		await store.delete(KEY_A);
		expect(client.del).toHaveBeenCalledWith(KEY_A);
		expect(store.isDirty(KEY_A)).toBe(false);
	});
});
