// src/resources/index.ts
// Expose bucket hierarchies as MCP Resources for client-side browsing.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SCOPES, type Scope } from "../auth/scopes.js";
import { resolveToolPath } from "../path-utils.js";
import type { ServerContext } from "../server.js";

function assertResourceScope(
	grantedScopes: readonly string[] | undefined,
	required: Scope,
): void {
	if (grantedScopes === undefined) return;
	if (
		!grantedScopes.includes(SCOPES.ADMIN) &&
		!grantedScopes.includes(required)
	) {
		throw new Error(`Insufficient scope: ${required} required`);
	}
}

export function normalizeResourceCloudPath(raw: string): string {
	const restored = raw.replace(/^([a-z][a-z0-9]*)\/\//, "$1://");
	if (!/^[a-z][a-z0-9]*:\/\//.test(restored)) {
		throw new Error(
			"Access denied: resource URI must include a valid cloud scheme",
		);
	}
	return restored;
}

/**
 * Register static root resources and a browsable resource template
 * so MCP clients can discover and navigate cloud storage without
 * calling tools.
 */
export function registerResources(server: McpServer, ctx: ServerContext): void {
	// ── Static root resources ──────────────────────────────────────────
	for (const root of ctx.roots) {
		const uri = `cloud-fs://${root.uri}/`;
		server.registerResource(
			`root:${root.uri}`,
			uri,
			{
				description: `Top-level listing of ${root.uri}`,
				mimeType: "application/json",
			},
			async () => {
				assertResourceScope(ctx.grantedScopes, SCOPES.SEARCH);
				const listPrefix = root.prefix ? `${root.prefix}/` : "";
				const listing = await ctx.vfs.list(root, listPrefix, "/");
				const text = JSON.stringify(
					{
						root: root.uri,
						objects: listing.objects.map((o) => ({
							key: o.key,
							size: o.size,
							lastModified: o.lastModified.toISOString(),
							contentType: o.contentType,
						})),
						prefixes: listing.prefixes,
					},
					null,
					2,
				);
				return {
					contents: [{ uri, mimeType: "application/json", text }],
				};
			},
		);
	}

	// ── Browsable resource template ────────────────────────────────────
	const template = new ResourceTemplate("cloud-fs://{+cloudPath}", {
		list: undefined,
	});

	server.registerResource(
		"cloud-fs-browse",
		template,
		{
			description:
				"Browse files and directories in configured cloud storage roots.",
			mimeType: "text/plain",
		},
		async (_uri, variables) => {
			const rawCloudPath =
				typeof variables.cloudPath === "string"
					? variables.cloudPath
					: Array.isArray(variables.cloudPath)
						? variables.cloudPath.join("/")
						: "";

			const cloudPath = normalizeResourceCloudPath(rawCloudPath);
			const hadTrailingSlash = cloudPath.endsWith("/");
			const { root, key } = resolveToolPath(ctx.roots, cloudPath);
			const isDirectory = hadTrailingSlash || cloudPath === root.uri;
			const resourceUri = `cloud-fs://${cloudPath}`;

			assertResourceScope(
				ctx.grantedScopes,
				isDirectory ? SCOPES.SEARCH : SCOPES.READ,
			);

			if (isDirectory) {
				const listPrefix = key ? `${key}/` : "";
				const listing = await ctx.vfs.list(root, listPrefix, "/");
				const text = JSON.stringify(
					{
						root: root.uri,
						path: key,
						objects: listing.objects.map((o) => ({
							key: o.key,
							size: o.size,
							lastModified: o.lastModified.toISOString(),
							contentType: o.contentType,
						})),
						prefixes: listing.prefixes,
					},
					null,
					2,
				);
				return {
					contents: [{ uri: resourceUri, mimeType: "application/json", text }],
				};
			}

			// File read
			const buffer = await ctx.vfs.get(root, key);
			const stat = await ctx.vfs.stat(root, key);
			const mimeType = stat.contentType ?? "application/octet-stream";
			const isText =
				mimeType.startsWith("text/") ||
				mimeType === "application/json" ||
				mimeType === "application/xml";

			if (isText) {
				return {
					contents: [
						{ uri: resourceUri, mimeType, text: buffer.toString("utf-8") },
					],
				};
			}
			// Binary — return as base64 blob
			return {
				contents: [
					{
						uri: resourceUri,
						mimeType,
						blob: buffer.toString("base64"),
					},
				],
			};
		},
	);
}
