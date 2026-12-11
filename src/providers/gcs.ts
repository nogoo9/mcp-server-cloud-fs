// src/providers/gcs.ts

import { type SaveOptions, Storage } from "@google-cloud/storage";
import { mapGcsError } from "../errors.js";
import { inferContentType } from "./content-type.js";
import type {
	ListResult,
	ObjectInfo,
	ParsedRoot,
	StorageProvider,
} from "./interface.js";

/**
 * Google Cloud Storage provider using the official GCS SDK.
 *
 * URI format: `gs://bucket-name/optional-prefix`
 *
 * Supports project-scoped access, custom API endpoints (for emulators),
 * and configurable save options.
 *
 * @category Providers
 */
export class GcsProvider implements StorageProvider {
	private readonly storage: Storage;
	/** Default options merged into every `.save()` call. */
	private readonly defaultSaveOptions: SaveOptions;

	constructor(opts: {
		projectId?: string;
		keyFilename?: string;
		apiEndpoint?: string;
		/** Override defaults for every `save()` call (e.g. `{ validation: false }`). */
		saveOptions?: SaveOptions;
	}) {
		this.storage = new Storage({
			...(opts.projectId !== undefined && { projectId: opts.projectId }),
			...(opts.keyFilename !== undefined && { keyFilename: opts.keyFilename }),
			...(opts.apiEndpoint !== undefined && { apiEndpoint: opts.apiEndpoint }),
		});

		this.defaultSaveOptions = opts.saveOptions ?? {};
	}

	async ensureBucket(bucketName: string): Promise<void> {
		try {
			const bucket = this.storage.bucket(bucketName);
			const [exists] = await bucket.exists();
			if (!exists) await bucket.create();
		} catch (err: unknown) {
			mapGcsError(err, bucketName);
		}
	}

	async getObject(
		root: ParsedRoot,
		key: string,
		range?: { startByte: number; endByte?: number },
	): Promise<Buffer> {
		const file = this.storage.bucket(root.bucket).file(key);
		try {
			let content: Buffer;
			if (range !== undefined) {
				const downloadOpts: { start: number; end?: number } = {
					start: range.startByte,
				};
				if (range.endByte !== undefined) downloadOpts.end = range.endByte;
				const [data] = await file.download(downloadOpts);
				content = data;
			} else {
				const [data] = await file.download();
				content = data;
			}
			return content;
		} catch (err: unknown) {
			mapGcsError(err, root.bucket, key);
		}
	}

	async putObject(
		root: ParsedRoot,
		key: string,
		content: Buffer,
	): Promise<void> {
		try {
			await this.storage
				.bucket(root.bucket)
				.file(key)
				.save(content, {
					contentType: await inferContentType(key, content),
					...this.defaultSaveOptions,
				});
		} catch (err: unknown) {
			mapGcsError(err, root.bucket, key);
		}
	}

	async deleteObject(root: ParsedRoot, key: string): Promise<void> {
		try {
			await this.storage.bucket(root.bucket).file(key).delete();
		} catch (err: unknown) {
			mapGcsError(err, root.bucket, key);
		}
	}

	async copyObject(
		root: ParsedRoot,
		srcKey: string,
		dstKey: string,
	): Promise<void> {
		try {
			await this.storage
				.bucket(root.bucket)
				.file(srcKey)
				.copy(this.storage.bucket(root.bucket).file(dstKey));
		} catch (err: unknown) {
			mapGcsError(err, root.bucket, srcKey);
		}
	}

	async headObject(root: ParsedRoot, key: string): Promise<ObjectInfo> {
		try {
			const [metadata] = await this.storage
				.bucket(root.bucket)
				.file(key)
				.getMetadata();
			const size = Number(metadata.size ?? 0);
			const updated = metadata.updated;
			const timeCreated = metadata.timeCreated;
			const lastModified =
				updated !== undefined
					? new Date(String(updated))
					: timeCreated !== undefined
						? new Date(String(timeCreated))
						: new Date();
			const result: ObjectInfo = { key, size, lastModified };
			const ct = metadata.contentType;
			if (ct !== undefined) result.contentType = String(ct);
			if (metadata.etag !== undefined) result.etag = String(metadata.etag);
			return result;
		} catch (err: unknown) {
			mapGcsError(err, root.bucket, key);
		}
	}

	async listObjects(
		root: ParsedRoot,
		prefix: string,
		delimiter?: string,
		maxKeys?: number,
	): Promise<ListResult> {
		const query: {
			autoPaginate: boolean;
			prefix?: string;
			delimiter?: string;
			maxResults?: number;
		} = {
			autoPaginate: maxKeys === undefined,
		};
		if (prefix) query.prefix = prefix;
		if (delimiter !== undefined) query.delimiter = delimiter;
		if (maxKeys !== undefined) query.maxResults = maxKeys;

		try {
			const [files, , apiResp] = await this.storage
				.bucket(root.bucket)
				.getFiles(query);

			const slicedFiles =
				maxKeys !== undefined && files.length > maxKeys
					? files.slice(0, maxKeys)
					: files;
			const objects: ObjectInfo[] = slicedFiles.map((f) => {
				const size = Number(f.metadata.size ?? 0);
				const updated = f.metadata.updated;
				const timeCreated = f.metadata.timeCreated;
				const lastModified =
					updated !== undefined
						? new Date(String(updated))
						: timeCreated !== undefined
							? new Date(String(timeCreated))
							: new Date();
				const obj: ObjectInfo = { key: f.name, size, lastModified };
				const ct = f.metadata.contentType;
				if (ct !== undefined) obj.contentType = String(ct);
				return obj;
			});

			const prefixes =
				(apiResp as { prefixes?: string[] } | null)?.prefixes ?? [];

			return { objects, prefixes };
		} catch (err: unknown) {
			mapGcsError(err, root.bucket, prefix || undefined);
		}
	}

	async createPrefix(root: ParsedRoot, prefix: string): Promise<void> {
		const key = prefix.endsWith("/") ? prefix : `${prefix}/`;
		// Use a 1-byte placeholder — 0-byte uploads can trigger checksum edge cases
		// in some GCS emulators.
		await this.putObject(root, key, Buffer.alloc(1));
	}
}
