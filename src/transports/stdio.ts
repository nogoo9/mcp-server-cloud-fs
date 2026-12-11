// src/transports/stdio.ts
// STDIO transport — wraps the SDK's StdioServerTransport for the ManagedTransport interface.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ManagedTransport, SessionServerFactory } from "./index.js";

export function createStdioTransport(): ManagedTransport {
	const transport = new StdioServerTransport();

	return {
		transport,
		async start(serverOrFactory: McpServer | SessionServerFactory) {
			const server =
				typeof serverOrFactory === "function"
					? await serverOrFactory({})
					: serverOrFactory;
			await server.connect(transport);
		},
		async stop() {
			await transport.close();
		},
	};
}
