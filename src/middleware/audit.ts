// src/middleware/audit.ts
// Structured audit logging for MCP tool invocations.

import { createWriteStream, type WriteStream } from "node:fs";
import { getRequiredScope } from "../auth/scopes.js";
import { type DlpPattern, sanitizeContent } from "./dlp.js";

/**
 * A structured audit log entry emitted for each tool invocation or resource read.
 * @category Middleware
 */
export interface AuditEntry {
	timestamp: string;
	level: "info" | "error";
	event: "tool_invocation" | "resource_read";
	tool?: string;
	scope: string | undefined;
	resource: string | undefined;
	resourceUri?: string;
	args: Record<string, unknown>;
	duration_ms: number;
	success: boolean;
	error?: string;
	redactionCount?: number;
	sessionId?: string;
	subject?: string;
}

/** Writable destination for audit entries. */
export interface AuditSink {
	write(entry: AuditEntry): void;
	close?(): Promise<void> | void;
}

/** Writes audit entries as JSON lines to stderr. */
export class StderrAuditSink implements AuditSink {
	write(entry: AuditEntry): void {
		process.stderr.write(`${JSON.stringify(entry)}\n`);
	}
}

/** Writes audit entries as JSON lines to a file via a buffered async append stream. */
export class FileAuditSink implements AuditSink {
	private readonly stream: WriteStream;
	private closed = false;

	constructor(filePath: string) {
		this.stream = createWriteStream(filePath, {
			flags: "a",
			encoding: "utf8",
		});
	}

	write(entry: AuditEntry): void {
		if (this.closed) return;
		this.stream.write(`${JSON.stringify(entry)}\n`);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await new Promise<void>((resolve, reject) => {
			if (this.stream.writableFinished) {
				resolve();
				return;
			}
			this.stream.once("error", reject);
			this.stream.end(() => resolve());
		});
	}
}

/** Extract the primary resource URI from tool arguments. */
function extractResource(args: Record<string, unknown>): string | undefined {
	// Most tools use `path`, some use `source`/`destination`
	const path = args.path ?? args.source;
	return typeof path === "string" ? path : undefined;
}

function sanitizeArgValue(
	value: unknown,
	dlpPatterns?: readonly DlpPattern[],
): unknown {
	if (typeof value === "string") {
		const cleaned = dlpPatterns
			? sanitizeContent(value, dlpPatterns).sanitized
			: value;
		if (cleaned.length > 500) {
			return `${cleaned.slice(0, 500)}... [truncated]`;
		}
		return cleaned;
	}
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeArgValue(item, dlpPatterns));
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = sanitizeArgValue(v, dlpPatterns);
		}
		return out;
	}
	return value;
}

/** Remove large content bodies, apply optional DLP redaction, and truncate long strings. */
function sanitizeArgs(
	args: Record<string, unknown>,
	dlpPatterns?: readonly DlpPattern[],
): Record<string, unknown> {
	const sanitized: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		if (key === "content" && typeof value === "string" && value.length > 200) {
			sanitized[key] = `[${value.length} chars]`;
		} else {
			sanitized[key] = sanitizeArgValue(value, dlpPatterns);
		}
	}
	return sanitized;
}

/**
 * Core audit logger. Call {@link logToolCall} or {@link logResourceRead} to record events.
 *
 * @category Middleware
 */
export class AuditLogger {
	constructor(
		private readonly sink: AuditSink,
		private readonly dlpPatterns?: readonly DlpPattern[],
	) {}

	logToolCall(
		toolName: string,
		args: Record<string, unknown>,
		result: {
			success: boolean;
			error?: string;
			duration_ms: number;
			redactionCount?: number;
			sessionId?: string;
			subject?: string;
			dlpPatterns?: readonly DlpPattern[];
		},
	): void {
		const patterns = result.dlpPatterns ?? this.dlpPatterns;
		const redactedError =
			result.error !== undefined && patterns
				? sanitizeContent(result.error, patterns).sanitized
				: result.error;
		const entry: AuditEntry = {
			timestamp: new Date().toISOString(),
			level: result.success ? "info" : "error",
			event: "tool_invocation",
			tool: toolName,
			scope: getRequiredScope(toolName),
			resource: extractResource(args),
			args: sanitizeArgs(args, patterns),
			duration_ms: Math.round(result.duration_ms * 100) / 100,
			success: result.success,
			...(redactedError !== undefined && { error: redactedError }),
			...(result.redactionCount !== undefined && {
				redactionCount: result.redactionCount,
			}),
			...(result.sessionId !== undefined && { sessionId: result.sessionId }),
			...(result.subject !== undefined && { subject: result.subject }),
		};
		this.sink.write(entry);
	}

	logResourceRead(
		uri: string,
		scope: string | undefined,
		redactionCount: number,
		error?: string,
		sessionId?: string,
		subject?: string,
		durationMs = 0,
	): void {
		const redactedError =
			error !== undefined && this.dlpPatterns
				? sanitizeContent(error, this.dlpPatterns).sanitized
				: error;
		const entry: AuditEntry = {
			timestamp: new Date().toISOString(),
			level: redactedError === undefined ? "info" : "error",
			event: "resource_read",
			scope,
			resource: uri,
			resourceUri: uri,
			args: {},
			duration_ms: Math.round(durationMs * 100) / 100,
			success: redactedError === undefined,
			...(redactedError !== undefined && { error: redactedError }),
			redactionCount,
			...(sessionId !== undefined && { sessionId }),
			...(subject !== undefined && { subject }),
		};
		this.sink.write(entry);
	}

	close(): Promise<void> | void {
		return this.sink.close?.();
	}
}
