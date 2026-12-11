// src/tools/types.ts
// Shared tool context, content types, and response helpers.

import type { Scope } from "../auth/scopes.js";
import type { ParsedRoot } from "../providers/interface.js";
import type { VirtualFS } from "../vfs.js";

export type TextContent = { type: "text"; text: string };
export type ImageContent = { type: "image"; data: string; mimeType: string };
export type ToolContent = TextContent | ImageContent;

export type TextToolResult = {
	[key: string]: unknown;
	content: [TextContent];
	isError?: boolean;
};

export type ToolResult = {
	[key: string]: unknown;
	content: ToolContent[];
	isError?: boolean;
};

export interface ToolContext {
	vfs: VirtualFS;
	roots: ParsedRoot[];
	enableDelete?: boolean;
	grepMaxObjects?: number;
	grepMaxFileBytes?: number;
	grantedScopes?: readonly Scope[];
}

export function ok(text: string): TextToolResult {
	return { content: [{ type: "text", text }] };
}

export function err(message: string): TextToolResult {
	return { isError: true, content: [{ type: "text", text: message }] };
}
