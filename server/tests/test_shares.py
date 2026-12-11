from __future__ import annotations

import asyncio
import json
import struct

import pytest
import websockets
from httpx import AsyncClient
from websockets.exceptions import ConnectionClosed

from app import protocol
from tests.support import (
    TcpDevice,
    claim_devices,
    create_device,
    register_user,
    ws_message,
)


def _close_code(exc: Exception) -> int | None:
    code = getattr(exc, "code", None)
    if code is not None:
        return int(code)
    received = getattr(exc, "rcvd", None)
    if received is not None and getattr(received, "code", None) is not None:
        return int(received.code)
    return None


def _live_payload(block_seq: int, hr: int = 76) -> bytes:
    return protocol.encode_ecg_live(
        block_seq=block_seq,
        hr=hr,
        rhythm_code=1,
        sqi=96,
        ecg_flags=0x04,
        rr_ms=800,
        beat_count=block_seq + 1,
        samples=[2048 + ((index * 9) % 60) - 30 for index in range(50)],
    )


async def test_share_link_lifecycle_vitals_events_and_replay(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    bob = await register_user(client, "bob")
    carol = await register_user(client, "carol")

    created = await create_device(
        client, alice["headers"], device_id="ecg-share", bed_name="分享床位"
    )
    device_id = created["device"]["device_id"]
    for username, role in (("bob", "viewer"), ("carol", "manager")):
        member = await client.post(
            f"/api/devices/{device_id}/members",
            json={"username": username, "role": role},
            headers=alice["headers"],
        )
        assert member.status_code == 201

    base = manager.now_ms()
    event = store.insert_event(
        {
            "event_uid": "share-event-1",
            "device_id": device_id,
            "kind": "fall",
            "severity": "critical",
            "state": "on",
            "source": "edge",
            "t_start_ms": base,
        }
    )
    store.update_event_wave(
        int(event["id"]), 250, struct.pack("<4H", 2048, 2100, 1900, 2048)
    )
    session = manager.get(device_id)
    session.active_events[int(event["id"])] = store.get_event(int(event["id"]))
    session.recompute_alarms()
    store.insert_vitals(
        [
            {
                "device_id": device_id,
                "t_ms": base,
                "hr": 78,
                "rr_ms": 800,
                "sqi": 95,
                "rhythm_code": 1,
                "posture": "sitting",
                "motion_score": 4,
                "temp_c": 24.5,
                "humi_pct": 51.0,
                "press_hpa": 1013.0,
                "lux": 300,
                "env_level": "comfort",
                "net": "4g",
                "source": "live",
            }
        ]
    )

    assert (await client.get(
        f"/api/devices/{device_id}/shares", headers=alice["headers"]
    )).json() == {"shares": []}

    # viewer cannot create / list shares; manager can.
    assert (
        await client.post(
            f"/api/devices/{device_id}/shares",
            json={"label": "viewer"},
            headers=bob["headers"],
        )
    ).status_code == 403
    assert (
        await client.get(
            f"/api/devices/{device_id}/shares", headers=bob["headers"]
        )
    ).status_code == 403

    share_response = await client.post(
        f"/api/devices/{device_id}/shares",
        json={"label": "王医生复诊", "ttl_hours": 24},
        headers=carol["headers"],
    )
    assert share_response.status_code == 201, share_response.text
    share = share_response.json()
    assert share["device_id"] == device_id
    assert share["token"].startswith("shr_")
    assert share["label"] == "王医生复诊"
    assert share["created_by"] == "carol"
    assert share["revoked"] is False
    assert share["view_count"] == 0
    assert share["expires_at_ms"] > manager.now_ms()
    token = share["token"]

    listing = await client.get(
        f"/api/devices/{device_id}/shares", headers=alice["headers"]
    )
    assert listing.status_code == 200
    assert listing.json()["shares"][0]["token"] == token

    # Public access needs no Authorization header and is desensitised.
    public = await client.get(f"/api/share/{token}")
    assert public.status_code == 200, public.text
    body = public.json()
    assert body["share"] == {
        "label": "王医生复诊",
        "expires_at_ms": share["expires_at_ms"],
        "device_id": device_id,
    }
    assert body["device"]["my_role"] == "share"
    assert "config_shadow" not in body["device"]
    assert "device_token" not in body["device"]
    assert body["active_events"][0]["event_uid"] == "share-event-1"

    # View counter increments.
    await client.get(f"/api/share/{token}")
    updated = await client.get(
        f"/api/devices/{device_id}/shares", headers=alice["headers"]
    )
    assert updated.json()["shares"][0]["view_count"] == 2
    assert updated.json()["shares"][0]["last_viewed_at_ms"] is not None

    public_vitals = await client.get(
        f"/api/share/{token}/vitals", params={"limit": 10}
    )
    assert public_vitals.status_code == 200
    assert public_vitals.json()[0]["hr"] == 78

    public_events = await client.get(f"/api/share/{token}/events")
    assert public_events.status_code == 200
    assert [item["event_uid"] for item in public_events.json()] == ["share-event-1"]

    replay = await client.get(f"/api/share/{token}/events/{event['id']}/replay")
    assert replay.status_code == 200
    assert replay.json()["samples"] == [2048, 2100, 1900, 2048]

    # A share may never read another device's event.
    other = await create_device(
        client, alice["headers"], device_id="ecg-other", bed_name="另一床"
    )
    other_event = store.insert_event(
        {
            "event_uid": "other-event-1",
            "device_id": other["device"]["device_id"],
            "kind": "sos",
            "severity": "critical",
            "state": "on",
            "source": "edge",
            "t_start_ms": base + 1000,
        }
    )
    assert (
        await client.get(f"/api/share/{token}/events/{other_event['id']}/replay")
    ).status_code == 404

    # Manager can revoke; expired links return 410 as well.
    revoked = await client.delete(
        f"/api/devices/{device_id}/shares/{share['id']}", headers=carol["headers"]
    )
    assert revoked.status_code == 200
    assert (await client.get(f"/api/share/{token}")).status_code == 410
    assert (await client.get(f"/api/share/{token}/vitals")).status_code == 410
    assert (await client.get(f"/api/share/{token}/events")).status_code == 410
    assert (
        await client.get(f"/api/share/{token}/events/{event['id']}/replay")
    ).status_code == 410

    expiring = await client.post(
        f"/api/devices/{device_id}/shares",
        json={"label": "即将过期", "ttl_hours": 1},
        headers=alice["headers"],
    )
    expiring_token = expiring.json()["token"]
    store._execute(
        "UPDATE device_shares SET expires_at_ms = ? WHERE token = ?",
        (manager.now_ms() - 1000, expiring_token),
    )
    assert (await client.get(f"/api/share/{expiring_token}")).status_code == 410

    assert (await client.get("/api/share/shr_does_not_exist")).status_code == 404
    assert (
        await client.get("/api/share/shr_does_not_exist/vitals")
    ).status_code == 404


async def _register_and_claim(app, port: int) -> tuple[str, dict[str, str]]:
    async with AsyncClient(base_url=f"http://127.0.0.1:{port}") as http:
        response = await http.post(
            "/api/auth/register",
            json={"username": "alice", "password": "secret123"},
        )
        assert response.status_code == 200, response.text
        body = response.json()
        token = body["token"]
        headers = {"Authorization": f"Bearer {token}"}
        await claim_devices(app, body["user"], {"ecg-01": "token-1"})
    return token, headers


async def test_share_websocket_is_read_only_and_filtered(live_server):
    app, port = live_server
    manager = app.state.manager
    token, headers = await _register_and_claim(app, port)
    async with AsyncClient(base_url=f"http://127.0.0.1:{port}") as http:
        created = await http.post(
            "/api/devices/ecg-01/shares",
            json={"label": "WS 分享", "ttl_hours": 24},
            headers=headers,
        )
        assert created.status_code == 201, created.text
        share_token = created.json()["token"]
        share_id = created.json()["id"]

        dev = await TcpDevice.connect("127.0.0.1", app.state.gateway.port)
        try:
            await dev.hello("ecg-01", "token-1", boot_id="boot-share-ws", tick_ms=1000)
            url = f"ws://127.0.0.1:{port}/ws/share/{share_token}"
            async with websockets.connect(url) as ws:
                snapshot = json.loads(await ws.recv())
                assert snapshot["type"] == "snapshot"
                assert snapshot["device"]["device_id"] == "ecg-01"
                assert snapshot["device"]["my_role"] == "share"
                assert "config_shadow" not in snapshot["device"]
                assert "device_token" not in snapshot["device"]

                await dev.send(
                    protocol.ECG_LIVE, _live_payload(0), tick_ms=1200
                )
                ecg = await ws_message(ws, "ecg")
                assert ecg["device_id"] == "ecg-01"
                assert len(ecg["samples"]) == 50

                await dev.send_json(
                    protocol.TELEMETRY,
                    {
                        "posture": "supine",
                        "motion_score": 3,
                        "temp_c": 25.0,
                        "net": "4g",
                        "cfg_ver": 1,
                    },
                )
                telemetry = await ws_message(ws, "telemetry")
                assert telemetry["device"]["device_id"] == "ecg-01"
                assert telemetry["device"]["my_role"] == "share"
                assert "config_shadow" not in telemetry["device"]

                # Live events identify their device inside the event payload.
                await dev.send_json(
                    protocol.EVENT,
                    {
                        "event_uid": "share-ws-tachy-1",
                        "kind": "tachy",
                        "severity": "high",
                        "state": "on",
                        "orig_tick_ms": 1600,
                        "hr": 132,
                        "title": "端侧心动过速",
                        "meta": {},
                    },
                )
                event = await ws_message(ws, "event")
                assert event["event"]["device_id"] == "ecg-01"
                assert event["event"]["kind"] == "tachy"

                # Config changes and command updates are never forwarded.
                changed = await http.put(
                    "/api/devices/ecg-01/config",
                    json={"thr_high": 133},
                    headers=headers,
                )
                assert changed.status_code == 200
                command = await http.post(
                    "/api/devices/ecg-01/cmd",
                    json={"op": "beep", "params": {"pattern": "short"}},
                    headers=headers,
                )
                assert command.status_code == 200
                await dev.send(
                    protocol.ECG_LIVE, _live_payload(1), tick_ms=1400
                )
                seen_types = []
                for _ in range(8):
                    message = json.loads(
                        await asyncio.wait_for(ws.recv(), timeout=3.0)
                    )
                    seen_types.append(message["type"])
                    if message["type"] == "ecg":
                        break
                assert "config_shadow" not in seen_types
                assert "cmd_update" not in seen_types
                assert "ecg" in seen_types

            # Invalid / revoked shares close with 4404 / 4410.
            async with websockets.connect(
                f"ws://127.0.0.1:{port}/ws/share/shr_missing"
            ) as ws:
                with pytest.raises(ConnectionClosed) as info:
                    await ws.recv()
                assert _close_code(info.value) == 4404

            revoked = await http.delete(
                f"/api/devices/ecg-01/shares/{share_id}", headers=headers
            )
            assert revoked.status_code == 200
            async with websockets.connect(url) as ws:
                with pytest.raises(ConnectionClosed) as info:
                    await ws.recv()
                assert _close_code(info.value) == 4410
        finally:
            await dev.close()
