// scripts/docs-parity.test.ts
// Verifies documentation, server.json, package.json, and source tool/provider/flag parity.

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getToolsForScopes, SCOPES } from "../src/auth/scopes.js";

const ROOT = resolve(import.meta.dir, "..");
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), "utf8");

function countRegisteredToolsInSource(): number {
	const files: string[] = [resolve(ROOT, "src/server.ts")];
	const toolsDir = resolve(ROOT, "src/tools");
	for (const entry of readdirSync(toolsDir)) {
		if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
			files.push(join(toolsDir, entry));
		}
	}
	files.push(resolve(ROOT, "src/tools/shell/index.ts"));

	let count = 0;
	for (const f of files) {
		const content = readFileSync(f, "utf8");
		const matches = content.match(/\b(?:server\.registerTool|registerAppTool)\(/g);
		count += matches?.length ?? 0;
	}
	return count;
}

describe("documentation & manifest parity", () => {
	it("keeps package.json and server.json versions synchronized and within MCP Registry schema limits", () => {
		const pkg = JSON.parse(read("package.json")) as { version: string };
		const srv = JSON.parse(read("server.json")) as {
			name: string;
			version: string;
			packages: Array<{ version: string; description?: string }>;
			description: string;
		};
		expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
		expect(srv.version).toBe(pkg.version);
		expect(srv.packages[0]?.version).toBe(pkg.version);
		expect(srv.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
		expect(srv.description.length).toBeGreaterThanOrEqual(1);
		expect(srv.description.length).toBeLessThanOrEqual(100);
	});

	it("matches documented tool count to registered MCP tools and TOOL_SCOPES_MAP", () => {
		const sourceToolCount = countRegisteredToolsInSource();
		const scopeToolCount = getToolsForScopes([SCOPES.ADMIN]).length;
		expect(sourceToolCount).toBe(31);
		expect(scopeToolCount).toBe(sourceToolCount);

		for (const file of [
			"README.md",
			"CLAUDE.md",
			"server.json",
			"docs/index.md",
			"docs/.vitepress/config.mts",
		]) {
			expect(read(file)).toContain("31");
		}
	});

	it("documents all 5 providers and new v1.0.0 CLI flags", () => {
		const readme = read("README.md");
		const claude = read("CLAUDE.md");
		const cliDoc = read("docs/reference/cli.md");
		const srv = read("server.json");

		for (const provider of ["s3", "azure", "gcs", "memory", "sqlite"]) {
			expect(srv).toContain(`"${provider}"`);
			expect(readme.toLowerCase()).toContain(provider);
		}

		for (const flag of [
			"--health-check",
			"--trust-proxy",
			"--allowed-hosts",
			"--max-body-bytes",
		]) {
			expect(readme).toContain(flag);
			expect(claude).toContain(flag);
			expect(cliDoc).toContain(flag);
			expect(srv).toContain(flag);
		}
	});

	it("removes deprecated/removed auth flags and Express peer dep fiction from active docs", () => {
		const activeDocs = [
			"README.md",
			"CLAUDE.md",
			"server.json",
			"docs/index.md",
			"docs/reference/cli.md",
			"docs/guide/authentication.md",
			"docs/guide/transports.md",
			"docs/guide/getting-started.md",
			"docs/guide/production.md",
			"skills/cloud-fs/SKILL.md",
		];

		for (const file of activeDocs) {
			const text = read(file);
			expect(text).not.toContain("requires express peer dep");
			if (file !== "docs/guide/authentication.md") {
				expect(text).not.toContain("--auth builtin");
				expect(text).not.toContain("--auth-client-credentials");
				expect(text).not.toContain("--auth-enterprise-idp");
			}
		}

		expect(read("docs/.vitepress/config.mts")).toContain(
			"16-hardening-and-v1-architecture",
		);
		expect(read("docs/.vitepress/config.mts")).toContain("whats-new-v1.0.0");
	});
});
