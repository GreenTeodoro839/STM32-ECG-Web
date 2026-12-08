from __future__ import annotations

import asyncio

import pytest

from app import protocol
from tests.support import TcpDevice, create_device, register_user


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
async def open_pairing(
    gateway, hw_uid: str = "a1b2c3d4", fw: str = "2.0.0"
) -> tuple[TcpDevice, str]:
    dev = await TcpDevice.connect("127.0.0.1", gateway.port)
    await dev.send_json(
        protocol.PAIR_REQ, {"hw_uid": hw_uid, "fw": fw}, tick_ms=100
    )
    frame = await dev.recv_type(protocol.PAIR_CODE)
    body = frame.json
    assert body["ok"] is True
    assert body["expires_s"] == protocol.PAIR_CODE_TTL_S
    assert len(body["code"]) == 6 and body["code"].isdigit()
    return dev, body["code"]


async def receive_pair_cfg(dev: TcpDevice, *, ping: bool = True) -> dict:
    seq = tick = 0
    if ping:
        seq, tick = await dev.send(protocol.PING, b"", tick_ms=2222)
    cfg = None
    pong_ok = not ping
    while True:
        frame = await dev.recv_frame()
        if frame.type == protocol.PAIR_CFG:
            cfg = frame
        elif frame.type == protocol.PONG:
            assert frame.seq == seq
            assert frame.tick_ms == tick
            assert frame.payload == b""
            pong_ok = True
        if cfg is not None and pong_ok:
            return cfg.json


async def ack_pairing(dev: TcpDevice, *, ok: bool = True, message: str = "saved"):
    await dev.send_json(protocol.PAIR_ACK, {"ok": ok, "message": message})


IOTDA = {
    "iotda_host": "iotda.example.com",
    "iotda_port": 8883,
    "iotda_device_id": "stm32-ecg-001",
    "iotda_secret": "huawei-secret",
}


# ---------------------------------------------------------------------------
# protocol frames and 'P4' EEPROM constraints
# ---------------------------------------------------------------------------
def test_pairing_frame_types_and_builders():
    assert protocol.PAIR_REQ == 0x04
    assert protocol.PAIR_ACK == 0x05
    assert protocol.PAIR_CODE == 0x84
    assert protocol.PAIR_CFG == 0x85
    for frame_type, name in (
        (protocol.PAIR_REQ, "PAIR_REQ"),
        (protocol.PAIR_ACK, "PAIR_ACK"),
        (protocol.PAIR_CODE, "PAIR_CODE"),
        (protocol.PAIR_CFG, "PAIR_CFG"),
    ):
        assert protocol.TYPE_NAMES[frame_type] == name
        assert frame_type in protocol.VALID_TYPES

    parser = protocol.FrameParser()
    (req,) = parser.feed(protocol.build_pair_req("a1b2c3d4", fw="2.0.0"))
    assert req.type == protocol.PAIR_REQ
    assert req.json == {"hw_uid": "a1b2c3d4", "fw": "2.0.0"}

    (ack,) = parser.feed(protocol.build_pair_ack(ok=False, message="eeprom bad"))
    assert ack.type == protocol.PAIR_ACK
    assert ack.json == {"ok": False, "message": "eeprom bad"}

    (code,) = parser.feed(protocol.build_pair_code("482915", expires_s=300))
    assert code.type == protocol.PAIR_CODE
    assert code.json == {"ok": True, "code": "482915", "expires_s": 300}
    with pytest.raises(protocol.ProtocolError):
        protocol.build_pair_code("12345")

    (cfg,) = parser.feed(
        protocol.build_pair_cfg(
            device_id="ecg-01", token="a" * 32, **IOTDA
        )
    )
    assert cfg.type == protocol.PAIR_CFG
    assert cfg.json == {
        "device_id": "ecg-01",
        "token": "a" * 32,
        **IOTDA,
    }
    disabled = protocol.build_pair_cfg(device_id="ecg-01", token="a" * 32)
    (disabled_frame,) = parser.feed(disabled)
    assert disabled_frame.json["iotda_host"] == ""
    assert disabled_frame.json["iotda_port"] == 0
    assert disabled_frame.json["iotda_device_id"] == ""
    assert disabled_frame.json["iotda_secret"] == ""


def test_pairing_config_validation_matches_eeprom_layout():
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(device_id="", token="a" * 32)
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(device_id="a" * 33, token="a" * 32)
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(device_id="ecg-01", token="")
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(device_id="ecg-01", token="t" * 65)
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(device_id='ecg"01', token="a" * 32)
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(device_id="ecg\\01", token="a" * 32)
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(device_id="ecg-01", token="密" * 20)

    # IoTDA is all-or-nothing (port 1883 alone is the UI default = disabled).
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(
            device_id="ecg-01",
            token="a" * 32,
            iotda_host="iotda.example.com",
        )
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(
            device_id="ecg-01",
            token="a" * 32,
            **{**IOTDA, "iotda_port": 70000},
        )
    disabled = protocol.validate_pair_config(
        device_id="ecg-01",
        token="a" * 32,
        iotda_host="",
        iotda_port=1883,
        iotda_device_id="",
        iotda_secret="",
    )
    assert disabled["iotda_port"] == 0
    assert disabled["iotda_host"] == ""

    # 32 + 64 + 120 + 64 + 32 would exceed the 181-byte 'P4' record.
    with pytest.raises(protocol.ProtocolError):
        protocol.validate_pair_config(
            device_id="d" * 32,
            token="t" * 64,
            iotda_host="h" * 120,
            iotda_port=1883,
            iotda_device_id="i" * 64,
            iotda_secret="s" * 32,
        )


# ---------------------------------------------------------------------------
# happy path: PAIR_REQ -> PAIR_CODE -> PING/PONG -> PAIR_CFG -> PAIR_ACK
# ---------------------------------------------------------------------------
async def test_pair_code_create_device_pushes_config_then_persists(
    empty_client, empty_gateway, empty_app
):
    alice = await register_user(empty_client, "alice", "secret123", "爱丽丝")
    manager = empty_app.state.manager
    store = empty_app.state.store
    dev, code = await open_pairing(empty_gateway)
    try:
        session = manager.pairings.get(code)
        assert session is not None
        assert session.hw_uid == "a1b2c3d4"
        assert session.fw == "2.0.0"

        request = asyncio.create_task(
            empty_client.post(
                "/api/devices",
                json={
                    "device_id": "ecg-pair",
                    "bed_name": "配对床",
                    "patient_note": "母亲",
                    "pair_code": code,
                    **IOTDA,
                },
                headers=alice["headers"],
            )
        )
        cfg = await receive_pair_cfg(dev)
        assert cfg["device_id"] == "ecg-pair"
        assert len(cfg["token"]) == 32
        assert cfg["iotda_host"] == IOTDA["iotda_host"]
        assert cfg["iotda_port"] == IOTDA["iotda_port"]
        assert cfg["iotda_device_id"] == IOTDA["iotda_device_id"]
        assert cfg["iotda_secret"] == IOTDA["iotda_secret"]

        # Until PAIR_ACK arrives the HTTP request is still waiting and no row
        # may exist yet: the board owns the EEPROM write.
        assert not request.done()
        assert store.get_device("ecg-pair") is None

        await ack_pairing(dev)
        response = await request
        assert response.status_code == 201, response.text
        body = response.json()
        assert body["device"]["device_id"] == "ecg-pair"
        assert body["device"]["my_role"] == "owner"
        assert body["device"]["iotda_configured"] is True
        assert body["device_token"] == cfg["token"]

        row = store.get_device("ecg-pair")
        assert row["device_token"] == cfg["token"]
        assert row["iotda_host"] == IOTDA["iotda_host"]
        assert row["iotda_port"] == IOTDA["iotda_port"]
        assert row["iotda_device_id"] == IOTDA["iotda_device_id"]
        assert row["iotda_secret"] == IOTDA["iotda_secret"]
        assert "iotda_secret" not in body["device"]
        assert "device_token" not in body["device"]
        assert code not in manager.pairings

        credentials = await empty_client.get(
            "/api/devices/ecg-pair/credentials", headers=alice["headers"]
        )
        assert credentials.status_code == 200
        credentials_body = credentials.json()
        assert credentials_body["device_token"] == cfg["token"]
        assert credentials_body["iotda_host"] == IOTDA["iotda_host"]
        assert credentials_body["iotda_port"] == IOTDA["iotda_port"]
        assert credentials_body["iotda_device_id"] == IOTDA["iotda_device_id"]
        assert credentials_body["iotda_secret"] == IOTDA["iotda_secret"]
        assert credentials_body["iotda_configured"] is True

        # The freshly provisioned device can boot and authenticate.
        await dev.close()
        fresh = await TcpDevice.connect("127.0.0.1", empty_gateway.port)
        try:
            ack = await fresh.hello(
                "ecg-pair", cfg["token"], boot_id="boot-paired", tick_ms=1000
            )
            assert ack.json["ok"] is True
            assert manager.get("ecg-pair").online is True
        finally:
            await fresh.close()
    finally:
        await dev.close()


async def test_pairing_rejected_by_device_creates_no_zombie_and_can_retry(
    empty_client, empty_gateway, empty_app
):
    alice = await register_user(empty_client, "alice")
    manager = empty_app.state.manager
    store = empty_app.state.store
    dev, code = await open_pairing(empty_gateway)
    try:
        payload = {
            "device_id": "ecg-retry",
            "bed_name": "重试床",
            "pair_code": code,
        }
        first = asyncio.create_task(
            empty_client.post(
                "/api/devices", json=payload, headers=alice["headers"]
            )
        )
        await receive_pair_cfg(dev)
        await ack_pairing(dev, ok=False, message="eeprom write failed")
        rejected = await first
        assert rejected.status_code == 422
        assert "eeprom write failed" in rejected.json()["detail"]
        assert store.get_device("ecg-retry") is None
        assert manager.get("ecg-retry") is None

        # The pairing session survives a failed write so the user can retry.
        session = manager.pairings.get(code)
        assert session is not None and session.in_flight is False

        second = asyncio.create_task(
            empty_client.post(
                "/api/devices", json=payload, headers=alice["headers"]
            )
        )
        await receive_pair_cfg(dev)
        await ack_pairing(dev)
        accepted = await second
        assert accepted.status_code == 201, accepted.text
        assert store.get_device("ecg-retry") is not None
        assert code not in manager.pairings
    finally:
        await dev.close()


# ---------------------------------------------------------------------------
# invalid / expired / timed-out / disconnected pairing
# ---------------------------------------------------------------------------
async def test_invalid_expired_and_malformed_pair_codes_never_create_devices(
    empty_client, empty_gateway, empty_app
):
    alice = await register_user(empty_client, "alice")
    store = empty_app.state.store
    manager = empty_app.state.manager

    malformed = await empty_client.post(
        "/api/devices",
        json={"device_id": "ecg-bad", "pair_code": "12345"},
        headers=alice["headers"],
    )
    assert malformed.status_code == 422
    assert store.get_device("ecg-bad") is None

    dev = await TcpDevice.connect("127.0.0.1", empty_gateway.port)
    try:
        result = manager.start_pairing(
            dev, {"hw_uid": "deadbeef", "fw": "2.0.0"}, ttl_s=0.05
        )
        code = result["code"]
        await asyncio.sleep(0.1)
        expired = await empty_client.post(
            "/api/devices",
            json={"device_id": "ecg-expired", "pair_code": code},
            headers=alice["headers"],
        )
        assert expired.status_code == 404
        assert "配对码" in expired.json()["detail"]
        assert store.get_device("ecg-expired") is None
        assert code not in manager.pairings
    finally:
        await dev.close()

    unknown = await empty_client.post(
        "/api/devices",
        json={"device_id": "ecg-unknown", "pair_code": "000001"},
        headers=alice["headers"],
    )
    assert unknown.status_code == 404
    assert store.get_device("ecg-unknown") is None


async def test_pairing_ack_timeout_leaves_no_device(
    empty_client, empty_gateway, empty_app
):
    empty_app.state.settings.pair_timeout_s = 0.3
    alice = await register_user(empty_client, "alice")
    store = empty_app.state.store
    manager = empty_app.state.manager
    dev, code = await open_pairing(empty_gateway)
    try:
        response = await empty_client.post(
            "/api/devices",
            json={"device_id": "ecg-timeout", "pair_code": code},
            headers=alice["headers"],
        )
        assert response.status_code == 504
        assert store.get_device("ecg-timeout") is None
        session = manager.pairings.get(code)
        assert session is not None and session.in_flight is False
    finally:
        await dev.close()


async def test_pairing_disconnect_fails_pending_http_request(
    empty_client, empty_gateway, empty_app
):
    alice = await register_user(empty_client, "alice")
    store = empty_app.state.store
    dev, code = await open_pairing(empty_gateway)
    request = asyncio.create_task(
        empty_client.post(
            "/api/devices",
            json={"device_id": "ecg-gone", "pair_code": code},
            headers=alice["headers"],
        )
    )
    await dev.recv_type(protocol.PAIR_CFG)
    await dev.close()
    response = await request
    assert response.status_code == 409
    assert store.get_device("ecg-gone") is None
    assert code not in empty_app.state.manager.pairings


# ---------------------------------------------------------------------------
# re-pairing an existing device
# ---------------------------------------------------------------------------
async def test_repair_existing_device_updates_config_and_rotates_token(
    empty_client, empty_gateway, empty_app
):
    alice = await register_user(empty_client, "alice")
    manager = empty_app.state.manager
    store = empty_app.state.store
    created = await create_device(
        empty_client,
        alice["headers"],
        device_id="ecg-repair",
        bed_name="旧床",
    )
    old_token = created["device_token"]
    patched = await empty_client.patch(
        "/api/devices/ecg-repair",
        json={**IOTDA, "iotda_secret": "old-secret"},
        headers=alice["headers"],
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["iotda_configured"] is True

    dev, code = await open_pairing(empty_gateway)
    try:
        request = asyncio.create_task(
            empty_client.post(
                "/api/devices/ecg-repair/pair",
                json={
                    "pair_code": code,
                    "rotate_token": True,
                    "iotda_host": "iotda-new.example.com",
                    "iotda_port": 1883,
                    "iotda_device_id": "stm32-new",
                    "iotda_secret": "new-secret",
                },
                headers=alice["headers"],
            )
        )
        cfg = await receive_pair_cfg(dev)
        assert cfg["device_id"] == "ecg-repair"
        assert cfg["token"] != old_token
        assert cfg["iotda_host"] == "iotda-new.example.com"
        assert cfg["iotda_port"] == 1883
        assert cfg["iotda_device_id"] == "stm32-new"
        assert cfg["iotda_secret"] == "new-secret"
        await ack_pairing(dev)
        response = await request
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["device"]["iotda_configured"] is True
        assert body["pairing"]["ok"] is True
        assert store.get_device("ecg-repair")["device_token"] == cfg["token"]
    finally:
        await dev.close()

    credentials = await empty_client.get(
        "/api/devices/ecg-repair/credentials", headers=alice["headers"]
    )
    assert credentials.json()["device_token"] == cfg["token"]
    assert credentials.json()["iotda_host"] == "iotda-new.example.com"
    assert credentials.json()["iotda_secret"] == "new-secret"

    # The old token is invalid; the rotated token authenticates.
    stale = await TcpDevice.connect("127.0.0.1", empty_gateway.port)
    await stale.send_json(
        protocol.HELLO,
        {
            "id": "ecg-repair",
            "token": old_token,
            "boot_id": "boot-stale",
            "net": "4g",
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
    try:
        await fresh.hello(
            "ecg-repair", cfg["token"], boot_id="boot-new-token", tick_ms=100
        )
        assert manager.get("ecg-repair").online is True
    finally:
        await fresh.close()

    # A follow-up pairing without IoTDA fields reuses the stored values and
    # keeps the current token; explicit empty strings disable IoTDA.
    dev2, code2 = await open_pairing(empty_gateway)
    try:
        keep = asyncio.create_task(
            empty_client.post(
                "/api/devices/ecg-repair/pair",
                json={"pair_code": code2},
                headers=alice["headers"],
            )
        )
        cfg2 = await receive_pair_cfg(dev2)
        assert cfg2["token"] == cfg["token"]
        assert cfg2["iotda_host"] == "iotda-new.example.com"
        assert cfg2["iotda_secret"] == "new-secret"
        await ack_pairing(dev2)
        kept = await keep
        assert kept.status_code == 200, kept.text
    finally:
        await dev2.close()

    dev3, code3 = await open_pairing(empty_gateway)
    try:
        disable = asyncio.create_task(
            empty_client.post(
                "/api/devices/ecg-repair/pair",
                json={
                    "pair_code": code3,
                    "iotda_host": "",
                    "iotda_port": 1883,
                    "iotda_device_id": "",
                    "iotda_secret": "",
                },
                headers=alice["headers"],
            )
        )
        cfg3 = await receive_pair_cfg(dev3)
        assert cfg3["iotda_host"] == ""
        assert cfg3["iotda_port"] == 0
        assert cfg3["iotda_device_id"] == ""
        assert cfg3["iotda_secret"] == ""
        await ack_pairing(dev3)
        disabled = await disable
        assert disabled.status_code == 200, disabled.text
        assert disabled.json()["device"]["iotda_configured"] is False
    finally:
        await dev3.close()


# ---------------------------------------------------------------------------
# credentials never leak through snapshots / shares / other roles
# ---------------------------------------------------------------------------
async def test_iotda_secrets_stay_owner_only(empty_client, empty_app):
    alice = await register_user(empty_client, "alice", "secret123", "爱丽丝")
    bob = await register_user(empty_client, "bob")
    created = await create_device(
        empty_client,
        alice["headers"],
        device_id="ecg-secret",
        bed_name="隐私床",
    )
    patched = await empty_client.patch(
        "/api/devices/ecg-secret",
        json={
            "iotda_host": "iotda.example.com",
            "iotda_port": 8883,
            "iotda_device_id": "stm32-private",
            "iotda_secret": "top-secret",
        },
        headers=alice["headers"],
    )
    assert patched.status_code == 200
    snapshot = patched.json()
    assert snapshot["iotda_configured"] is True
    assert "iotda_secret" not in snapshot
    assert "device_token" not in snapshot

    detail = await empty_client.get(
        "/api/devices/ecg-secret", headers=alice["headers"]
    )
    assert detail.json()["iotda_configured"] is True
    assert "iotda_secret" not in detail.json()
    assert "device_token" not in detail.json()

    # Non-members (and viewers) may never read credentials or pair.
    assert (
        await empty_client.get(
            "/api/devices/ecg-secret/credentials", headers=bob["headers"]
        )
    ).status_code == 403
    assert (
        await empty_client.post(
            "/api/devices/ecg-secret/pair",
            json={"pair_code": "123456"},
            headers=bob["headers"],
        )
    ).status_code == 403

    member = await empty_client.post(
        "/api/devices/ecg-secret/members",
        json={"username": "bob", "role": "viewer"},
        headers=alice["headers"],
    )
    assert member.status_code == 201
    viewer_detail = await empty_client.get(
        "/api/devices/ecg-secret", headers=bob["headers"]
    )
    assert viewer_detail.status_code == 200
    assert viewer_detail.json()["iotda_configured"] is True
    assert "iotda_secret" not in viewer_detail.json()
    assert "device_token" not in viewer_detail.json()
    assert (
        await empty_client.get(
            "/api/devices/ecg-secret/credentials", headers=bob["headers"]
        )
    ).status_code == 403

    share = await empty_client.post(
        "/api/devices/ecg-secret/shares",
        json={"label": "只读分享", "ttl_hours": 24},
        headers=alice["headers"],
    )
    assert share.status_code == 201
    public = await empty_client.get(f"/api/share/{share.json()['token']}")
    assert public.status_code == 200
    public_device = public.json()["device"]
    assert public_device["iotda_configured"] is True
    assert "iotda_secret" not in public_device
    assert "device_token" not in public_device

    # Only the owner can store IoTDA credentials.
    manager_member = await empty_client.patch(
        f"/api/devices/ecg-secret/members/{bob['user']['id']}",
        json={"role": "manager"},
        headers=alice["headers"],
    )
    assert manager_member.status_code == 200
    assert (
        await empty_client.patch(
            "/api/devices/ecg-secret",
            json={"iotda_host": "evil.example.com"},
            headers=bob["headers"],
        )
    ).status_code == 403
    assert (
        await empty_client.get(
            "/api/devices/ecg-secret/credentials", headers=bob["headers"]
        )
    ).status_code == 403
    assert (
        await empty_client.post(
            "/api/devices/ecg-secret/pair",
            json={"pair_code": "123456"},
            headers=bob["headers"],
        )
    ).status_code == 403
