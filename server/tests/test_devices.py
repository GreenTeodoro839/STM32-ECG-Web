from __future__ import annotations

import asyncio

from app import protocol
from tests.support import TcpDevice, register_user, wait_until


def _live_payload(block_seq: int, hr: int = 74) -> bytes:
    return protocol.encode_ecg_live(
        block_seq=block_seq,
        hr=hr,
        rhythm_code=1,
        sqi=96,
        ecg_flags=0x04,
        rr_ms=810,
        beat_count=10 + block_seq,
        samples=[2048 + ((index * 7) % 40) - 20 for index in range(50)],
    )


async def test_zero_provisioned_devices_then_dynamic_tcp_connection(
    empty_client, empty_app, empty_gateway
):
    client = empty_client
    manager = empty_app.state.manager
    alice = await register_user(client, "alice", "secret123", "爱丽丝")

    health = await client.get("/api/health")
    assert health.json()["devices_total"] == 0
    assert (await client.get("/api/devices", headers=alice["headers"])).json() == {
        "devices": []
    }

    # Auto-generated device id + 32-char token.
    created = await client.post(
        "/api/devices",
        json={"bed_name": "客厅监护", "patient_note": "父亲"},
        headers=alice["headers"],
    )
    assert created.status_code == 201, created.text
    body = created.json()
    device_id = body["device"]["device_id"]
    device_token = body["device_token"]
    assert device_id.startswith("ecg-")
    assert len(device_token) == 32
    assert body["device"]["my_role"] == "owner"
    assert body["device"]["owner_username"] == "alice"
    assert body["device"]["bed_name"] == "客厅监护"
    assert body["device"]["patient_note"] == "父亲"

    # The new device can immediately authenticate on the running TCP gateway.
    dev = await TcpDevice.connect("127.0.0.1", empty_gateway.port)
    try:
        ack = await dev.hello(
            device_id, device_token, boot_id="boot-dynamic", tick_ms=1000
        )
        assert ack.json["ok"] is True
        assert manager.get(device_id).online is True

        await dev.send(
            protocol.ECG_LIVE, _live_payload(0), tick_ms=1200
        )
        await dev.send_json(
            protocol.TELEMETRY,
            {
                "posture": "sitting",
                "motion_score": 5,
                "temp_c": 24.6,
                "humi_pct": 52.0,
                "press_hpa": 1013.0,
                "lux": 300,
                "light_state": "day",
                "env_level": "comfort",
                "net": "wifi",
                "cfg_ver": 1,
                "uptime_s": 10,
            },
            tick_ms=1300,
        )
        await wait_until(
            lambda: bool(
                empty_app.state.store.query_vitals(
                    device_id, 0, manager.now_ms() + 5000, 10
                )
            ),
            message="dynamic device live vitals were not persisted",
        )
        vitals = await client.get(
            f"/api/devices/{device_id}/vitals", headers=alice["headers"]
        )
        assert vitals.status_code == 200
        assert vitals.json()[0]["hr"] == 74

        detail = await client.get(
            f"/api/devices/{device_id}", headers=alice["headers"]
        )
        assert detail.json()["my_role"] == "owner"
        assert detail.json()["online"] is True
        assert detail.json()["imu"]["posture"] == "sitting"
        assert detail.json()["imu"]["posture_label"] == "静坐"

        # Another account cannot read it.
        bob = await register_user(client, "bob", "secret123", "鲍勃")
        assert (
            await client.get(
                f"/api/devices/{device_id}", headers=bob["headers"]
            )
        ).status_code == 403

        credentials = await client.get(
            f"/api/devices/{device_id}/credentials", headers=alice["headers"]
        )
        assert credentials.status_code == 200
        assert credentials.json() == {
            "device_id": device_id,
            "device_token": device_token,
            "tcp_port": empty_gateway.port,
        }

        # Rotate the device token: the old one is rejected, the new one works.
        rotated = await client.post(
            f"/api/devices/{device_id}/rotate-token", headers=alice["headers"]
        )
        assert rotated.status_code == 200
        new_token = rotated.json()["device_token"]
        assert new_token != device_token and len(new_token) == 32
    finally:
        await dev.close()

    stale = await TcpDevice.connect("127.0.0.1", empty_gateway.port)
    await stale.send_json(
        protocol.HELLO,
        {
            "id": device_id,
            "token": device_token,
            "boot_id": "boot-stale",
            "net": "wifi",
            "fs": 250,
            "n": 50,
            "fw": "2.0.0",
            "cfg_ver": 1,
            "sdram_pending_blocks": 0,
            "cap": [],
        },
        tick_ms=100,
    )
    assert await stale.wait_closed(timeout=2.0)

    fresh = await TcpDevice.connect("127.0.0.1", empty_gateway.port)
    await fresh.hello(device_id, new_token, boot_id="boot-fresh", tick_ms=100)

    # Deleting the device closes the live TCP transport and removes the session.
    deleted = await client.delete(
        f"/api/devices/{device_id}", headers=alice["headers"]
    )
    assert deleted.status_code == 200
    assert deleted.json() == {"ok": True}
    assert await fresh.wait_closed(timeout=3.0)
    await wait_until(
        lambda: manager.get(device_id) is None,
        message="deleted device session is still registered",
    )
    assert (
        await client.get(f"/api/devices/{device_id}", headers=alice["headers"])
    ).status_code == 404
    assert empty_app.state.store.get_device(device_id) is None


async def test_explicit_device_id_conflict_and_validation(empty_client):
    alice = await register_user(empty_client, "alice")
    first = await empty_client.post(
        "/api/devices",
        json={"device_id": "ecg-01", "bed_name": "01床"},
        headers=alice["headers"],
    )
    assert first.status_code == 201
    second = await empty_client.post(
        "/api/devices",
        json={"device_id": "ecg-01"},
        headers=alice["headers"],
    )
    assert second.status_code == 409
    invalid = await empty_client.post(
        "/api/devices",
        json={"device_id": "bad id!"},
        headers=alice["headers"],
    )
    assert invalid.status_code == 422


async def test_optional_request_bodies(empty_client, empty_app):
    alice = await register_user(empty_client, "alice")
    created = await empty_client.post("/api/devices", headers=alice["headers"])
    assert created.status_code == 201, created.text
    device_id = created.json()["device"]["device_id"]

    share = await empty_client.post(
        f"/api/devices/{device_id}/shares", headers=alice["headers"]
    )
    assert share.status_code == 201, share.text
    assert share.json()["label"] == ""
    assert share.json()["expires_at_ms"] is None

    event = empty_app.state.store.insert_event(
        {
            "event_uid": "optional-body-ack",
            "device_id": device_id,
            "kind": "fall",
            "severity": "critical",
            "state": "on",
            "source": "edge",
            "t_start_ms": empty_app.state.manager.now_ms(),
        }
    )
    ack = await empty_client.post(
        f"/api/events/{event['id']}/ack", headers=alice["headers"]
    )
    assert ack.status_code == 200, ack.text
    assert ack.json()["event"]["ack_by"] == "alice"


async def test_bind_flow_for_unclaimed_whitelist_device(client, app_env):
    settings = app_env.state.settings
    assert settings.devices == {"ecg-01": "token-1", "ecg-02": "token-2"}
    alice = await register_user(client, "alice")
    bob = await register_user(client, "bob")

    unknown = await client.post(
        "/api/devices/bind",
        json={"device_id": "ecg-99", "device_token": "x"},
        headers=alice["headers"],
    )
    assert unknown.status_code == 404

    wrong = await client.post(
        "/api/devices/bind",
        json={"device_id": "ecg-02", "device_token": "wrong"},
        headers=bob["headers"],
    )
    assert wrong.status_code == 403

    bound = await client.post(
        "/api/devices/bind",
        json={
            "device_id": "ecg-01",
            "device_token": "token-1",
            "bed_name": "主卧监护",
            "patient_note": "母亲",
        },
        headers=alice["headers"],
    )
    assert bound.status_code == 200, bound.text
    assert bound.json()["device"]["my_role"] == "owner"
    assert bound.json()["device"]["owner_username"] == "alice"
    assert bound.json()["device"]["bed_name"] == "主卧监护"
    assert bound.json()["device"]["patient_note"] == "母亲"

    conflict = await client.post(
        "/api/devices/bind",
        json={"device_id": "ecg-01", "device_token": "token-1"},
        headers=bob["headers"],
    )
    assert conflict.status_code == 409

    bob_bound = await client.post(
        "/api/devices/bind",
        json={"device_id": "ecg-02", "device_token": "token-2"},
        headers=bob["headers"],
    )
    assert bob_bound.status_code == 200
    assert bob_bound.json()["device"]["device_id"] == "ecg-02"

    # Each account only lists its own claimed device.
    alice_devices = await client.get("/api/devices", headers=alice["headers"])
    bob_devices = await client.get("/api/devices", headers=bob["headers"])
    assert [item["device_id"] for item in alice_devices.json()["devices"]] == [
        "ecg-01"
    ]
    assert [item["device_id"] for item in bob_devices.json()["devices"]] == ["ecg-02"]

    # Claimed devices can immediately connect over TCP with the stored token.
    dev = await TcpDevice.connect("127.0.0.1", app_env.state.gateway.port)
    try:
        await dev.hello("ecg-01", "token-1", boot_id="boot-bind", tick_ms=100)
        assert app_env.state.manager.get("ecg-01").online is True
    finally:
        await dev.close()
