// src/auth/index.ts
// Auth module — re-exports.

export type { Scope } from "./scopes.js";
export {
	ALL_SCOPES,
	extractGrantedScopes,
	getRequiredScope,
	getRequiredScopes,
	getToolsForScopes,
	hasScope,
	parseScopes,
	SCOPES,
	shouldRegisterTool,
} from "./scopes.js";
export type {
	AuthContext,
	TokenClaims,
	VerifierOptions,
} from "./verifier.js";
export {
	buildAuthContext,
	ExternalTokenVerifier,
	extractBearerToken,
} from "./verifier.js";
