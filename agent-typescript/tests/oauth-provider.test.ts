import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpManager } from "../src/mcp.js";
import { FileAuthStore } from "../src/storage.js";

test("an OAuth record without a server URL is stamped without losing its state", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "slack-agent-oauth-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "auth.json");
	const store = new FileAuthStore(path);
	const key = "U1::google";
	const serverUrl = "https://original.example/mcp";
	const record = {
		tokens: {
			access_token: "old-access-token",
			refresh_token: "old-refresh-token",
			token_type: "Bearer",
		},
		clientInformation: { client_id: "public-client" },
		codeVerifier: "existing-verifier",
	};
	writeFileSync(path, JSON.stringify({ [key]: record }));

	store.prepareForServer("U1", "google", serverUrl);

	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { [key]: { ...record, serverUrl } });
});

test("a new URL under the same MCP server key triggers fresh OAuth without the old tokens", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "slack-agent-oauth-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const store = new FileAuthStore(join(directory, "auth.json"));
	const original = "https://original.example";
	const moved = "https://moved.example";
	const issuer = "https://issuer.example";
	const discoveries: string[] = [];
	let registrations = 0;
	let refreshAttempts = 0;
	const movedAuthorizationHeaders: (string | null)[] = [];

	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.pathname === "/mcp") {
			if (url.origin === moved) {
				movedAuthorizationHeaders.push(new Headers(init?.headers).get("authorization"));
				assert.equal(store.getCodeVerifier("U1", "google"), undefined);
			}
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
			return Response.json({
				...JSON.parse(String(init?.body)),
				client_id: `public-client-${++registrations}`,
			});
		}
		if (url.href === `${issuer}/token`) {
			const form = new URLSearchParams(String(init?.body));
			assert.equal(form.get("grant_type"), "refresh_token");
			assert.equal(form.get("refresh_token"), "old-refresh-token");
			assert.equal(form.get("resource"), `${moved}/mcp`);
			refreshAttempts++;
			return Response.json({ error: "invalid_target" }, { status: 400 });
		}
		throw new Error(`Unexpected request: ${url}`);
	});

	for (const [call, origin] of [original, original, moved].entries()) {
		const manager = new McpManager(
			[{ key: "google", url: `${origin}/mcp` }],
			store,
			"http://localhost:3000/oauth/callback",
		);
		const [session] = await manager.connectUser("U1");
		assert.equal(session.status, "needs-auth");
		assert.equal(session.authorizationUrl?.searchParams.get("resource"), `${origin}/mcp`);
		assert.equal(session.authorizationUrl?.searchParams.get("code_challenge_method"), "S256");
		assert.equal(
			session.authorizationUrl?.searchParams.get("client_id"),
			call === 2 ? "public-client-2" : "public-client-1",
		);
		if (call === 1) {
			store.saveTokens("U1", "google", {
				access_token: "old-access-token",
				refresh_token: "old-refresh-token",
				token_type: "Bearer",
				issuer,
			});
		}
	}

	assert.deepEqual(discoveries, [original, moved]);
	assert.equal(refreshAttempts, 0);
	assert.deepEqual(movedAuthorizationHeaders, [null]);
	assert.equal(store.getTokens("U1", "google"), undefined);
});
