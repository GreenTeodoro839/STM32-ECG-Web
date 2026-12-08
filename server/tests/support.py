"""Shared async helpers for the pytest suite (not collected as tests)."""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections import deque
from pathlib import Path
from typing import Any, Callable

from app import protocol
from app.config import Settings


def build_settings(tmp_path: Path, **overrides: Any) -> Settings:
    values = dict(
        base_dir=tmp_path,
        tcp_host="127.0.0.1",
        tcp_port=0,
        http_host="127.0.0.1",
        http_port=0,
        # Tests opt into the optional unclaimed whitelist so the legacy gateway
        # scenarios keep their fixed device ids.  Production defaults to {}.
        devices={"ecg-01": "token-1", "ecg-02": "token-2"},
        db_url=f"sqlite:///{(tmp_path / 'test.db').as_posix()}",
        jwt_secret="test-secret-key",
        token_ttl_s=7 * 24 * 3600,
        allow_register=True,
        admin_user=None,
        admin_pass=None,
        webhook_allow_private=True,
        webhook_timeout_s=3.0,
        hello_timeout_s=0.4,
        offline_after_s=30.0,
        cmd_timeout_s=1.0,
        wave_half_window_s=5.0,
        wave_finalize_grace_ms=100,
        heartbeat_interval_s=0.5,
        touch_interval_s=0.5,
    )
    values.update(overrides)
    return Settings(**values)


async def register_user(
    client: Any,
    username: str = "alice",
    password: str = "secret123",
    display_name: str | None = None,
) -> dict[str, Any]:
    """Register an account and return ``{token, user, headers, ...}``."""
    response = await client.post(
        "/api/auth/register",
        json={
            "username": username,
            "password": password,
            "display_name": display_name or username,
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    return {
        **body,
        "headers": {"Authorization": f"Bearer {body['token']}"},
    }


async def create_device(
    client: Any,
    headers: dict[str, str],
    *,
    device_id: str | None = None,
    bed_name: str | None = None,
    patient_note: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    if device_id is not None:
        payload["device_id"] = device_id
    if bed_name is not None:
        payload["bed_name"] = bed_name
    if patient_note is not None:
        payload["patient_note"] = patient_note
    response = await client.post("/api/devices", json=payload, headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


async def claim_devices(
    app: Any, user: dict[str, Any], devices: dict[str, str]
) -> None:
    """Claim the optional ECG_DEVICES whitelist rows for a test account.

    Production accounts add devices through ``POST /api/devices`` + pairing;
    the legacy whitelist is only a test convenience here.
    """
    store = app.state.store
    manager = app.state.manager
    user_id = int(user["id"])
    for device_id in devices:
        if store.get_device(device_id) is None:
            continue
        store.update_device_fields(device_id, owner_user_id=user_id)
        with contextlib.suppress(Exception):
            store.add_member(device_id, user_id, "owner")
        await manager.register_device(device_id)


class FakeClock:
    """Deterministic wall clock used for timeline / backfill assertions."""

    def __init__(self, start_ms: int = 1_800_000_000_000) -> None:
        self.now = int(start_ms)

    def __call__(self) -> int:
        return self.now

    def advance(self, ms: int) -> int:
        self.now += int(ms)
        return self.now


class TcpDevice:
    """Minimal device-side TCP client built on the production wire codec."""

    def __init__(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        self.reader = reader
        self.writer = writer
        self.parser = protocol.FrameParser()
        self._frames: deque[protocol.Frame] = deque()
        self.skipped: list[protocol.Frame] = []
        self.seq = 0
        self.tick_ms = 0
        self.flags = 0

    @classmethod
    async def connect(cls, host: str, port: int, timeout: float = 3.0) -> "TcpDevice":
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=timeout
        )
        return cls(reader, writer)

    async def send(
        self,
        frame_type: int,
        payload: bytes = b"",
        *,
        tick_ms: int | None = None,
        flags: int | None = None,
    ) -> tuple[int, int]:
        seq = self.seq
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        tick = self.tick_ms if tick_ms is None else int(tick_ms)
        data = protocol.build_frame(
            frame_type,
            payload,
            seq=seq,
            tick_ms=tick,
            flags=self.flags if flags is None else flags,
        )
        self.writer.write(data)
        await self.writer.drain()
        return seq, tick

    async def send_json(
        self, frame_type: int, obj: dict[str, Any], **kwargs: Any
    ) -> tuple[int, int]:
        return await self.send(frame_type, protocol.build_json_payload(obj), **kwargs)

    async def hello(
        self,
        device_id: str = "ecg-01",
        token: str = "token-1",
        *,
        boot_id: str = "boot-A",
        net: str = "4g",
        cfg_ver: int = 1,
        tick_ms: int = 1000,
        fs: int = 250,
        n: int = 50,
        pending: int = 0,
        capabilities: list[str] | None = None,
    ) -> protocol.Frame:
        self.tick_ms = int(tick_ms)
        await self.send_json(
            protocol.HELLO,
            {
                "id": device_id,
                "token": token,
                "boot_id": boot_id,
                "net": net,
                "fs": fs,
                "n": n,
                "fw": "2.0.0",
                "cfg_ver": cfg_ver,
                "sdram_pending_blocks": pending,
                "cap": list(protocol.CAPABILITIES) if capabilities is None else capabilities,
            },
            tick_ms=tick_ms,
        )
        ack = await self.recv_type(protocol.HELLO_ACK)
        data = ack.json
        assert data.get("ok") is True
        return ack

    async def _read_more(self, timeout: float) -> None:
        data = await asyncio.wait_for(self.reader.read(4096), timeout=timeout)
        if not data:
            raise ConnectionError("connection closed by server")
        self._frames.extend(self.parser.feed(data))

    async def recv_frame(self, timeout: float = 3.0) -> protocol.Frame:
        if self._frames:
            return self._frames.popleft()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise asyncio.TimeoutError("timed out waiting for a frame")
            await self._read_more(remaining)
            if self._frames:
                return self._frames.popleft()

    async def recv_type(self, frame_type: int, timeout: float = 3.0) -> protocol.Frame:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise asyncio.TimeoutError(
                    f"timed out waiting for {protocol.TYPE_NAMES.get(frame_type)}"
                )
            frame = await self.recv_frame(remaining)
            if frame.type == frame_type:
                return frame
            self.skipped.append(frame)

    async def wait_closed(self, timeout: float = 3.0) -> bool:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                return False
            try:
                data = await asyncio.wait_for(self.reader.read(4096), remaining)
            except (asyncio.TimeoutError, ConnectionError, OSError):
                return False
            if not data:
                return True
            # Drain frames until the FIN arrives.
            self._frames.extend(self.parser.feed(data))

    async def close(self) -> None:
        try:
            self.writer.close()
            await self.writer.wait_closed()
        except Exception:
            pass


async def wait_until(
    predicate: Callable[[], Any],
    timeout: float = 3.0,
    interval: float = 0.02,
    message: str = "condition not met",
) -> Any:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        result = predicate()
        if asyncio.iscoroutine(result):
            result = await result
        if result:
            return result
        if loop.time() >= deadline:
            raise AssertionError(message)
        await asyncio.sleep(interval)


async def queue_message(
    queue: asyncio.Queue, message_type: str, timeout: float = 3.0
) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise AssertionError(f"timed out waiting for WS message {message_type!r}")
        message = await asyncio.wait_for(queue.get(), remaining)
        if message.get("type") == message_type:
            return message


def ws_json(raw: str | bytes) -> dict[str, Any]:
    return json.loads(raw)


async def ws_message(websocket: Any, message_type: str, timeout: float = 4.0) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise AssertionError(f"timed out waiting for WS message {message_type!r}")
        raw = await asyncio.wait_for(websocket.recv(), remaining)
        message = ws_json(raw)
        if message.get("type") == message_type:
            return message


class AsyncHttpServer:
    """Tiny local HTTP receiver used to verify real webhook GET/POST requests."""

    def __init__(self, status: int = 200, response_body: str = '{"ok":true}') -> None:
        self.status = int(status)
        self.response_body = response_body
        self.requests: list[dict[str, Any]] = []
        self._server: asyncio.base_events.Server | None = None
        self.port = 0

    async def start(self) -> "AsyncHttpServer":
        self._server = await asyncio.start_server(
            self._handle, host="127.0.0.1", port=0
        )
        sockets = self._server.sockets or ()
        if sockets:
            self.port = int(sockets[0].getsockname()[1])
        return self

    async def stop(self) -> None:
        if self._server is not None:
            self._server.close()
            with contextlib.suppress(Exception):
                await self._server.wait_closed()
            self._server = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    async def _handle(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            request_line = await reader.readline()
            if not request_line:
                return
            parts = request_line.decode("latin-1").strip().split(" ")
            method, target = (parts + ["", ""])[0], (parts + ["", ""])[1]
            headers: dict[str, str] = {}
            while True:
                line = await reader.readline()
                if line in (b"\r\n", b"\n", b""):
                    break
                key, _, value = line.decode("latin-1").partition(":")
                headers[key.strip().lower()] = value.strip()
            length = int(headers.get("content-length") or 0)
            body = await reader.readexactly(length) if length else b""
            self.requests.append(
                {
                    "method": method,
                    "path": target,
                    "headers": headers,
                    "body": body,
                }
            )
            payload = self.response_body.encode("utf-8")
            reason = "OK" if self.status < 400 else "Error"
            response = (
                f"HTTP/1.1 {self.status} {reason}\r\n"
                "Content-Type: application/json; charset=utf-8\r\n"
                f"Content-Length: {len(payload)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode("latin-1") + payload
            writer.write(response)
            await writer.drain()
        finally:
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()

    def last(self) -> dict[str, Any]:
        assert self.requests, "no HTTP request received"
        return self.requests[-1]
