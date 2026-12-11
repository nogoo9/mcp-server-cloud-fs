// src/index.test.ts
import { describe, expect, it } from "bun:test";
import {
	createShutdownHandler,
	parseArgs,
	readPackageVersion,
} from "./index.js";

const argv = (...extra: string[]) => [
	"node",
	"dist/index.js",
	"memory",
	"mem://cli-test",
	...extra,
];

describe("CLI parseArgs", () => {
	it("parses valid defaults and optional numeric flags", () => {
		const defaults = parseArgs(argv());
		expect(defaults.providerName).toBe("memory");
		expect(defaults.rootUris).toEqual(["mem://cli-test"]);
		expect(defaults.port).toBe(3000);
		expect(defaults.cacheTtlMs).toBe(60_000);
		expect(defaults.syncDebounceMs).toBe(2_000);
		expect(defaults.grepMaxObjects).toBe(100);
		expect(defaults.maxBodyBytes).toBe(10_485_760);
		expect(defaults.trustProxy).toBe(false);
		expect(defaults.allowedHosts).toEqual([]);
		expect(defaults.healthCheck).toBe(false);

		const custom = parseArgs(
			argv(
				"--transport",
				"http",
				"--port",
				"8080",
				"--cache-ttl",
				"120",
				"--sync-debounce",
				"500",
				"--rate-limit",
				"60",
				"--rate-limit-burst",
				"15",
				"--grep-max-objects",
				"250",
				"--trust-proxy",
				"--health-check",
				"--allowed-hosts",
				"mcp.example.com,api.example.com:8080",
				"--allowed-hosts",
				"internal.local",
				"--max-body-bytes",
				"2097152",
			),
		);
		expect(custom.port).toBe(8080);
		expect(custom.cacheTtlMs).toBe(120_000);
		expect(custom.syncDebounceMs).toBe(500);
		expect(custom.rateLimit).toBe(60);
		expect(custom.rateLimitBurst).toBe(15);
		expect(custom.grepMaxObjects).toBe(250);
		expect(custom.trustProxy).toBe(true);
		expect(custom.healthCheck).toBe(true);
		expect(custom.allowedHosts).toEqual([
			"mcp.example.com",
			"api.example.com:8080",
			"internal.local",
		]);
		expect(custom.maxBodyBytes).toBe(2_097_152);
	});

	it("rejects out-of-range, non-numeric, and missing flag arguments", () => {
		expect(() => parseArgs(argv("--port", "0"))).toThrow("--port");
		expect(() => parseArgs(argv("--port", "70000"))).toThrow("--port");
		expect(() => parseArgs(argv("--port", "abc"))).toThrow("--port");
		expect(() => parseArgs(argv("--port"))).toThrow("Missing value");

		expect(() => parseArgs(argv("--cache-ttl", "0"))).toThrow("--cache-ttl");
		expect(() => parseArgs(argv("--cache-ttl", "100000"))).toThrow(
			"--cache-ttl",
		);
		expect(() => parseArgs(argv("--sync-debounce", "-1"))).toThrow(
			"--sync-debounce",
		);
		expect(() => parseArgs(argv("--rate-limit", "-5"))).toThrow("--rate-limit");
		expect(() => parseArgs(argv("--rate-limit-burst", "0"))).toThrow(
			"--rate-limit-burst",
		);
		expect(() => parseArgs(argv("--grep-max-objects", "0"))).toThrow(
			"--grep-max-objects",
		);
		expect(() => parseArgs(argv("--max-body-bytes", "512"))).toThrow(
			"--max-body-bytes",
		);
		expect(() => parseArgs(argv("--max-body-bytes", "200000000"))).toThrow(
			"--max-body-bytes",
		);
	});

	it("rejects --sync-debounce >= --cache-ttl when caching is enabled, allows with --no-cache", () => {
		expect(() =>
			parseArgs(argv("--cache-ttl", "1", "--sync-debounce", "2000")),
		).toThrow("--sync-debounce");
		expect(() =>
			parseArgs(argv("--cache-ttl", "2", "--sync-debounce", "2000")),
		).toThrow("--sync-debounce");

		const noCache = parseArgs(
			argv("--no-cache", "--cache-ttl", "1", "--sync-debounce", "2000"),
		);
		expect(noCache.noCache).toBe(true);
	});

	it("enforces removed auth migration errors and --auth external requirements", () => {
		expect(() => parseArgs(argv("--auth", "builtin"))).toThrow(
			"--auth builtin was removed in v1.0.0",
		);
		expect(() => parseArgs(argv("--auth-client-credentials"))).toThrow(
			"--auth-client-credentials was removed in v1.0.0",
		);
		expect(() =>
			parseArgs(argv("--auth-enterprise-idp", "https://idp.example.com")),
		).toThrow("--auth-enterprise-idp was removed in v1.0.0");

		expect(() => parseArgs(argv("--auth", "external"))).toThrow(
			"--auth external requires both --auth-jwks-uri and --auth-issuer",
		);
		expect(() =>
			parseArgs(
				argv("--auth", "external", "--auth-jwks-uri", "https://idp/jwks"),
			),
		).toThrow("--auth-issuer");

		const validExternal = parseArgs(
			argv(
				"--auth",
				"external",
				"--auth-issuer",
				"https://idp.example.com",
				"--auth-jwks-uri",
				"https://idp.example.com/jwks.json",
			),
		);
		expect(validExternal.auth).toBe("external");
	});
});

describe("CLI shutdown & process flags", () => {
	it("createShutdownHandler exits 0 on clean flush and 1 on cleanup failure", async () => {
		let cleanCode: number | undefined;
		const okHandler = createShutdownHandler({
			stopTransport: async () => {},
			cleanup: async () => {},
			onExit: (c) => {
				cleanCode = c;
			},
		});
		await okHandler("EOF");
		expect(cleanCode).toBe(0);

		let failCode: number | undefined;
		const failHandler = createShutdownHandler({
			stopTransport: async () => {},
			cleanup: async () => {
				throw new Error("S3 unreachable");
			},
			onExit: (c) => {
				failCode = c;
			},
		});
		await failHandler("EOF");
		expect(failCode).toBe(1);
	});

	it("--help, --version, and --health-check exit 0 on stdout", async () => {
		const verProc = Bun.spawn(["bun", "run", "src/index.ts", "--version"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const verOut = await new Response(verProc.stdout).text();
		expect(await verProc.exited).toBe(0);
		expect(verOut.trim()).toBe(readPackageVersion());

		const helpProc = Bun.spawn(["bun", "run", "src/index.ts", "--help"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const helpOut = await new Response(helpProc.stdout).text();
		expect(await helpProc.exited).toBe(0);
		expect(helpOut).toContain("--health-check");

		const hcProc = Bun.spawn(
			[
				"bun",
				"run",
				"src/index.ts",
				"memory",
				"mem://hc-test",
				"--health-check",
			],
			{
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const hcOut = await new Response(hcProc.stdout).text();
		expect(await hcProc.exited).toBe(0);
		expect(hcOut).toContain("Health check for mem://hc-test");
		expect(hcOut).toContain("Connection OK");
	});
});
