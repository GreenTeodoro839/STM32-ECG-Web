#!/usr/bin/env python3
"""Check reconnect contracts against the supplied, unmodified ECG backend.

Usage:
  python tests/reconnect-backend-smoke.py --backend /path/to/STM32-ECG-IoT-Web/server

Requires the backend dependencies, httpx and websockets. Uses only loopback
listeners, a temporary SQLite database and a random temporary account. No
notification channels, external requests, real devices or production data are
used. The subprocess and temporary database are removed even on test failure.
"""

from __future__ import annotations

import argparse
import asyncio
import importlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import time

import httpx
import websockets


# Reuse the existing TCP framing fixture, not a mocked backend implementation.
_fixture_spec = importlib.util.spec_from_file_location(
    "backend_smoke_fixture", Path(__file__).with_name("backend-smoke.py")
)
_fixture = importlib.util.module_from_spec(_fixture_spec)
_fixture_spec.loader.exec_module(_fixture)
LoopbackDevice = _fixture.LoopbackDevice
unused_port = _fixture.unused_port
CHECKS = 0


def check(condition: bool, description: str) -> None:
    global CHECKS
    if not condition:
        raise AssertionError(description)
    CHECKS += 1
    print(f"PASS {description}", flush=True)


async def until_message(ws, predicate, timeout=4.0):
    """Read in real wire order; return all messages up to the matching one."""
    deadline = time.monotonic() + timeout
    messages = []
    while time.monotonic() < deadline:
        message = json.loads(await asyncio.wait_for(ws.recv(), deadline - time.monotonic()))
        messages.append(message)
        if predicate(message):
            return message, messages
    raise AssertionError("Expected WebSocket message was not delivered")


async def snapshot(url):
    async with websockets.connect(url) as ws:
        message = json.loads(await asyncio.wait_for(ws.recv(), 4))
        check(message.get("type") == "snapshot", "a new subscription starts with a snapshot")
        return message


async def run(args):
    backend = Path(args.backend).resolve()
    if not (backend / "app/api.py").is_file() and (backend / "server/app/api.py").is_file():
        backend = backend / "server"
    if not (backend / "app/api.py").is_file():
        raise SystemExit("--backend must point to the supplied backend server directory")
    sys.path.insert(0, str(backend))
    protocol = importlib.import_module("app.protocol")
    http_port, tcp_port = unused_port(), unused_port()
    while tcp_port == http_port:
        tcp_port = unused_port()
    base = f"http://127.0.0.1:{http_port}"
    process = None
    devices = []
    temporary_path = None
    with tempfile.TemporaryDirectory(prefix="ecg-reconnect-smoke-") as temporary:
        temporary_path = Path(temporary)
        env = dict(os.environ)
        env.update({
            "ECG_DB_URL": f"sqlite:///{temporary_path / 'reconnect.db'}",
            "ECG_TCP_HOST": "127.0.0.1", "ECG_TCP_PORT": str(tcp_port),
            "ECG_HTTP_HOST": "127.0.0.1", "ECG_HTTP_PORT": str(http_port),
            "ECG_JWT_SECRET": secrets.token_urlsafe(36),
            "ECG_ALLOW_REGISTER": "true", "ECG_DEVICES": "",
            "ECG_ADMIN_USER": "", "ECG_ADMIN_PASS": "",
            "ECG_WEBHOOK_ALLOW_PRIVATE": "false",
            "ECG_OFFLINE_AFTER_S": "1.2", "ECG_HEARTBEAT_INTERVAL_S": "0.2",
            "ECG_CMD_TIMEOUT_S": "1", "PYTHONUNBUFFERED": "1",
        })
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1",
            "--port", str(http_port), "--no-access-log", "--log-level", "error",
            cwd=str(backend), env=env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            async with httpx.AsyncClient(base_url=base, timeout=4, trust_env=False) as http:
                ready = False
                for _ in range(100):
                    if process.returncode is not None:
                        raise AssertionError("Disposable backend failed to start")
                    try:
                        ready = (await http.get("/api/health")).status_code == 200
                    except httpx.HTTPError:
                        pass
                    if ready:
                        break
                    await asyncio.sleep(0.1)
                check(ready, "isolated backend starts on loopback")
                registered = await http.post("/api/auth/register", json={
                    "username": "reconnect_" + secrets.token_hex(5),
                    "password": secrets.token_urlsafe(24),
                    "display_name": "本地重连验证",
                })
                check(registered.status_code == 200, "temporary account registers")
                token = registered.json()["token"]
                headers = {"Authorization": "Bearer " + token}
                created = await http.post("/api/devices", headers=headers, json={
                    "device_id": "reconnect-fixture", "bed_name": "本地合成设备",
                })
                check(created.status_code == 201, "temporary device is owned by the test account")
                device_id = created.json()["device"]["device_id"]
                device_token = created.json()["device_token"]
                ws_url = f"ws://127.0.0.1:{http_port}/ws/devices/{device_id}?token={token}"

                async def connect(boot_id):
                    reader, writer = await asyncio.open_connection("127.0.0.1", tcp_port)
                    device = LoopbackDevice(protocol, reader, writer)
                    devices.append(device)
                    await device.send(protocol.HELLO, {
                        "id": device_id, "token": device_token, "boot_id": boot_id,
                        "fs": 250, "n": 50, "net": "4g", "cfg_ver": 1,
                    })
                    ack = (await device.receive(protocol.HELLO_ACK)).json
                    check(ack.get("ok") is True, "simulated TCP device completes HELLO")
                    return device, ack

                def online(message):
                    return message.get("type") == "telemetry" and message["device"]["online"]

                def offline(message):
                    return message.get("type") == "telemetry" and not message["device"]["online"]

                async with websockets.connect(ws_url) as ws:
                    first = json.loads(await asyncio.wait_for(ws.recv(), 4))
                    check(first["type"] == "snapshot" and not first["device"]["online"]
                          and first["backlog"] == [], "unused device snapshot is offline with no invented backlog")

                    device_a, ack_a = await connect("reconnect-boot-a")
                    message, before_live = await until_message(ws, online)
                    check(message["device"]["boot_id"] == "reconnect-boot-a"
                          and not any(item.get("type") == "ecg" for item in before_live),
                          "online telemetry precedes the first ECG for a boot")
                    check(ack_a["resume_block_seq"] == 0, "first boot starts with a zero resume sequence")
                    for index in range(40, 45):
                        await device_a.live(index)
                    _, stream = await until_message(ws, lambda m: m.get("type") == "ecg" and m["block_seq"] == 44)
                    ecg = [message for message in stream if message.get("type") == "ecg"]
                    check([message["block_seq"] for message in ecg] == list(range(40, 45)),
                          "ECG packets arrive in sequence order on the real WebSocket")
                    check([message["t0"] for message in ecg] == [8.0, 8.2, 8.4, 8.6, 8.8],
                          "ECG relative time uses block_seq times 50/250 seconds")
                    active = await snapshot(ws_url)
                    check(active["device"]["online"] and len(active["backlog"]) == 5,
                          "online subscriptions include the existing ECG backlog")

                    await device_a.close()
                    message, _ = await until_message(ws, offline)
                    check(message["device"]["boot_id"] == "reconnect-boot-a",
                          "TCP disconnect delivers offline telemetry without closing the browser WebSocket")
                    disconnected = await snapshot(ws_url)
                    check(not disconnected["device"]["online"]
                          and disconnected["backlog"] == active["backlog"],
                          "offline subscriptions retain the last ECG backlog unchanged")

                    device_same, ack_same = await connect("reconnect-boot-a")
                    message, reconnect_order = await until_message(ws, online)
                    check(ack_same["resume_block_seq"] == 45,
                          "same-boot reconnect returns the next retained block sequence")
                    check(message["device"]["boot_id"] == "reconnect-boot-a"
                          and not any(item.get("type") == "ecg" for item in reconnect_order),
                          "same-boot reconnect announces online before new ECG")
                    await device_same.live(ack_same["resume_block_seq"])
                    resumed, _ = await until_message(ws, lambda m: m.get("type") == "ecg")
                    check(resumed["block_seq"] == 45 and resumed["t0"] == 9.0,
                          "same-boot ECG resumes its relative timeline")
                    same_boot = await snapshot(ws_url)
                    check(len(same_boot["backlog"]) == 6
                          and same_boot["backlog"][:-1] == active["backlog"],
                          "same-boot reconnect preserves old backlog and appends new samples")

                    await device_same.close()
                    await until_message(ws, offline)
                    device_new, ack_new = await connect("reconnect-boot-b")
                    message, reboot_order = await until_message(ws, online)
                    check(message["device"]["boot_id"] == "reconnect-boot-b"
                          and ack_new["resume_block_seq"] == 0
                          and not any(item.get("type") == "ecg" for item in reboot_order),
                          "new boot announces its identity before resetting ECG sequence to zero")
                    rebooted = await snapshot(ws_url)
                    check(rebooted["device"]["online"] and rebooted["backlog"] == [],
                          "new boot clears old ring data before any new samples arrive")
                    await device_new.live(0)
                    first_new, _ = await until_message(ws, lambda m: m.get("type") == "ecg")
                    check(first_new["block_seq"] == 0 and first_new["t0"] == 0,
                          "new boot first ECG restarts at relative time zero")
                    new_backlog = await snapshot(ws_url)
                    check(len(new_backlog["backlog"]) == 1 and new_backlog["backlog"][0]["t0"] == 0,
                          "new boot backlog contains only its own samples")

                    # Do not close the TCP client: let the backend identify silence.
                    began = time.monotonic()
                    silent, _ = await until_message(ws, offline, timeout=4)
                    elapsed = time.monotonic() - began
                    check(silent["device"]["boot_id"] == "reconnect-boot-b" and elapsed < 4,
                          "silent-device timeout delivers offline telemetry within the controlled threshold")
                    await asyncio.wait_for(device_new.reader.read(), 2)
                    check(device_new.reader.at_eof(), "heartbeat timeout closes the simulated TCP transport")
                    after_timeout = await snapshot(ws_url)
                    check(not after_timeout["device"]["online"]
                          and after_timeout["backlog"] == new_backlog["backlog"],
                          "timeout retains the current boot's static backlog for a new page")
                    channels = await http.get("/api/notify-channels", headers=headers)
                    check(channels.status_code == 200 and "wechat" in channels.json()
                          and channels.json()["channels"] == [],
                          "test account has no notification channels configured")
        finally:
            for device in devices:
                await device.close()
            if process is not None and process.returncode is None:
                process.terminate()
                try:
                    await asyncio.wait_for(process.communicate(), 8)
                except asyncio.TimeoutError:
                    process.kill()
                    await process.communicate()
    check(process is not None and process.returncode is not None and not temporary_path.exists(),
          "temporary backend process and SQLite directory are removed")
    print(f"Reconnect integration checks: {CHECKS}; all passed.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", required=True)
    try:
        asyncio.run(run(parser.parse_args()))
    except Exception as error:
        print(f"FAIL {type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
