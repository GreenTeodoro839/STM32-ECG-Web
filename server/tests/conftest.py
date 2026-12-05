from __future__ import annotations

import asyncio
import contextlib
from pathlib import Path

import pytest
import uvicorn
from httpx import ASGITransport, AsyncClient

from app.api import create_app
from tests.support import build_settings, register_user


@pytest.fixture
def settings(tmp_path) -> object:
    return build_settings(tmp_path)


@pytest.fixture
async def app_env(settings):
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        yield app


@pytest.fixture
async def client(app_env):
    async with AsyncClient(
        transport=ASGITransport(app=app_env), base_url="http://test"
    ) as http:
        yield http


@pytest.fixture
async def manager(app_env):
    return app_env.state.manager


@pytest.fixture
async def store(app_env):
    return app_env.state.store


@pytest.fixture
async def gateway(app_env):
    return app_env.state.gateway


@pytest.fixture
async def auth_headers(client, settings):
    """Register ``alice`` and claim every optional whitelist device."""
    body = await register_user(client, "alice", "secret123", "爱丽丝")
    for device_id, device_token in settings.devices.items():
        response = await client.post(
            "/api/devices/bind",
            json={"device_id": device_id, "device_token": device_token},
            headers=body["headers"],
        )
        assert response.status_code == 200, response.text
    return body["headers"]


@pytest.fixture
async def auth(client, settings):
    body = await register_user(client, "alice", "secret123", "爱丽丝")
    for device_id, device_token in settings.devices.items():
        response = await client.post(
            "/api/devices/bind",
            json={"device_id": device_id, "device_token": device_token},
            headers=body["headers"],
        )
        assert response.status_code == 200, response.text
    return body


@pytest.fixture
def empty_settings(tmp_path):
    """A deployment with zero provisioned devices (contract default)."""
    return build_settings(tmp_path, devices={})


@pytest.fixture
async def empty_app(empty_settings):
    app = create_app(empty_settings)
    async with app.router.lifespan_context(app):
        yield app


@pytest.fixture
async def empty_client(empty_app):
    async with AsyncClient(
        transport=ASGITransport(app=empty_app), base_url="http://test"
    ) as http:
        yield http


@pytest.fixture
async def empty_gateway(empty_app):
    return empty_app.state.gateway


@pytest.fixture
async def live_server(settings):
    """Run the real ASGI app (lifespan + TCP gateway) behind uvicorn."""
    app = create_app(settings)
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=0,
        log_level="error",
        lifespan="on",
        access_log=False,
    )
    server = uvicorn.Server(config)
    server.install_signal_handlers = lambda: None  # type: ignore[assignment]
    task = asyncio.create_task(server.serve())
    try:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 10.0
        while not server.started:
            if task.done():
                await task
                raise AssertionError("uvicorn failed to start")
            if loop.time() > deadline:
                raise AssertionError("uvicorn startup timed out")
            await asyncio.sleep(0.02)
        sockets = server.servers[0].sockets
        port = int(sockets[0].getsockname()[1])
        yield app, port
    finally:
        server.should_exit = True
        with contextlib.suppress(Exception):
            await asyncio.wait_for(task, timeout=10.0)
