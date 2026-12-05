from __future__ import annotations

import asyncio
import json

import pytest
import websockets
from httpx import AsyncClient
from websockets.exceptions import ConnectionClosed, InvalidStatus

from app import protocol
from tests.support import TcpDevice, queue_message, wait_until, ws_message


def close_code(exc: Exception) -> int | None:
    code = getattr(exc, "code", None)
    if code is not None:
        return int(code)
    received = getattr(exc, "rcvd", None)
    if received is not None and getattr(received, "code", None) is not None:
        return int(received.code)
    return None


async def _connect_device(app) -> TcpDevice:
    gateway = app.state.gateway
    dev = await TcpDevice.connect("127.0.0.1", gateway.port)
    await dev.hello("ecg-01", "token-1", boot_id="boot-ws", tick_ms=100_000)
    return dev


async def _register_and_claim(port: int) -> tuple[str, dict[str, str]]:
    async with AsyncClient(base_url=f"http://127.0.0.1:{port}") as http:
        response = await http.post(
            "/api/auth/register",
            json={
                "username": "alice",
                "password": "secret123",
                "display_name": "爱丽丝",
            },
        )
        assert response.status_code == 200, response.text
        token = response.json()["token"]
        headers = {"Authorization": f"Bearer {token}"}
        for device_id, device_token in (("ecg-01", "token-1"), ("ecg-02", "token-2")):
            bound = await http.post(
                "/api/devices/bind",
                json={"device_id": device_id, "device_token": device_token},
                headers=headers,
            )
            assert bound.status_code == 200, bound.text
    return token, headers


def _live_payload(block_seq: int, hr: int = 74) -> bytes:
    return protocol.encode_ecg_live(
        block_seq=block_seq,
        hr=hr,
        rhythm_code=1,
        sqi=96,
        ecg_flags=0x04,
        rr_ms=810,
        beat_count=10 + block_seq,
        samples=[2048 + ((index * 11) % 80) - 40 for index in range(50)],
    )


async def test_ws_unknown_device_closes_4403(live_server):
    app, port = live_server
    token, _ = await _register_and_claim(port)
    async with websockets.connect(
        f"ws://127.0.0.1:{port}/ws/devices/missing?token={token}"
    ) as ws:
        with pytest.raises((ConnectionClosed, InvalidStatus)) as info:
            await ws.recv()
        if isinstance(info.value, ConnectionClosed):
            assert close_code(info.value) == 4403


async def test_ws_requires_valid_token(live_server):
    app, port = live_server
    for url in (
        f"ws://127.0.0.1:{port}/ws/devices/ecg-01",
        f"ws://127.0.0.1:{port}/ws/ward",
        f"ws://127.0.0.1:{port}/ws/devices/ecg-01?token=bad-token",
    ):
        async with websockets.connect(url) as ws:
            with pytest.raises((ConnectionClosed, InvalidStatus)) as info:
                await ws.recv()
            if isinstance(info.value, ConnectionClosed):
                assert close_code(info.value) == 4401


async def test_ws_device_stream_all_message_types(live_server):
    app, port = live_server
    manager = app.state.manager
    store = app.state.store
    token, headers = await _register_and_claim(port)
    dev = await _connect_device(app)
    try:
        await dev.send(protocol.ECG_LIVE, _live_payload(0), tick_ms=100_200)
        await wait_until(lambda: manager.get("ecg-01").last_block_seq == 0)

        url = f"ws://127.0.0.1:{port}/ws/devices/ecg-01?token={token}"
        async with websockets.connect(url) as ws:
            snapshot = json.loads(await ws.recv())
            assert snapshot["type"] == "snapshot"
            assert snapshot["device"]["device_id"] == "ecg-01"
            assert snapshot["device"]["online"] is True
            assert snapshot["active_events"] == []
            assert snapshot["backlog"]
            assert snapshot["backlog"][0]["samples"]

            await dev.send(protocol.ECG_LIVE, _live_payload(1, hr=76), tick_ms=100_400)
            ecg = await ws_message(ws, "ecg")
            assert ecg["device_id"] == "ecg-01"
            assert ecg["fs"] == 250
            assert ecg["hr"] == 76
            assert len(ecg["samples"]) == 50
            assert ecg["net"] == "wifi"

            await dev.send_json(
                protocol.TELEMETRY,
                {
                    "posture": "supine",
                    "tilt_deg": 3,
                    "motion_score": 4,
                    "steps": 100,
                    "temp_c": 25.6,
                    "humi_pct": 50.0,
                    "press_hpa": 1012.0,
                    "press_trend": "stable",
                    "lux": 200,
                    "light_state": "dim",
                    "env_level": "comfort",
                    "heat_index_c": 25.9,
                    "net": "wifi",
                    "wifi_rssi": -58,
                    "csq": 23,
                    "sdram_used_kb": 100,
                    "sdram_total_kb": 32768,
                    "sdram_pending_blocks": 0,
                    "cfg_ver": 1,
                    "uptime_s": 60,
                },
            )
            telemetry = await ws_message(ws, "telemetry")
            assert telemetry["device"]["env"]["temp_c"] == 25.6
            assert telemetry["device"]["imu"]["posture_label"] == "平躺"

            await dev.send_json(
                protocol.EVENT,
                {
                    "event_uid": "boot-ws-0001",
                    "kind": "sos",
                    "severity": "critical",
                    "state": "on",
                    "orig_tick_ms": 100_500,
                    "hr": 90,
                    "title": "SOS",
                    "meta": {"trigger": "key1_long"},
                },
            )
            event = await ws_message(ws, "event")
            assert event["action"] == "on"
            assert event["event"]["kind"] == "sos"
            assert event["event"]["label"] == "SOS 紧急呼叫"
            assert event["event"]["has_wave"] is False

            backfill = protocol.encode_ecg_backfill(
                batch_id=9,
                block_seq=50,
                orig_tick_ms=90_000,
                remain_blocks=0,
                hr=70,
                rhythm_code=1,
                sqi=90,
                ecg_flags=0x04,
                rr_ms=850,
                beat_count=20,
                samples=[2049] * 50,
            )
            await dev.send(protocol.ECG_BACKFILL, backfill, tick_ms=100_600)
            ack = await dev.recv_type(protocol.BACKFILL_ACK)
            assert ack.json == {"batch_id": 9, "ok": True}
            progress = await ws_message(ws, "backfill_progress")
            assert progress["done"] is True
            assert progress["total_blocks"] == 1
            assert progress["sync_pct"] == 100.0

            async with AsyncClient(base_url=f"http://127.0.0.1:{port}") as http:
                response = await http.post(
                    "/api/devices/ecg-01/cmd",
                    json={"op": "beep", "params": {"pattern": "alert"}},
                    headers=headers,
                )
                assert response.status_code == 200
                cmd = response.json()
                pending = await ws_message(ws, "cmd_update")
                assert pending["cmd"]["cmd_id"] == cmd["cmd_id"]
                assert pending["cmd"]["status"] == "pending"

                frame = await dev.recv_type(protocol.CMD)
                await dev.send_json(
                    protocol.CMD_ACK,
                    {
                        "cmd_id": cmd["cmd_id"],
                        "ok": True,
                        "cfg_ver": 1,
                        "saved_eeprom": False,
                        "message": "beeped",
                    },
                )
                acked = await ws_message(ws, "cmd_update")
                while acked["cmd"]["status"] != "acked":
                    acked = await ws_message(ws, "cmd_update")
                assert acked["cmd"]["rtt_ms"] is not None

                updated = await http.put(
                    "/api/devices/ecg-01/config",
                    json={"thr_high": 131},
                    headers=headers,
                )
                assert updated.status_code == 200
                shadow = await ws_message(ws, "config_shadow")
                assert shadow["config_shadow"]["sync_state"] == "pending"
                cfg_frame = await dev.recv_type(protocol.CMD)
                cfg = cfg_frame.json
                assert cfg["op"] == "set_cfg"
                assert cfg["params"]["cfg_ver"] == 2
                await dev.send_json(
                    protocol.CMD_ACK,
                    {
                        "cmd_id": cfg["cmd_id"],
                        "ok": True,
                        "cfg_ver": 2,
                        "saved_eeprom": True,
                        "message": "applied",
                    },
                )
                synced = await ws_message(ws, "config_shadow")
                while synced["config_shadow"]["sync_state"] != "synced":
                    synced = await ws_message(ws, "config_shadow")
                assert synced["config_shadow"]["reported"]["cfg_ver"] == 2
    finally:
        await dev.close()


async def test_ws_ward_snapshot_ecg_telemetry_and_event(live_server):
    app, port = live_server
    manager = app.state.manager
    token, _ = await _register_and_claim(port)
    url = f"ws://127.0.0.1:{port}/ws/ward?token={token}"
    async with websockets.connect(url) as ws:
        snapshot = json.loads(await ws.recv())
        assert snapshot["type"] == "ward_snapshot"
        assert len(snapshot["devices"]) == 2
        assert snapshot["active_events"] == []

        dev = await _connect_device(app)
        try:
            await ws_message(ws, "ward_telemetry")
            await dev.send(protocol.ECG_LIVE, _live_payload(0), tick_ms=100_200)
            ward_ecg = await ws_message(ws, "ward_ecg")
            assert ward_ecg["device_id"] == "ecg-01"
            assert ward_ecg["fs"] == 125
            assert len(ward_ecg["samples"]) == 25
            assert ward_ecg["hr"] == 74
            assert ward_ecg["ecg_flags"] == 0x04

            await dev.send_json(
                protocol.EVENT,
                {
                    "event_uid": "boot-ws-ward-1",
                    "kind": "symptom",
                    "severity": "info",
                    "state": "on",
                    "orig_tick_ms": 100_300,
                    "hr": 74,
                    "title": "患者症状打标",
                    "meta": {"note": "胸闷"},
                },
            )
            ward_event = await ws_message(ws, "ward_event")
            assert ward_event["action"] == "on"
            assert ward_event["event"]["kind"] == "symptom"

            await wait_until(lambda: manager.get("ecg-01").online)
        finally:
            await dev.close()


async def test_ws_device_snapshot_contains_active_events(live_server):
    app, port = live_server
    manager = app.state.manager
    store = app.state.store
    token, _ = await _register_and_claim(port)
    dev = await _connect_device(app)
    try:
        await dev.send_json(
            protocol.EVENT,
            {
                "event_uid": "boot-ws-active",
                "kind": "fall",
                "severity": "critical",
                "state": "on",
                "orig_tick_ms": 100_200,
                "hr": 120,
                "title": "跌倒",
                "meta": {"impact_g": 3.2},
            },
        )
        await wait_until(lambda: manager.get("ecg-01").active_events)
        async with websockets.connect(
            f"ws://127.0.0.1:{port}/ws/devices/ecg-01?token={token}"
        ) as ws:
            snapshot = json.loads(await ws.recv())
            assert snapshot["type"] == "snapshot"
            assert len(snapshot["active_events"]) == 1
            assert snapshot["active_events"][0]["event_uid"] == "boot-ws-active"
            assert snapshot["device"]["active_alarm_count"] == 1
            assert snapshot["device"]["highest_severity"] == "critical"
            assert snapshot["device"]["my_role"] == "owner"
    finally:
        await dev.close()


async def _register(port: int, username: str) -> tuple[str, dict[str, str]]:
    async with AsyncClient(base_url=f"http://127.0.0.1:{port}") as http:
        response = await http.post(
            "/api/auth/register",
            json={"username": username, "password": "secret123"},
        )
        assert response.status_code == 200, response.text
        token = response.json()["token"]
        return token, {"Authorization": f"Bearer {token}"}


async def _bind(port: int, headers: dict[str, str], device_id: str, device_token: str):
    async with AsyncClient(base_url=f"http://127.0.0.1:{port}") as http:
        response = await http.post(
            "/api/devices/bind",
            json={"device_id": device_id, "device_token": device_token},
            headers=headers,
        )
        assert response.status_code == 200, response.text


async def test_ws_device_permission_closes_4403(live_server):
    app, port = live_server
    alice_token, alice_headers = await _register(port, "alice")
    bob_token, bob_headers = await _register(port, "bob")
    await _bind(port, alice_headers, "ecg-01", "token-1")
    await _bind(port, bob_headers, "ecg-02", "token-2")

    async with websockets.connect(
        f"ws://127.0.0.1:{port}/ws/devices/ecg-01?token={bob_token}"
    ) as ws:
        with pytest.raises(ConnectionClosed) as info:
            await ws.recv()
        assert close_code(info.value) == 4403


async def test_ws_ward_only_pushes_permitted_beds(live_server):
    app, port = live_server
    alice_token, alice_headers = await _register(port, "alice")
    bob_token, bob_headers = await _register(port, "bob")
    await _bind(port, alice_headers, "ecg-01", "token-1")
    await _bind(port, bob_headers, "ecg-02", "token-2")

    dev_alice = await TcpDevice.connect("127.0.0.1", app.state.gateway.port)
    dev_bob = await TcpDevice.connect("127.0.0.1", app.state.gateway.port)
    try:
        await dev_alice.hello("ecg-01", "token-1", boot_id="boot-alice", tick_ms=1000)
        await dev_bob.hello("ecg-02", "token-2", boot_id="boot-bob", tick_ms=1000)

        async with websockets.connect(
            f"ws://127.0.0.1:{port}/ws/ward?token={alice_token}"
        ) as ws:
            snapshot = json.loads(await ws.recv())
            assert snapshot["type"] == "ward_snapshot"
            assert [item["device_id"] for item in snapshot["devices"]] == ["ecg-01"]
            assert snapshot["devices"][0]["my_role"] == "owner"

            # Drain the initial push from bob's HELLO (must not mention ecg-02).
            await dev_alice.send(
                protocol.ECG_LIVE, _live_payload(0), tick_ms=100_200
            )
            message = await ws_message(ws, "ward_ecg")
            assert message["device_id"] == "ecg-01"

            await dev_bob.send(
                protocol.ECG_LIVE, _live_payload(0), tick_ms=100_200
            )

            async def no_bob_message() -> bool:
                loop = asyncio.get_running_loop()
                deadline = loop.time() + 0.8
                while loop.time() < deadline:
                    try:
                        raw = await asyncio.wait_for(
                            ws.recv(), max(0.05, deadline - loop.time())
                        )
                    except asyncio.TimeoutError:
                        return True
                    msg = json.loads(raw)
                    if msg.get("device_id") == "ecg-02":
                        return False
                    if (msg.get("event") or {}).get("device_id") == "ecg-02":
                        return False
                    if msg.get("type") == "ward_telemetry":
                        ids = [item["device_id"] for item in msg.get("devices") or []]
                        if "ecg-02" in ids:
                            return False
                return True

            assert await no_bob_message() is True

        async with websockets.connect(
            f"ws://127.0.0.1:{port}/ws/ward?token={bob_token}"
        ) as ws:
            snapshot = json.loads(await ws.recv())
            assert [item["device_id"] for item in snapshot["devices"]] == ["ecg-02"]
    finally:
        await dev_alice.close()
        await dev_bob.close()
