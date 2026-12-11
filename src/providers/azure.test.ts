// src/providers/azure.test.ts
import { describe, expect, it } from "bun:test";
import { CloudError, CloudErrorCode } from "../errors.js";
import { AzureProvider } from "./azure.js";
import type { ParsedRoot } from "./interface.js";

const ROOT: ParsedRoot = {
	scheme: "az",
	bucket: "test-container",
	prefix: "",
	uri: "az://test-container",
};

function makeProviderWithClient(mockClient: unknown): AzureProvider {
	const provider = new AzureProvider({
		accountName: "acct",
		accountKey: Buffer.from("secret-key").toString("base64"),
	});
	(provider as unknown as { client: unknown }).client = mockClient;
	return provider;
}

describe("AzureProvider unit behavior", () => {
	it("throws actionable @azure/identity error via createRequire instead of ESM require crash", () => {
		expect(() => new AzureProvider({ accountName: "acct" })).toThrow(
			"@azure/identity is required",
		);
	});

	it("returns etag from headObject and enforces maxKeys in listObjects", async () => {
		const provider = makeProviderWithClient({
			getContainerClient: () => ({
				getBlobClient: () => ({
					getProperties: async () => ({
						contentLength: 9,
						contentType: "text/plain",
						lastModified: new Date("2026-01-01T00:00:00Z"),
						etag: "0x8DC123",
					}),
				}),
				listBlobsFlat: async function* () {
					yield {
						name: "a/1.txt",
						properties: { contentLength: 1, lastModified: new Date() },
					};
					yield {
						name: "a/2.txt",
						properties: { contentLength: 2, lastModified: new Date() },
					};
					yield {
						name: "a/3.txt",
						properties: { contentLength: 3, lastModified: new Date() },
					};
				},
			}),
		});

		const info = await provider.headObject(ROOT, "a/1.txt");
		expect(info.etag).toBe("0x8DC123");

		const listing = await provider.listObjects(ROOT, "a/", undefined, 2);
		expect(listing.objects).toHaveLength(2);
	});

	it("maps SDK errors via mapAzureError across ensureContainer, write, head, copy, delete, list", async () => {
		const denied = Object.assign(new Error("Forbidden"), { statusCode: 403 });
		const notFound = Object.assign(new Error("Missing"), { statusCode: 404 });
		const containerNotFound = Object.assign(new Error("No container"), {
			statusCode: 404,
			code: "ContainerNotFound",
		});

		const providerDenied = makeProviderWithClient({
			getContainerClient: () => ({
				createIfNotExists: async () => {
					throw containerNotFound;
				},
				getBlockBlobClient: () => ({
					upload: async () => {
						throw denied;
					},
				}),
				getBlobClient: () => ({
					url: "https://acct.blob.core.windows.net/c/k",
					delete: async () => {
						throw denied;
					},
					getProperties: async () => {
						throw notFound;
					},
					beginCopyFromURL: async () => {
						throw notFound;
					},
				}),
				listBlobsFlat: async function* () {
					yield { name: "x", properties: {} };
					throw denied;
				},
			}),
		});

		await expect(
			providerDenied.ensureContainer("test-container"),
		).rejects.toMatchObject({ code: CloudErrorCode.BUCKET_NOT_FOUND });
		await expect(
			providerDenied.putObject(ROOT, "a.txt", Buffer.from("x")),
		).rejects.toMatchObject({ code: CloudErrorCode.PERMISSION_DENIED });
		await expect(providerDenied.deleteObject(ROOT, "a.txt")).rejects.toThrow(
			CloudError,
		);
		await expect(
			providerDenied.headObject(ROOT, "a.txt"),
		).rejects.toMatchObject({ code: CloudErrorCode.OBJECT_NOT_FOUND });
		await expect(
			providerDenied.copyObject(ROOT, "a.txt", "b.txt"),
		).rejects.toMatchObject({ code: CloudErrorCode.OBJECT_NOT_FOUND });
		await expect(providerDenied.listObjects(ROOT, "")).rejects.toMatchObject({
			code: CloudErrorCode.PERMISSION_DENIED,
		});
		await expect(providerDenied.createPrefix(ROOT, "sub")).rejects.toThrow(
			CloudError,
		);
	});
});
