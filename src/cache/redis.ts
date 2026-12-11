// src/cache/redis.ts

import type { ParsedRoot, StorageProvider } from "../providers/interface.js";
import type { CacheStore } from "./interface.js";

interface DirtyMeta {
	root: ParsedRoot;
	key: string;
}

export interface RedisClient {
	getBuffer(key: string): Promise<Buffer | null>;
	setex(key: string, ttlSeconds: number, value: Buffer): Promise<unknown>;
	set?(key: string, value: Buffer): Promise<unknown>;
	expire?(key: string, ttlSeconds: number): Promise<unknown>;
	del(key: string): Promise<unknown>;
	quit?(): Promise<unknown>;
}

/**
 * Redis-backed cache store using ioredis.
 *
 * Uses Redis `SETEX` for TTL-based storage with debounced write-back.
 * Requires ioredis as an optional peer dependency — use {@link createRedisStore}
 * to construct with automatic dependency checking.
 *
 * @category Cache
 */
export class RedisStore implements CacheStore {
	private readonly dirtyMap = new Map<string, DirtyMeta>();
	private debounceTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly provider: StorageProvider,
		private readonly client: RedisClient,
		private readonly opts: { ttlMs: number; syncDebounceMs: number },
	) {}

	async get(cacheKey: string): Promise<Buffer | null> {
		return this.client.getBuffer(cacheKey);
	}

	async set(cacheKey: string, value: Buffer): Promise<void> {
		const ttlSeconds = Math.ceil(this.opts.ttlMs / 1000);
		await this.client.setex(cacheKey, ttlSeconds, value);
	}

	async writeDirty(
		cacheKey: string,
		root: ParsedRoot,
		key: string,
		value: Buffer,
	): Promise<void> {
		if (this.client.set) {
			await this.client.set(cacheKey, value);
		} else {
			const ttlSeconds = Math.ceil(this.opts.ttlMs / 1000);
			await this.client.setex(cacheKey, ttlSeconds, value);
		}
		this.markDirty(cacheKey, root, key);
	}

	markDirty(cacheKey: string, root: ParsedRoot, key: string): void {
		this.dirtyMap.set(cacheKey, { root, key });
		this.scheduleFlush();
	}

	isDirty(cacheKey: string): boolean {
		return this.dirtyMap.has(cacheKey);
	}

	dirtyEntries(): string[] {
		return [...this.dirtyMap.keys()];
	}

	async delete(cacheKey: string): Promise<void> {
		this.dirtyMap.delete(cacheKey);
		await this.client.del(cacheKey);
	}

	async clear(): Promise<void> {
		this.dirtyMap.clear();
		if (this.debounceTimer !== null) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
	}

	async flush(): Promise<void> {
		if (this.debounceTimer !== null) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		const failed = await this.doFlush();
		if (failed.length > 0) {
			throw new Error(
				`Failed to flush ${failed.length} dirty cache entries: ${failed.join(", ")}`,
			);
		}
	}

	/** Cancels the debounce timer and closes the Redis connection if supported. */
	async dispose(): Promise<void> {
		if (this.debounceTimer !== null) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		await this.client.quit?.();
	}

	private scheduleFlush(): void {
		if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = null;
			void this.doFlush();
		}, this.opts.syncDebounceMs);
	}

	private async doFlush(): Promise<string[]> {
		const entries = [...this.dirtyMap.entries()];
		const failed: string[] = [];
		const ttlSeconds = Math.ceil(this.opts.ttlMs / 1000);
		await Promise.allSettled(
			entries.map(async ([cacheKey, meta]) => {
				try {
					const buffer = await this.get(cacheKey);
					if (buffer !== null) {
						await this.provider.putObject(meta.root, meta.key, buffer);
					}
					if (this.dirtyMap.get(cacheKey) === meta) {
						this.dirtyMap.delete(cacheKey);
						try {
							await this.client.expire?.(cacheKey, ttlSeconds);
						} catch {
							// Upload already succeeded; ignore best-effort TTL re-application error
						}
					}
				} catch (err) {
					failed.push(cacheKey);
					console.error(
						JSON.stringify({
							timestamp: new Date().toISOString(),
							level: "error",
							event: "cache_flush_error",
							store: "redis",
							cacheKey,
							key: meta.key,
							error: err instanceof Error ? err.message : String(err),
						}),
					);
				}
			}),
		);
		return failed;
	}
}

/**
 * Loads ioredis at runtime (optional peer dep) and returns a RedisStore.
 * Throws an Error with install instructions if ioredis is not installed.
 *
 * @param caPem - Custom CA certificate (PEM) for TLS verification. Only used
 *   when `redisUrl` starts with `rediss://` and a private/self-signed CA is
 *   in use. For public CAs, `rediss://` alone is sufficient.
 */
export async function createRedisStore(
	provider: StorageProvider,
	redisUrl: string,
	opts: { ttlMs: number; syncDebounceMs: number },
	caPem?: Buffer,
	importIoredis: () => Promise<{
		default: new (
			url: string,
			options?: Record<string, unknown>,
		) => RedisClient;
	}> = () => import("ioredis"),
): Promise<RedisStore> {
	let ioredis: {
		default: new (
			url: string,
			options?: Record<string, unknown>,
		) => RedisClient;
	};
	try {
		ioredis = await importIoredis();
	} catch (err) {
		throw new Error(
			"--cache-store redis requires ioredis. Install it: bun add ioredis",
			{ cause: err },
		);
	}
	const tlsOptions =
		caPem && redisUrl.startsWith("rediss://") ? { tls: { ca: caPem } } : {};
	const client = new ioredis.default(redisUrl, tlsOptions);
	return new RedisStore(provider, client, opts);
}
