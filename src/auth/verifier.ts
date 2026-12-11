// src/auth/verifier.ts
// External OAuth 2.1 / OIDC token verification using `jose` remote JWKS.

import { createHash } from "node:crypto";
import * as jose from "jose";
import { extractGrantedScopes, type Scope } from "./scopes.js";

/** Decoded JWT claim payload. @category Auth */
export interface TokenClaims {
	/** Subject (user identifier). */
	sub?: string;
	/** Issued-at timestamp. */
	iat?: number;
	/** Expiry timestamp. */
	exp?: number;
	/** Issuer. */
	iss?: string;
	/** Audience (string or array). */
	aud?: string | string[];
	/** Granted scopes (space-separated string). */
	scope?: string;
	/** Scopes claim used by Entra ID / Okta (string or array). */
	scp?: string | string[];
	/** Permissions claim used by Auth0 RBAC. */
	permissions?: string[];
	/** Email claim (common in OIDC). */
	email?: string;
	/** Client ID (for client credentials). */
	client_id?: string;
	/** All other claims. */
	[key: string]: unknown;
}

/** Normalized per-request authentication context extracted from a verified JWT. @category Auth */
export interface AuthContext {
	/** Token principal (`claims.sub` or `claims.client_id`). */
	subject: string;
	/** Optional client identifier (`claims.client_id`). */
	clientId?: string;
	/** Validated, deduplicated cloud-fs scopes granted to the token. */
	grantedScopes: Scope[];
	/** Deterministic SHA-256 hex digest of sorted granted scopes for session binding. */
	scopeHash: string;
	/** Token expiration timestamp in seconds since epoch. */
	exp?: number;
}

/** Configuration for {@link ExternalTokenVerifier}. @category Auth */
export interface VerifierOptions {
	/** JWKS URI to fetch signing keys from. */
	jwksUri: string;
	/** Expected issuer (validated against `iss` claim). */
	issuer?: string | undefined;
	/** Expected audience (validated against `aud` claim). */
	audience?: string | undefined;
}

/**
 * Derive a normalized {@link AuthContext} from decoded JWT claims.
 * Throws if neither `sub` nor `client_id` is a non-empty string.
 *
 * @category Auth
 */
export function buildAuthContext(claims: TokenClaims): AuthContext {
	const rawSub =
		typeof claims.sub === "string" && claims.sub.trim().length > 0
			? claims.sub.trim()
			: undefined;
	const rawClientId =
		typeof claims.client_id === "string" && claims.client_id.trim().length > 0
			? claims.client_id.trim()
			: undefined;

	const subject = rawSub ?? rawClientId;
	if (!subject) {
		throw new Error("Token missing subject claim");
	}

	const grantedScopes = extractGrantedScopes(claims);
	const scopeHash = createHash("sha256")
		.update([...new Set(grantedScopes)].sort().join(" "))
		.digest("hex");

	return {
		subject,
		...(rawClientId !== undefined && { clientId: rawClientId }),
		grantedScopes,
		scopeHash,
		...(typeof claims.exp === "number" && { exp: claims.exp }),
	};
}

/**
 * External OAuth 2.1 Resource Server token verifier.
 * Validates bearer JWTs against a remote JWKS endpoint using jose's built-in JWKS cache
 * and extracts normalized {@link AuthContext} metadata across standard IdP claim formats.
 *
 * @category Auth
 */
export class ExternalTokenVerifier {
	private readonly _jwks: ReturnType<typeof jose.createRemoteJWKSet>;
	private readonly _issuer?: string | undefined;
	private readonly _audience?: string | undefined;

	constructor(options: VerifierOptions) {
		this._jwks = jose.createRemoteJWKSet(new URL(options.jwksUri));
		this._issuer = options.issuer;
		this._audience = options.audience;
	}

	/**
	 * Verify a bearer token (JWT).
	 * @param token Raw JWT string (without "Bearer " prefix).
	 * @returns Decoded claims if valid.
	 * @throws On invalid/expired token.
	 */
	async verify(token: string): Promise<TokenClaims> {
		const { payload } = await jose.jwtVerify(token, this._jwks, {
			...(this._issuer && { issuer: this._issuer }),
			...(this._audience && { audience: this._audience }),
		});
		return payload as TokenClaims;
	}

	/**
	 * Verify a bearer JWT and normalize it into an {@link AuthContext}.
	 * @param token Raw JWT string (without "Bearer " prefix).
	 */
	async verifyContext(token: string): Promise<AuthContext> {
		const claims = await this.verify(token);
		return buildAuthContext(claims);
	}
}

/**
 * Extract a bearer token from an Authorization header.
 * @returns The raw token string, or null if not present/malformed.
 *
 * @category Auth
 */
export function extractBearerToken(
	authHeader: string | null | undefined,
): string | null {
	if (!authHeader) return null;
	const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
	return match?.[1] ?? null;
}
