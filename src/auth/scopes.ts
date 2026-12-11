// src/auth/scopes.ts
// OAuth scope definitions and tool-to-scope mapping.

/** All recognized cloud-fs OAuth scopes. @category Auth */
export const SCOPES = {
	READ: "cloud-fs:read",
	WRITE: "cloud-fs:write",
	DELETE: "cloud-fs:delete",
	SEARCH: "cloud-fs:search",
	SHELL: "cloud-fs:shell",
	ADMIN: "cloud-fs:admin",
} as const;

/** A single OAuth scope value. @category Auth */
export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

/** All valid scope values. @category Auth */
export const ALL_SCOPES: readonly Scope[] = Object.values(SCOPES);

const VALID_SCOPE_SET = new Set<string>(ALL_SCOPES);

/** Map tool names to the scope(s) required to invoke them. */
const TOOL_SCOPES_MAP: Record<string, readonly Scope[]> = {
	// Read tools
	read_file: [SCOPES.READ],
	read_text_file: [SCOPES.READ],
	read_media_file: [SCOPES.READ],
	read_multiple_files: [SCOPES.READ],
	read_file_range: [SCOPES.READ],
	read_file_chunk: [SCOPES.READ],
	// Write tools
	write_file: [SCOPES.WRITE],
	edit_file: [SCOPES.WRITE],
	create_directory: [SCOPES.WRITE],
	// Delete tools
	delete_file: [SCOPES.DELETE],
	// Search tools
	search_files: [SCOPES.SEARCH],
	grep_file: [SCOPES.SEARCH],
	grep_files: [SCOPES.SEARCH],
	list_directory: [SCOPES.SEARCH],
	list_directory_with_sizes: [SCOPES.SEARCH],
	directory_tree: [SCOPES.SEARCH],
	// Move/copy tools
	move_file: [SCOPES.WRITE, SCOPES.DELETE],
	copy_file: [SCOPES.WRITE],
	// Info tools
	get_file_info: [SCOPES.READ],
	list_allowed_directories: [SCOPES.READ],
	// Presigned URL tools (get requires READ; put also checks WRITE at runtime)
	get_presigned_url: [SCOPES.READ],
	// Metadata & tag tools
	get_object_metadata: [SCOPES.READ],
	set_object_tags: [SCOPES.WRITE],
	search_by_tag: [SCOPES.SEARCH],
	// Versioning tools
	list_versions: [SCOPES.READ],
	restore_version: [SCOPES.WRITE],
	// AI-native tools
	get_file_schema: [SCOPES.READ],
	summarize_file: [SCOPES.READ],
	// Macro tools
	patch_file: [SCOPES.WRITE],
	// Shell tool
	shell: [SCOPES.SHELL],
	shell_app: [SCOPES.SHELL],
};

/**
 * Get all scopes required to invoke a given tool.
 * Returns an empty array if the tool is not recognized.
 *
 * @category Auth
 */
export function getRequiredScopes(toolName: string): readonly Scope[] {
	return TOOL_SCOPES_MAP[toolName] ?? [];
}

/**
 * Get the primary scope required for a given tool name.
 * Returns undefined if the tool is not recognized.
 *
 * @category Auth
 */
export function getRequiredScope(toolName: string): Scope | undefined {
	return getRequiredScopes(toolName)[0];
}

/**
 * Check if a set of granted scopes authorizes access to a given tool.
 * The `cloud-fs:admin` scope grants access to all tools.
 *
 * @category Auth
 */
export function hasScope(
	grantedScopes: readonly string[],
	toolName: string,
): boolean {
	if (grantedScopes.includes(SCOPES.ADMIN)) return true;

	const required = getRequiredScopes(toolName);
	if (required.length === 0) return false;

	return required.every((s) => grantedScopes.includes(s));
}

/**
 * Return the list of tool names accessible with the given scopes.
 * Admin scope returns all tools.
 *
 * @category Auth
 */
export function getToolsForScopes(grantedScopes: readonly string[]): string[] {
	if (grantedScopes.includes(SCOPES.ADMIN)) {
		return Object.keys(TOOL_SCOPES_MAP);
	}
	return Object.keys(TOOL_SCOPES_MAP).filter((name) =>
		hasScope(grantedScopes, name),
	);
}

/**
 * Check whether a tool should be registered given the granted scopes.
 * Returns `true` when no scopes are configured (backwards-compatible).
 *
 * @category Auth
 */
export function shouldRegisterTool(
	toolName: string,
	grantedScopes?: readonly string[],
): boolean {
	if (!grantedScopes) return true;
	return hasScope(grantedScopes, toolName);
}

/**
 * Parse a space-separated scope string into an array.
 *
 * @category Auth
 */
export function parseScopes(scopeString: string): string[] {
	return scopeString
		.trim()
		.split(/\s+/)
		.filter((s) => s.length > 0);
}

/**
 * Extract, deduplicate, and normalize recognized cloud-fs scopes from IdP JWT claims.
 * Supports `scope` (OAuth 2.1 string), `scp` (Entra ID / Okta string or string[]),
 * and `permissions` (Auth0 string[]).
 *
 * @category Auth
 */
export function extractGrantedScopes(claims: Record<string, unknown>): Scope[] {
	const raw: string[] = [];

	if (typeof claims.scope === "string") {
		raw.push(...parseScopes(claims.scope));
	}

	if (typeof claims.scp === "string") {
		raw.push(...parseScopes(claims.scp));
	} else if (Array.isArray(claims.scp)) {
		for (const item of claims.scp) {
			if (typeof item === "string") raw.push(item);
		}
	}

	if (Array.isArray(claims.permissions)) {
		for (const item of claims.permissions) {
			if (typeof item === "string") raw.push(item);
		}
	}

	const valid: Scope[] = [];
	const seen = new Set<string>();
	for (const token of raw) {
		if (VALID_SCOPE_SET.has(token) && !seen.has(token)) {
			seen.add(token);
			valid.push(token as Scope);
		}
	}
	return valid;
}
