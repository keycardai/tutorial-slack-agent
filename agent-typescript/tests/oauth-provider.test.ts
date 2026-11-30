import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpManager } from "../src/mcp.js";
import { FileAuthStore } from "../src/storage.js";

test("a new URL under the same MCP server key triggers fresh OAuth discovery", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "slack-agent-oauth-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const store = new FileAuthStore(join(directory, "auth.json"));
	const original = "https://original.example";
	const moved = "https://moved.example";
	const issuer = "https://issuer.example";
	const discoveries: string[] = [];

	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.pathname === "/mcp") {
			const metadata = new URL("/.well-known/oauth-protected-resource/mcp", url);
			return new Response(null, {
				status: 401,
				headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadata}"` },
			});
		}
		if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
			discoveries.push(url.origin);
			return Response.json({
				resource: `${url.origin}/mcp`,
				authorization_servers: [issuer],
			});
		}
		if (url.href === `${issuer}/.well-known/oauth-authorization-server`) {
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				registration_endpoint: `${issuer}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		}
		if (url.href === `${issuer}/register`) {
			return Response.json({ ...JSON.parse(String(init?.body)), client_id: "public-client" });
		}
		throw new Error(`Unexpected request: ${url}`);
	});

	for (const origin of [original, original, moved]) {
		const manager = new McpManager(
			[{ key: "google", url: `${origin}/mcp` }],
			store,
			"http://localhost:3000/oauth/callback",
		);
		const [session] = await manager.connectUser("U1");
		assert.equal(session.status, "needs-auth");
		assert.equal(session.authorizationUrl?.searchParams.get("resource"), `${origin}/mcp`);
		assert.equal(session.authorizationUrl?.searchParams.get("code_challenge_method"), "S256");
	}

	assert.deepEqual(discoveries, [original, moved]);
});
