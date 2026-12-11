// src/providers/s3.test.ts
import { describe, expect, it, mock } from "bun:test";
import { CloudError, CloudErrorCode } from "../errors.js";
import type { ParsedRoot } from "./interface.js";
import { S3Provider } from "./s3.js";

const ROOT: ParsedRoot = {
	scheme: "s3",
	bucket: "test-bucket",
	prefix: "",
	uri: "s3://test-bucket",
};

function makeProviderWithSend(
	sendImpl: (cmd: unknown) => Promise<unknown>,
): S3Provider {
	const provider = new S3Provider({ region: "us-east-1" });
	(provider as unknown as { client: { send: typeof sendImpl } }).client = {
		send: sendImpl,
	};
	return provider;
}

describe("S3Provider unit behavior", () => {
	it("URL-encodes special characters in copyObject CopySource", async () => {
		let capturedInput: Record<string, unknown> | undefined;
		const provider = makeProviderWithSend(async (cmd) => {
			capturedInput = (cmd as { input: Record<string, unknown> }).input;
			return {};
		});

		await provider.copyObject(ROOT, "dir name/file #1%.txt", "dst.txt");
		expect(capturedInput?.CopySource).toBe(
			"test-bucket/dir%20name/file%20%231%25.txt",
		);
		expect(capturedInput?.Key).toBe("dst.txt");
	});

	it("normalizes quoted ETag in headObject", async () => {
		const provider = makeProviderWithSend(async () => ({
			ContentLength: 12,
			ContentType: "text/plain",
			LastModified: new Date("2026-01-01T00:00:00Z"),
			ETag: '"abc123def"',
		}));

		const info = await provider.headObject(ROOT, "note.txt");
		expect(info.etag).toBe("abc123def");
		expect(info.size).toBe(12);
		expect(info.contentType).toBe("text/plain");
	});

	it("stops pagination early when maxKeys is reached", async () => {
		const sendMock = mock(async () => ({
			Contents: [
				{ Key: "a/1.txt", Size: 1, LastModified: new Date() },
				{ Key: "a/2.txt", Size: 2, LastModified: new Date() },
				{ Key: "a/3.txt", Size: 3, LastModified: new Date() },
			],
			CommonPrefixes: [],
			NextContinuationToken: "page-2",
		}));
		const provider = makeProviderWithSend(sendMock);

		const result = await provider.listObjects(ROOT, "a/", undefined, 2);
		expect(result.objects).toHaveLength(2);
		expect(sendMock).toHaveBeenCalledTimes(1);
	});

	it("maps SDK errors via mapS3Error across write, head, copy, delete, list, and createPrefix", async () => {
		const notFound = Object.assign(new Error("Missing"), { name: "NoSuchKey" });
		const denied = Object.assign(new Error("Forbidden"), {
			name: "AccessDenied",
		});
		const noBucket = Object.assign(new Error("No bucket"), {
			name: "NoSuchBucket",
		});

		const pNotFound = makeProviderWithSend(async () => {
			throw notFound;
		});
		await expect(pNotFound.headObject(ROOT, "missing.txt")).rejects.toThrow(
			CloudError,
		);
		await expect(
			pNotFound.copyObject(ROOT, "missing.txt", "dst.txt"),
		).rejects.toMatchObject({ code: CloudErrorCode.OBJECT_NOT_FOUND });
		await expect(pNotFound.deleteObject(ROOT, "missing.txt")).rejects.toThrow(
			CloudError,
		);

		const pDenied = makeProviderWithSend(async () => {
			throw denied;
		});
		await expect(
			pDenied.putObject(ROOT, "a.txt", Buffer.from("x")),
		).rejects.toMatchObject({ code: CloudErrorCode.PERMISSION_DENIED });
		await expect(pDenied.createPrefix(ROOT, "dir")).rejects.toMatchObject({
			code: CloudErrorCode.PERMISSION_DENIED,
		});

		const pBucket = makeProviderWithSend(async () => {
			throw noBucket;
		});
		await expect(pBucket.listObjects(ROOT, "dir/")).rejects.toMatchObject({
			code: CloudErrorCode.BUCKET_NOT_FOUND,
		});
	});
});
