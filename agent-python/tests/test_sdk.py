import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

from keycardai.mcp.client.types import ToolInfo
from mcp.types import CallToolResult, Tool

from slack_agent.agent import _execute_tool, _is_auth_failure, _tool_definitions
from slack_agent.config import load_settings
from slack_agent.main import _oauth_callback
from slack_agent.mcp import build_manager, context_id_for


class KeycardSmokeTest(IsolatedAsyncioTestCase):
    async def test_build_per_user_oauth_clients(self):
        with (
            TemporaryDirectory() as directory,
            patch.dict(
                os.environ,
                {
                    "SLACK_BOT_TOKEN": "xoxb-fake",
                    "SLACK_APP_TOKEN": "xapp-fake",
                    "ANTHROPIC_API_KEY": "fake-anthropic-key",
                    "MCP_SERVERS": '[{"key":"google","url":"http://localhost:8000/mcp"}]',
                    "BASE_URL": "http://localhost:3000",
                },
                clear=True,
            ),
            patch("socket.socket.connect", side_effect=AssertionError("Unexpected network call")),
        ):
            settings = load_settings()
            self.assertEqual(settings.anthropic_model, "claude-sonnet-4-6")
            with patch.dict(os.environ, {"ANTHROPIC_MODEL": "test-model"}):
                self.assertEqual(load_settings().anthropic_model, "test-model")

            manager, coordinator = build_manager(
                settings.mcp_servers,
                settings.oauth_redirect_uri,
                str(Path(directory) / "tokens.db"),
            )
            async with manager:
                first = await manager.get_client(context_id_for("U1"))
                second = await manager.get_client(context_id_for("U2"))
                self.assertIsNot(first.sessions["google"], second.sessions["google"])
                self.assertIs(await manager.get_client(context_id_for("U1")), first)
                self.assertTrue(callable(_oauth_callback(coordinator)))

                schema = {"type": "object", "properties": {"limit": {"type": "integer"}}}
                tool = Tool(name="list_events", input_schema=schema)
                definitions, routes = _tool_definitions(first, [ToolInfo(tool, "google")])
                self.assertEqual(definitions[0]["input_schema"], schema)
                self.assertEqual(routes["google__list_events"], ("google", "list_events"))

                result = CallToolResult(
                    content=[],
                    is_error=False,
                    structured_content={"error": "Authentication errors: revoked grant"},
                )
                with patch.object(first, "call_tool", return_value=result):
                    _, is_error, structured = await _execute_tool(first, "google", "list_events", {})
                self.assertFalse(is_error)
                self.assertTrue(_is_auth_failure(structured))
