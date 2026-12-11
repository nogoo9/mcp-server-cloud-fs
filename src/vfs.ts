// src/vfs.ts
//
// VirtualFS — FUSE-inspired write-back overlay (or stateless pass-through when cache.isPassThrough is true).
// Provides a coherent filesystem view by overlaying an in-memory inode table,
// directory index, and TTL-pruned tombstone map on top of the backing StorageProvider.
// All tool handlers use this as their single access point.

import { createHash } from "node:crypto";
import type { CacheStore } from "./cache/interface.js";
import { CloudError, CloudErrorCode } from "./errors.js";
import { toCacheKey } from "./path-utils.js";
import { inferContentType } from "./providers/content-type.js";
import type {
	ListResult,
	ObjectInfo,
	ParsedRoot,
	StorageProvider,
} from "./providers/interface.js";

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * Metadata for a single VFS object (analogous to POSIX `stat`).
 *
 * @category Core
 */
export interface VfsStat {
	size: number;
	lastModified: Date;
	contentType?: string;
	/** Content-addressable entity tag (SHA-256 hash). */
	etag?: string;
}

// ── Persistence keys & timings ─────────────────────────────────────────────

const VFS_INODES_KEY = "__vfs__/inodes";
const VFS_DIRINDEX_KEY = "__vfs__/dirIndex";
const VFS_TOMBSTONES_KEY = "__vfs__/tombstones";
const METADATA_PERSIST_DEBOUNCE_MS = 250;
const TOMBSTONE_TTL_MS = 300_000; // 5 minutes

// ── Serialization helpers ──────────────────────────────────────────────────

interface SerializedInode {
	size: number;
	lastModified: string; // ISO 8601
	contentType?: string;
	etag?: string;
}

function serializeInodes(
	inodes: Map<string, VfsStat>,
): Record<string, SerializedInode> {
	const out: Record<string, SerializedInode> = {};
	for (const [k, v] of inodes) {
		out[k] = {
			size: v.size,
			lastModified: v.lastModified.toISOString(),
			...(v.contentType !== undefined && { contentType: v.contentType }),
			...(v.etag !== undefined && { etag: v.etag }),
		};
	}
	return out;
}

function deserializeInodes(
	raw: Record<string, SerializedInode>,
): Map<string, VfsStat> {
	const m = new Map<string, VfsStat>();
	for (const [k, v] of Object.entries(raw)) {
		m.set(k, {
			size: v.size,
			lastModified: new Date(v.lastModified),
			...(v.contentType !== undefined && { contentType: v.contentType }),
			...(v.etag !== undefined && { etag: v.etag }),
		});
	}
	return m;
}

function serializeDirIndex(
	dirIndex: Map<string, Set<string>>,
): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const [k, v] of dirIndex) {
		out[k] = [...v];
	}
	return out;
}

function deserializeDirIndex(
	raw: Record<string, string[]>,
): Map<string, Set<string>> {
	const m = new Map<string, Set<string>>();
	for (const [k, v] of Object.entries(raw)) {
		m.set(k, new Set(v));
	}
	return m;
}

function deserializeTombstones(raw: unknown): Map<string, number> {
	const m = new Map<string, number>();
	const now = Date.now();
	if (Array.isArray(raw)) {
		// Backwards-compatible v0.7.x array format
		for (const ck of raw) {
			if (typeof ck === "string") {
				m.set(ck, now);
			}
		}
		return m;
	}
	if (raw !== null && typeof raw === "object") {
		for (const [ck, deletedAt] of Object.entries(
			raw as Record<string, unknown>,
		)) {
			if (typeof deletedAt === "number" && Number.isFinite(deletedAt)) {
				m.set(ck, deletedAt);
			}
		}
	}
	return m;
}

// ── VirtualFS ──────────────────────────────────────────────────────────────

/**
 * FUSE-inspired write-back overlay filesystem.
 *
 * Provides a coherent filesystem view by overlaying an in-memory inode table,
 * directory index, and TTL-pruned tombstone map on top of the backing {@link StorageProvider}.
 * When backed by {@link PassThroughCache} (`--no-cache`), operates as a purely stateless
 * pass-through to the underlying {@link StorageProvider} with zero overlay state.
 *
 * @example
 * ```ts
 * const vfs = new VirtualFS(provider, cacheStore);
 * await vfs.hydrate();
 * await vfs.put(root, "hello.txt", Buffer.from("world"));
 * const content = await vfs.get(root, "hello.txt");
 * ```
 *
 * @category Core
 */
export class VirtualFS {
	/** Inode overlay: cacheKey → stat for every object written through this VFS. */
	private inodes = new Map<string, VfsStat>();

	/** Directory index: dirKey → set of object keys known to exist under that dir prefix. */
	private dirIndex = new Map<string, Set<string>>();

	/** Tombstones: cacheKey → deletion timestamp (ms) for objects removed through this VFS. */
	private tombstones = new Map<string, number>();

	private persistTimer: ReturnType<typeof setTimeout> | null = null;
	private persistDirty = false;

	constructor(
		private readonly provider: StorageProvider,
		private readonly cache: CacheStore,
	) {}

	// ── Hydration ────────────────────────────────────────────────────────

	/**
	 * Load persisted VFS metadata from the CacheStore.
	 * No-op in stateless pass-through (`--no-cache`) mode.
	 */
	async hydrate(): Promise<void> {
		if (this.cache.isPassThrough) return;

		const [rawInodes, rawDirIndex, rawTombstones] = await Promise.all([
			this.cache.get(VFS_INODES_KEY),
			this.cache.get(VFS_DIRINDEX_KEY),
			this.cache.get(VFS_TOMBSTONES_KEY),
		]);

		if (rawInodes !== null) {
			try {
				const parsed = JSON.parse(rawInodes.toString("utf8")) as Record<
					string,
					SerializedInode
				>;
				this.inodes = deserializeInodes(parsed);
			} catch {
				// Corrupted — start fresh
			}
		}

		if (rawDirIndex !== null) {
			try {
				const parsed = JSON.parse(rawDirIndex.toString("utf8")) as Record<
					string,
					string[]
				>;
				this.dirIndex = deserializeDirIndex(parsed);
			} catch {
				// Corrupted — start fresh
			}
		}

		if (rawTombstones !== null) {
			try {
				const parsed: unknown = JSON.parse(rawTombstones.toString("utf8"));
				this.tombstones = deserializeTombstones(parsed);
				this.pruneExpiredTombstones();
			} catch {
				// Corrupted — start fresh
			}
		}
	}

	// ── Read operations ──────────────────────────────────────────────────

	/**
	 * Read file content. Cache-first, then provider fallback.
	 * Throws if the object is tombstoned and not in cache.
	 */
	async get(
		root: ParsedRoot,
		key: string,
		range?: { startByte: number; endByte?: number },
	): Promise<Buffer> {
		if (this.cache.isPassThrough) {
			return this.provider.getObject(root, key, range);
		}

		const ck = toCacheKey(root, key);

		// Cache hit (includes unflushed writes)
		const cached = await this.cache.get(ck);
		if (cached !== null) {
			if (range) {
				return cached.subarray(
					range.startByte,
					range.endByte !== undefined ? range.endByte + 1 : undefined,
				);
			}
			return cached;
		}

		// Tombstoned and not in cache → gone
		if (this.isTombstoned(ck)) {
			throw new Error(`File not found: ${root.scheme}://${root.bucket}/${key}`);
		}

		// Provider fallback
		const buffer = await this.provider.getObject(root, key, range);
		// Only cache full reads (not ranged)
		if (!range) {
			await this.cache.set(ck, buffer);
			const contentType = await inferContentType(key, buffer);
			const etag = createHash("sha256").update(buffer).digest("hex");
			this.inodes.set(ck, {
				size: buffer.length,
				lastModified: new Date(),
				contentType,
				etag,
			});
		}
		return buffer;
	}

	/**
	 * Return stat (metadata) for an object.
	 * Resolution order: inode overlay → cache content + headObject → provider headObject.
	 */
	async stat(root: ParsedRoot, key: string): Promise<VfsStat> {
		if (this.cache.isPassThrough) {
			const info = await this.provider.headObject(root, key);
			const result: VfsStat = {
				size: info.size,
				lastModified: info.lastModified,
			};
			if (info.contentType !== undefined) result.contentType = info.contentType;
			if (info.etag !== undefined) result.etag = info.etag;
			return result;
		}

		const ck = toCacheKey(root, key);

		if (this.isTombstoned(ck)) {
			throw new Error(`File not found: ${root.scheme}://${root.bucket}/${key}`);
		}

		// 1. Inode overlay (populated by put / copy / get)
		const inode = this.inodes.get(ck);
		if (inode) return inode;

		// 2. Derive from cached content (query provider headObject when clean for authoritative metadata)
		const cached = await this.cache.get(ck);
		if (cached !== null) {
			const etag = createHash("sha256").update(cached).digest("hex");
			const contentType = await inferContentType(key, cached);
			if (!this.cache.isDirty(ck)) {
				try {
					const info = await this.provider.headObject(root, key);
					return {
						size: cached.length,
						lastModified: info.lastModified,
						contentType: info.contentType ?? contentType,
						etag: info.etag ?? etag,
					};
				} catch (err) {
					const isNotFound =
						(err instanceof CloudError &&
							err.code === CloudErrorCode.OBJECT_NOT_FOUND) ||
						(err instanceof Error && err.message.startsWith("File not found:"));
					if (!isNotFound) {
						throw err;
					}
				}
			}
			return {
				size: cached.length,
				lastModified: new Date(),
				contentType,
				etag,
			};
		}

		// 3. Provider fallback
		const info = await this.provider.headObject(root, key);
		const result: VfsStat = {
			size: info.size,
			lastModified: info.lastModified,
		};
		if (info.contentType !== undefined) result.contentType = info.contentType;
		if (info.etag !== undefined) result.etag = info.etag;
		return result;
	}

	/**
	 * List objects under a prefix. Merges the provider's listing with the
	 * VFS directory index overlay (pending writes) and removes tombstoned entries.
	 */
	async list(
		root: ParsedRoot,
		prefix: string,
		delimiter?: string,
		maxKeys?: number,
	): Promise<ListResult> {
		const providerResult = await this.provider.listObjects(
			root,
			prefix,
			delimiter,
			maxKeys,
		);

		if (this.cache.isPassThrough) {
			return providerResult;
		}

		this.pruneExpiredTombstones();

		// Build a mutable copy filtering active tombstones
		const objectMap = new Map<string, ObjectInfo>();
		for (const obj of providerResult.objects) {
			const ck = toCacheKey(root, obj.key);
			if (!this.tombstones.has(ck)) {
				objectMap.set(obj.key, obj);
			}
		}

		const prefixSet = new Set(providerResult.prefixes);

		// 2. Overlay dirIndex entries matching this prefix
		const dk = this.dirKey(root, prefix);
		const overlayKeys = this.dirIndex.get(dk);
		if (overlayKeys) {
			for (const objKey of overlayKeys) {
				const ck = toCacheKey(root, objKey);
				if (this.tombstones.has(ck)) continue;

				if (delimiter) {
					const rest = objKey.slice(prefix.length);
					const slashIdx = rest.indexOf(delimiter);
					if (slashIdx >= 0) {
						prefixSet.add(prefix + rest.slice(0, slashIdx + 1));
					} else if (!objectMap.has(objKey)) {
						const inode = this.inodes.get(ck);
						const obj: ObjectInfo = {
							key: objKey,
							size: inode?.size ?? 0,
							lastModified: inode?.lastModified ?? new Date(),
						};
						if (inode?.contentType !== undefined)
							obj.contentType = inode.contentType;
						objectMap.set(objKey, obj);
					}
				} else if (!objectMap.has(objKey)) {
					const inode = this.inodes.get(ck);
					const obj: ObjectInfo = {
						key: objKey,
						size: inode?.size ?? 0,
						lastModified: inode?.lastModified ?? new Date(),
					};
					if (inode?.contentType !== undefined)
						obj.contentType = inode.contentType;
					objectMap.set(objKey, obj);
				}
			}
		}

		// Also check nested dirIndex entries under a directory boundary
		const dkBoundary = dk.endsWith("/") ? dk : `${dk}/`;
		for (const [dKey, keys] of this.dirIndex) {
			if (dKey === dk) continue;
			if (!dKey.startsWith(dkBoundary)) continue;
			for (const objKey of keys) {
				const ck = toCacheKey(root, objKey);
				if (this.tombstones.has(ck)) continue;

				if (delimiter) {
					const rest = objKey.slice(prefix.length);
					const slashIdx = rest.indexOf(delimiter);
					if (slashIdx >= 0) {
						prefixSet.add(prefix + rest.slice(0, slashIdx + 1));
					} else if (!objectMap.has(objKey)) {
						const inode = this.inodes.get(ck);
						const obj: ObjectInfo = {
							key: objKey,
							size: inode?.size ?? 0,
							lastModified: inode?.lastModified ?? new Date(),
						};
						if (inode?.contentType !== undefined)
							obj.contentType = inode.contentType;
						objectMap.set(objKey, obj);
					}
				} else if (!objectMap.has(objKey)) {
					const inode = this.inodes.get(ck);
					const obj: ObjectInfo = {
						key: objKey,
						size: inode?.size ?? 0,
						lastModified: inode?.lastModified ?? new Date(),
					};
					if (inode?.contentType !== undefined)
						obj.contentType = inode.contentType;
					objectMap.set(objKey, obj);
				}
			}
		}

		return {
			objects: [...objectMap.values()],
			prefixes: [...prefixSet],
		};
	}

	// ── Write operations ─────────────────────────────────────────────────

	/**
	 * Write content into the VFS. Immediately visible to stat, list, and get.
	 * In pass-through mode (`--no-cache`), writes directly to the provider with zero overlay state.
	 */
	async put(
		root: ParsedRoot,
		key: string,
		buffer: Buffer,
		contentType?: string,
	): Promise<void> {
		if (this.cache.isPassThrough) {
			await this.provider.putObject(root, key, buffer);
			return;
		}

		const ck = toCacheKey(root, key);

		if (this.cache.writeDirty) {
			await this.cache.writeDirty(ck, root, key, buffer);
		} else {
			await this.cache.set(ck, buffer);
			this.cache.markDirty(ck, root, key);
		}

		const etag = createHash("sha256").update(buffer).digest("hex");

		this.inodes.set(ck, {
			size: buffer.length,
			lastModified: new Date(),
			...(contentType !== undefined && { contentType }),
			etag,
		});

		this.registerInDirIndex(root, key);
		this.tombstones.delete(ck);

		this.schedulePersistMetadata();
	}

	/**
	 * Invalidate cached content and VFS overlay state for a single key
	 * (for example after an external mutation such as version restore).
	 */
	async invalidate(root: ParsedRoot, key: string): Promise<void> {
		if (this.cache.isPassThrough) return;

		const ck = toCacheKey(root, key);
		await this.cache.delete(ck);
		this.inodes.delete(ck);
		this.removeFromDirIndex(root, key);
		this.tombstones.delete(ck);
		this.schedulePersistMetadata();
	}

	/**
	 * Remove an object. Deletes from provider and tombstones in VFS (unless stateless).
	 */
	async remove(root: ParsedRoot, key: string): Promise<void> {
		if (this.cache.isPassThrough) {
			await this.provider.deleteObject(root, key);
			return;
		}

		const ck = toCacheKey(root, key);

		await this.provider.deleteObject(root, key);
		await this.cache.delete(ck);

		this.tombstones.set(ck, Date.now());
		this.inodes.delete(ck);
		this.removeFromDirIndex(root, key);

		this.schedulePersistMetadata();
	}

	/**
	 * Copy an object. Same-scheme and same-bucket uses server-side copy; cross-bucket uses get+put.
	 */
	async copy(
		srcRoot: ParsedRoot,
		srcKey: string,
		dstRoot: ParsedRoot,
		dstKey: string,
	): Promise<void> {
		if (this.cache.isPassThrough) {
			if (
				srcRoot.scheme === dstRoot.scheme &&
				srcRoot.bucket === dstRoot.bucket
			) {
				await this.provider.copyObject(srcRoot, srcKey, dstKey);
			} else {
				const buffer = await this.provider.getObject(srcRoot, srcKey);
				await this.provider.putObject(dstRoot, dstKey, buffer);
			}
			return;
		}

		if (
			srcRoot.scheme === dstRoot.scheme &&
			srcRoot.bucket === dstRoot.bucket
		) {
			const srcCk = toCacheKey(srcRoot, srcKey);
			if (this.cache.isDirty(srcCk)) {
				await this.cache.flush();
			}

			await this.provider.copyObject(srcRoot, srcKey, dstKey);
			const dstCk = toCacheKey(dstRoot, dstKey);

			const srcInode = this.inodes.get(srcCk);
			if (srcInode) {
				this.inodes.set(dstCk, { ...srcInode, lastModified: new Date() });
			}

			await this.cache.delete(dstCk);
			this.tombstones.delete(dstCk);
			this.registerInDirIndex(dstRoot, dstKey);

			this.schedulePersistMetadata();
		} else {
			const buffer = await this.get(srcRoot, srcKey);
			await this.put(dstRoot, dstKey, buffer);
		}
	}

	/**
	 * Create a directory prefix placeholder in the provider and register it in the VFS.
	 */
	async createPrefix(root: ParsedRoot, prefix: string): Promise<void> {
		await this.provider.createPrefix(root, prefix);
		if (this.cache.isPassThrough) return;

		const dk = this.dirKey(root, prefix.endsWith("/") ? prefix : `${prefix}/`);
		if (!this.dirIndex.has(dk)) {
			this.dirIndex.set(dk, new Set());
		}
		this.schedulePersistMetadata();
	}

	/**
	 * Flush all dirty cache entries and pending VFS metadata to persistence.
	 * Called on graceful shutdown or explicit synchronization.
	 */
	async flush(): Promise<void> {
		await this.cache.flush();
		await this.flushMetadata();
	}

	// ── Persistence & Tombstone Pruning ──────────────────────────────────

	private pruneExpiredTombstones(now = Date.now()): void {
		for (const [ck, deletedAt] of this.tombstones) {
			if (now - deletedAt > TOMBSTONE_TTL_MS) {
				this.tombstones.delete(ck);
			}
		}
	}

	private isTombstoned(ck: string): boolean {
		const deletedAt = this.tombstones.get(ck);
		if (deletedAt === undefined) return false;
		if (Date.now() - deletedAt > TOMBSTONE_TTL_MS) {
			this.tombstones.delete(ck);
			return false;
		}
		return true;
	}

	private schedulePersistMetadata(): void {
		if (this.cache.isPassThrough) return;
		this.persistDirty = true;
		if (this.persistTimer !== null) {
			clearTimeout(this.persistTimer);
		}
		this.persistTimer = setTimeout(() => {
			void this.flushMetadata();
		}, METADATA_PERSIST_DEBOUNCE_MS);
		if ("unref" in this.persistTimer) {
			(this.persistTimer as NodeJS.Timeout).unref();
		}
	}

	/**
	 * Serialize the inode table, dirIndex, and tombstones into the CacheStore.
	 */
	private async flushMetadata(): Promise<void> {
		if (this.persistTimer !== null) {
			clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
		if (!this.persistDirty || this.cache.isPassThrough) return;
		this.persistDirty = false;
		this.pruneExpiredTombstones();

		await Promise.all([
			this.cache.set(
				VFS_INODES_KEY,
				Buffer.from(JSON.stringify(serializeInodes(this.inodes))),
			),
			this.cache.set(
				VFS_DIRINDEX_KEY,
				Buffer.from(JSON.stringify(serializeDirIndex(this.dirIndex))),
			),
			this.cache.set(
				VFS_TOMBSTONES_KEY,
				Buffer.from(JSON.stringify(Object.fromEntries(this.tombstones))),
			),
		]);
	}

	// ── Internals ────────────────────────────────────────────────────────

	/** Build a dirIndex key for a given root + prefix. */
	private dirKey(root: ParsedRoot, prefix: string): string {
		return `${root.scheme}://${root.bucket}/${prefix}`;
	}

	/**
	 * Register an object key in the directory index under its parent prefix.
	 */
	private registerInDirIndex(root: ParsedRoot, key: string): void {
		const lastSlash = key.lastIndexOf("/");
		const parentPrefix = lastSlash >= 0 ? key.slice(0, lastSlash + 1) : "";
		const dk = this.dirKey(root, parentPrefix);

		let set = this.dirIndex.get(dk);
		if (!set) {
			set = new Set();
			this.dirIndex.set(dk, set);
		}
		set.add(key);
	}

	/**
	 * Remove an object key from the directory index.
	 */
	private removeFromDirIndex(root: ParsedRoot, key: string): void {
		const lastSlash = key.lastIndexOf("/");
		const parentPrefix = lastSlash >= 0 ? key.slice(0, lastSlash + 1) : "";
		const dk = this.dirKey(root, parentPrefix);

		const set = this.dirIndex.get(dk);
		if (set) {
			set.delete(key);
			if (set.size === 0) this.dirIndex.delete(dk);
		}
	}
}
