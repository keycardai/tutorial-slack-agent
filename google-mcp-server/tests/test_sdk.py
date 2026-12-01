from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastmcp import Client as FastMCPClient
from keycardai.fastmcp import AuthProvider
from keycardai.oauth import Client
from keycardai.oauth.exceptions import TokenExchangeError
from keycardai.oauth.server.credentials import ClientSecret
from keycardai.oauth.types.models import TokenResponse


@pytest.fixture(scope="module")
def google_mcp_server():
    issuer = "https://zone.example"
    resource = "https://www.googleapis.com/calendar/v3"
    jwks_uri = f"{issuer}/jwks"

    with (
        pytest.MonkeyPatch.context() as monkeypatch,
        patch("socket.socket.connect", side_effect=AssertionError("Unexpected network call")),
        patch.object(
            Client, "discover_server_metadata", return_value=SimpleNamespace(jwks_uri=jwks_uri)
        ) as discovery,
    ):
        monkeypatch.setenv("KEYCARD_ISSUER", issuer)
        monkeypatch.setenv("KEYCARD_CREDENTIAL_TYPE", "client_secret")
        monkeypatch.setenv("KEYCARD_CLIENT_ID", "fake-client-id")
        monkeypatch.setenv("KEYCARD_CLIENT_SECRET", "fake-client-secret")
        monkeypatch.setenv("MCP_SERVER_URL", "http://localhost:8000/")
        monkeypatch.setenv("GOOGLE_API_RESOURCE", resource)
        from google_mcp_server.server import auth_provider, mcp

        discovery.assert_called_once()
        yield auth_provider, mcp, jwks_uri, resource


async def test_build_google_mcp_server(google_mcp_server):
    auth_provider, mcp, jwks_uri, resource = google_mcp_server
    assert isinstance(auth_provider, AuthProvider)
    assert isinstance(auth_provider.application_credential, ClientSecret)
    assert auth_provider.jwks_uri == jwks_uri
    assert "http://localhost:8000/mcp" in auth_provider.audience
    assert mcp.auth is not None
    tool = await mcp.get_tool("list_calendars")
    assert tool is not None
    assert "access_ctx" not in tool.parameters["properties"]
    assert callable(mcp.http_app())

    exchange = AsyncMock(return_value=TokenResponse(access_token="fake-google-token"))
    google_request = AsyncMock(return_value={"items": []})
    with (
        patch(
            "keycardai.fastmcp.provider.get_access_token",
            return_value=SimpleNamespace(token="fake-user-token"),
        ),
        patch.object(auth_provider.client, "exchange_token", exchange),
        patch("google_mcp_server.tools.calendars.request", google_request),
    ):
        async with FastMCPClient(mcp) as client:
            result = await client.call_tool("list_calendars")
    assert result.data["success"]
    request = exchange.await_args.args[0]
    assert request.subject_token == "fake-user-token"
    assert request.resource == resource
    assert google_request.await_args.kwargs["token"] == "fake-google-token"


async def test_list_calendars_returns_authentication_error_when_exchange_fails(google_mcp_server):
    auth_provider, mcp, _, _ = google_mcp_server
    exchange = AsyncMock(side_effect=TokenExchangeError("invalid_grant", "revoked grant"))
    with (
        patch(
            "keycardai.fastmcp.provider.get_access_token",
            return_value=SimpleNamespace(token="fake-user-token"),
        ),
        patch.object(auth_provider.client, "exchange_token", exchange),
        patch("google_mcp_server.tools.calendars.request", new_callable=AsyncMock) as google_request,
    ):
        async with FastMCPClient(mcp) as client:
            result = await client.call_tool("list_calendars")

    exchange.assert_awaited_once()
    google_request.assert_not_awaited()
    assert result.data["success"] is False
    assert result.data["isError"] is True
    assert result.data["error"].startswith("Authentication errors:")
