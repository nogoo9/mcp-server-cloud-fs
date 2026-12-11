// src/cache/passthrough.ts

import type { ParsedRoot, StorageProvider } from "../providers/interface.js";
import type { CacheStore } from "./interface.js";

/**
 * No-op cache marker for pass-through mode (`--no-cache`).
 *
 * {@link VirtualFS} checks `isPassThrough` to write directly to the provider,
 * await `putObject`, and skip caching on reads. All {@link CacheStore} methods
 * here are stateless no-ops so direct cache calls never buffer or trigger
 * unawaited writes.
 *
 * @category Cache
 */
export class PassThroughCache implements CacheStore {
	readonly isPassThrough = true;

	constructor(readonly provider?: StorageProvider) {}

	async get(_cacheKey: string): Promise<Buffer | null> {
		return null;
	}

	async set(_cacheKey: string, _value: Buffer): Promise<void> {}

	markDirty(_cacheKey: string, _root: ParsedRoot, _key: string): void {}

	isDirty(_cacheKey: string): boolean {
		return false;
	}
	dirtyEntries(): string[] {
		return [];
	}
	async delete(_cacheKey: string): Promise<void> {}
	async clear(): Promise<void> {}
	async flush(): Promise<void> {}
	dispose(): void {}
}
