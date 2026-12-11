// src/index.test.ts
import { describe, expect, it } from "bun:test";
import { parseArgs } from "./index.js";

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
			),
		);
		expect(custom.port).toBe(8080);
		expect(custom.cacheTtlMs).toBe(120_000);
		expect(custom.syncDebounceMs).toBe(500);
		expect(custom.rateLimit).toBe(60);
		expect(custom.rateLimitBurst).toBe(15);
		expect(custom.grepMaxObjects).toBe(250);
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
});
