// src/providers/gcs.test.ts
import { describe, expect, it } from "bun:test";
import { CloudError, CloudErrorCode } from "../errors.js";
import { GcsProvider } from "./gcs.js";
import type { ParsedRoot } from "./interface.js";

const ROOT: ParsedRoot = {
	scheme: "gs",
	bucket: "test-bucket",
	prefix: "",
	uri: "gs://test-bucket",
};

function makeProviderWithStorage(mockStorage: unknown): GcsProvider {
	const provider = new GcsProvider({ projectId: "test-project" });
	(provider as unknown as { storage: unknown }).storage = mockStorage;
	return provider;
}

describe("GcsProvider unit behavior", () => {
	it("returns etag from headObject and enforces maxKeys in listObjects", async () => {
		let capturedQuery: Record<string, unknown> | undefined;
		const provider = makeProviderWithStorage({
			bucket: () => ({
				file: () => ({
					getMetadata: async () => [
						{
							size: "14",
							contentType: "application/json",
							updated: "2026-01-01T00:00:00Z",
							etag: "CMjE7YcDEAE=",
						},
					],
				}),
				getFiles: async (query: Record<string, unknown>) => {
					capturedQuery = query;
					return [
						[
							{ name: "a/1.txt", metadata: { size: "1" } },
							{ name: "a/2.txt", metadata: { size: "2" } },
							{ name: "a/3.txt", metadata: { size: "3" } },
						],
						null,
						{ prefixes: [] },
					];
				},
			}),
		});

		const info = await provider.headObject(ROOT, "data.json");
		expect(info.etag).toBe("CMjE7YcDEAE=");
		expect(info.size).toBe(14);

		const listing = await provider.listObjects(ROOT, "a/", undefined, 2);
		expect(capturedQuery?.maxResults).toBe(2);
		expect(capturedQuery?.autoPaginate).toBe(false);
		expect(listing.objects).toHaveLength(2);
	});

	it("maps SDK errors via mapGcsError across ensureBucket, write, head, copy, delete, list, and createPrefix", async () => {
		const notFound = Object.assign(new Error("No object"), { code: 404 });
		const denied = Object.assign(new Error("Forbidden"), { code: 403 });
		const bucketNotFound = Object.assign(new Error("No such bucket"), {
			code: 404,
		});

		const provider = makeProviderWithStorage({
			bucket: () => ({
				exists: async () => {
					throw bucketNotFound;
				},
				getFiles: async () => {
					throw denied;
				},
				file: () => ({
					save: async () => {
						throw denied;
					},
					delete: async () => {
						throw notFound;
					},
					copy: async () => {
						throw notFound;
					},
					getMetadata: async () => {
						throw notFound;
					},
				}),
			}),
		});

		await expect(provider.ensureBucket("test-bucket")).rejects.toMatchObject({
			code: CloudErrorCode.BUCKET_NOT_FOUND,
		});
		await expect(
			provider.putObject(ROOT, "a.txt", Buffer.from("x")),
		).rejects.toMatchObject({ code: CloudErrorCode.PERMISSION_DENIED });
		await expect(provider.deleteObject(ROOT, "a.txt")).rejects.toMatchObject({
			code: CloudErrorCode.OBJECT_NOT_FOUND,
		});
		await expect(
			provider.copyObject(ROOT, "a.txt", "b.txt"),
		).rejects.toMatchObject({ code: CloudErrorCode.OBJECT_NOT_FOUND });
		await expect(provider.headObject(ROOT, "a.txt")).rejects.toThrow(
			CloudError,
		);
		await expect(provider.listObjects(ROOT, "a/")).rejects.toMatchObject({
			code: CloudErrorCode.PERMISSION_DENIED,
		});
		await expect(provider.createPrefix(ROOT, "sub")).rejects.toMatchObject({
			code: CloudErrorCode.PERMISSION_DENIED,
		});
	});
});
