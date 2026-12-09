from __future__ import annotations

import asyncio
import json
import struct

import pytest
from httpx import ASGITransport, AsyncClient

from app import protocol
from app.api import create_app
from app.session import SessionManager
from tests.support import FakeClock, TcpDevice, build_settings, queue_message, wait_until


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def live_payload(
    block_seq: int,
    *,
    hr: int = 74,
    rhythm: int = 1,
    sqi: int = 96,
    flags: int = 0x04,
    rr_ms: int = 810,
    beat_count: int = 1,
    samples: list[int] | None = None,
) -> bytes:
    if samples is None:
        samples = [2048 + ((index * 13 + block_seq * 7) % 120) - 60 for index in range(50)]
    return protocol.encode_ecg_live(
        block_seq=block_seq,
        hr=hr,
        rhythm_code=rhythm,
        sqi=sqi,
        ecg_flags=flags,
        rr_ms=rr_ms,
        beat_count=beat_count,
        samples=samples,
    )


async def send_live(dev: TcpDevice, tick: int, block_seq: int, **kwargs) -> None:
    await dev.send(
        protocol.ECG_LIVE, live_payload(block_seq, **kwargs), tick_ms=tick
    )


async def send_event(
    dev: TcpDevice,
    tick: int,
    *,
    kind: str = "fall",
    uid: str = "boot-A-0001",
    state: str = "on",
    severity: str = "critical",
    meta: dict | None = None,
    hr: int = 134,
    title: str = "端侧事件",
) -> dict:
    payload = {
        "event_uid": uid,
        "kind": kind,
        "severity": severity,
        "state": state,
        "orig_tick_ms": tick,
        "hr": hr,
        "title": title,
        "meta": meta if meta is not None else {},
    }
    await dev.send_json(protocol.EVENT, payload)
    return payload


async def connect_device(gateway, **hello_kwargs) -> TcpDevice:
    dev = await TcpDevice.connect("127.0.0.1", gateway.port)
    hello_kwargs.setdefault("tick_ms", 1000)
    await dev.hello(**hello_kwargs)
    return dev


async def send_backfill(
    dev: TcpDevice,
    *,
    batch_id: int,
    block_seq: int,
    orig_tick_ms: int,
    remain_blocks: int,
    samples: list[int],
    tick_ms: int | None = None,
    hr: int = 70,
    fs: int = 250,
) -> None:
    payload = protocol.encode_ecg_backfill(
        batch_id=batch_id,
        block_seq=block_seq,
        orig_tick_ms=orig_tick_ms,
        remain_blocks=remain_blocks,
        hr=hr,
        rhythm_code=1,
        sqi=95,
        ecg_flags=0x04,
        rr_ms=800,
        beat_count=1,
        samples=samples,
    )
    await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick_ms)
    ack = await dev.recv_type(protocol.BACKFILL_ACK)
    assert ack.json == {"batch_id": batch_id, "ok": True}


def _off_event_row(store, event_uid: str):
    row = store.get_event_by_uid(event_uid)
    return row if row is not None and row.get("state") == "off" else None


async def wait_cmd_update(queue, cmd_id: int, status: str, timeout: float = 4.0) -> dict:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        remaining = deadline - loop.time()
        assert remaining > 0, f"no cmd_update {cmd_id} -> {status}"
        message = await asyncio.wait_for(queue.get(), remaining)
        if message.get("type") != "cmd_update":
            continue
        cmd = message["cmd"]
        if int(cmd.get("cmd_id") or 0) == cmd_id and cmd.get("status") == status:
            return message


async def drain_queue(queue: asyncio.Queue) -> list[dict]:
    messages = []
    while True:
        try:
            messages.append(queue.get_nowait())
        except asyncio.QueueEmpty:
            return messages


# ---------------------------------------------------------------------------
# HELLO / PING / auth
# ---------------------------------------------------------------------------
async def test_hello_authenticates_and_pong_echoes(gateway, manager):
    dev = await TcpDevice.connect("127.0.0.1", gateway.port)
    ack = await dev.hello(
        "ecg-01", "token-1", boot_id="boot-hello", net="4g", tick_ms=1000
    )
    body = ack.json
    assert body["ok"] is True
    assert body["cfg_ver"] == 1
    assert body["resume_block_seq"] == 0
    assert abs(body["server_ts_ms"] - manager.now_ms()) < 5000

    session = manager.get("ecg-01")
    assert session.online is True
    assert session.boot_id == "boot-hello"
    assert session.link["net"] == "4g"
    assert session.capabilities

    seq, tick = await dev.send(protocol.PING, b"", tick_ms=1500)
    pong = await dev.recv_type(protocol.PONG)
    assert pong.seq == seq
    assert pong.tick_ms == 1500
    assert pong.payload == b""
    await dev.close()


async def test_hello_rejects_bad_token_unknown_device_and_times_out(gateway, manager):
    bad = await TcpDevice.connect("127.0.0.1", gateway.port)
    await bad.send(
        protocol.HELLO,
        protocol.build_json_payload(
            {
                "id": "ecg-01",
                "token": "wrong-token",
                "boot_id": "boot-x",
                "net": "4g",
                "fs": 250,
                "n": 50,
                "fw": "2.0.0",
                "cfg_ver": 1,
                "sdram_pending_blocks": 0,
                "cap": [],
            }
        ),
        tick_ms=100,
    )
    assert await bad.wait_closed(timeout=2.0)
    assert manager.get("ecg-01").online is False

    unknown = await TcpDevice.connect("127.0.0.1", gateway.port)
    await unknown.send(
        protocol.HELLO,
        protocol.build_json_payload(
            {
                "id": "ecg-99",
                "token": "whatever",
                "boot_id": "boot-y",
                "net": "4g",
                "fs": 250,
                "n": 50,
                "fw": "2.0.0",
                "cfg_ver": 1,
                "sdram_pending_blocks": 0,
                "cap": [],
            }
        ),
        tick_ms=100,
    )
    assert await unknown.wait_closed(timeout=2.0)

    # No HELLO within ECG_HELLO_TIMEOUT_S (0.4 s in tests) -> server closes.
    silent = await TcpDevice.connect("127.0.0.1", gateway.port)
    assert await silent.wait_closed(timeout=2.0)


# ---------------------------------------------------------------------------
# live / telemetry
# ---------------------------------------------------------------------------
async def test_live_stream_vitals_and_telemetry(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 10_000
    dev = await connect_device(
        gateway, boot_id="boot-live", tick_ms=tick, net="4g"
    )
    queue = manager.broadcaster.subscribe_device("ecg-01")
    try:
        for index in range(5):
            tick += 200
            clock.advance(200)
            await send_live(dev, tick, index, hr=74 + index, beat_count=10 + index)
        message = await queue_message(queue, "ecg")
        assert message["device_id"] == "ecg-01"
        assert message["block_seq"] == 0
        assert message["fs"] == 250
        assert message["hr"] == 74
        assert len(message["samples"]) == 50
        assert message["t0"] == 0.0
        assert message["net"] == "4g"

        session = manager.get("ecg-01")
        await wait_until(lambda: session.last_block_seq == 4)
        assert session.vitals["hr"] == 78
        assert len(session.ring) == 5
        assert session.backlog(10.0)

        rows = await wait_until(
            lambda: (
                lambda items: items if items and items[-1]["hr"] == 78 else None
            )(store.query_vitals("ecg-01", 0, manager.now_ms() + 1000, 100)),
            message="live vitals were not persisted",
        )
        assert rows and rows[0]["source"] == "live"
        assert rows[-1]["hr"] == 78

        telemetry = {
            "posture": "walking",
            "tilt_deg": 20,
            "motion_score": 31,
            "temp_c": 26.6,
            "humi_pct": 44.0,
            "press_hpa": 1009.5,
            "press_trend": "falling",
            "lux": 88,
            "light_state": "dim",
            "env_level": "warn",
            "heat_index_c": 27.1,
            "net": "4g",
            "csq": 22,
            "sdram_used_kb": 512,
            "sdram_total_kb": 32768,
            "sdram_pending_blocks": 3,
            "cfg_ver": 2,
            "uptime_s": 123,
        }
        await dev.send_json(protocol.TELEMETRY, telemetry)
        await wait_until(
            lambda: session.env.get("temp_c") == 26.6,
            message="telemetry was not applied",
        )
        assert session.imu["posture"] == "walking"
        assert session.env["press_trend"] == "falling"
        assert session.link["csq"] == 22
        assert session.uptime_s == 123
        assert session.reported_config["cfg_ver"] == 2
        assert session.sdram["pending_blocks"] == 3
        snapshot = manager.build_snapshot(session)
        assert snapshot["imu"]["posture_label"] == "活动行走"
        assert "steps" not in snapshot["imu"]
        assert snapshot["env"]["env_level"] == "warn"
        assert snapshot["config_shadow"]["desired"]["cfg_ver"] == 1
    finally:
        manager.broadcaster.unsubscribe_device("ecg-01", queue)
        await dev.close()


# ---------------------------------------------------------------------------
# events / wave capture
# ---------------------------------------------------------------------------
async def test_fall_event_captures_ten_second_wave(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 10_000
    dev = await connect_device(
        gateway, boot_id="boot-fall", tick_ms=tick, net="4g"
    )
    queue = manager.broadcaster.subscribe_device("ecg-01")
    try:
        for index in range(25):  # 5 s of history
            tick += 200
            clock.advance(200)
            await send_live(dev, tick, index, hr=80)
        envelope = [1.0, 1.4, 3.42, 1.2] + [1.0] * 96
        meta = {
            "impact_g": 3.42,
            "tilt_before_deg": 8,
            "tilt_after_deg": 81,
            "still_sec": 2.4,
            "confidence": 0.94,
            "acc_fs": 25,
            "acc_mag_g": envelope,
        }
        event_tick = tick
        await send_event(
            dev, event_tick, kind="fall", uid="boot-fall-0001", meta=meta, hr=134
        )
        event_message = await queue_message(queue, "event")
        assert event_message["action"] == "on"
        assert event_message["event"]["kind"] == "fall"
        assert event_message["event"]["severity"] == "critical"

        for index in range(30):  # fill 6 s after the event
            tick += 200
            clock.advance(200)
            await send_live(dev, tick, 25 + index, hr=100)

        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="fall", limit=1),
            message="fall event not stored",
        )
        row = stored[0]
        assert row["source"] == "edge"
        assert row["state"] == "on"
        assert row["acc_fs"] == 25
        assert len(json.loads(row["acc_json"])) == 100
        assert "acc_mag_g" not in json.loads(row["meta_json"])
        assert "acc_fs" not in json.loads(row["meta_json"])

        wave = await wait_until(
            lambda: store.get_event_wave(row["id"]),
            message="wave was not captured",
        )
        assert manager.get("ecg-01").active_events[row["id"]]["has_wave"] is True
        samples = struct.unpack(f"<{len(wave) // 2}H", wave)
        assert len(samples) == 2500  # 10 s × 250 Hz
        assert any(value != 2048 for value in samples)
        assert manager.get("ecg-01").captures == {}

        detail = manager.build_snapshot(manager.get("ecg-01"))
        assert detail["active_alarm_count"] == 1
        assert detail["highest_severity"] == "critical"
    finally:
        manager.broadcaster.unsubscribe_device("ecg-01", queue)
        await dev.close()


# ---------------------------------------------------------------------------
# commands / config shadow
# ---------------------------------------------------------------------------
async def test_command_ack_rtt_and_config_shadow(gateway, manager, store, client, auth_headers):
    dev = await connect_device(gateway, boot_id="boot-cmd", tick_ms=2000)
    queue = manager.broadcaster.subscribe_device("ecg-01")
    try:
        response = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "beep", "params": {"pattern": "alert", "duration_ms": 1000}},
            headers=auth_headers,
        )
        assert response.status_code == 200
        cmd = response.json()
        assert cmd["status"] == "pending"
        frame = await dev.recv_type(protocol.CMD)
        body = frame.json
        assert body["cmd_id"] == cmd["cmd_id"]
        assert body["op"] == "beep"
        assert body["params"]["pattern"] == "alert"

        await asyncio.sleep(0.05)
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
        acked = await wait_until(
            lambda: (lambda row: row if row and row["status"] == "acked" else None)(
                store.get_cmd(cmd["cmd_id"])
            ),
            message="command ACK was not processed",
        )
        assert acked["rtt_ms"] is not None and acked["rtt_ms"] >= 0
        assert acked["message"] == "beeped"
        await wait_cmd_update(queue, cmd["cmd_id"], "acked")

        updated = await client.put(
            "/api/devices/ecg-01/config",
            json={"thr_high": 132, "notch_50hz": False},
            headers=auth_headers,
        )
        assert updated.status_code == 200
        payload = updated.json()
        assert payload["cmd"]["op"] == "set_cfg"
        assert payload["cmd"]["status"] == "pending"
        assert payload["config_shadow"]["desired"]["cfg_ver"] == 2
        assert payload["config_shadow"]["sync_state"] == "pending"

        set_cfg = await dev.recv_type(protocol.CMD)
        cfg = set_cfg.json
        assert cfg["op"] == "set_cfg"
        assert cfg["params"]["cfg_ver"] == 2
        assert cfg["params"]["thr_high"] == 132
        assert cfg["params"]["notch_50hz"] is False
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
        await wait_until(
            lambda: manager.get("ecg-01").config_shadow()["sync_state"] == "synced",
            message="config shadow never became synced",
        )
        shadow = await client.get(
            "/api/devices/ecg-01/config", headers=auth_headers
        )
        assert shadow.json()["sync_state"] == "synced"
        assert shadow.json()["reported"]["cfg_ver"] == 2
        await wait_cmd_update(queue, cfg["cmd_id"], "acked")
    finally:
        manager.broadcaster.unsubscribe_device("ecg-01", queue)
        await dev.close()


async def test_mute_is_transient_and_state_follows_device_report(
    gateway, manager, store, client, auth_headers
):
    dev = await connect_device(gateway, boot_id="boot-mute", tick_ms=2000)
    try:
        response = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "mute", "params": {"duration_s": 60}},
            headers=auth_headers,
        )
        assert response.status_code == 200
        cmd = response.json()
        assert cmd["op"] == "mute"
        assert cmd["status"] == "sent"
        assert cmd["cmd_id"] > 0

        frame = await dev.recv_type(protocol.CMD)
        sent = frame.json
        assert sent["cmd_id"] == cmd["cmd_id"]
        assert sent["op"] == "mute"
        assert sent["params"]["duration_s"] == 60

        # Mute is fire-and-forget: even an ACK must not create command history.
        await dev.send_json(
            protocol.CMD_ACK,
            {"cmd_id": sent["cmd_id"], "ok": True, "message": "muted"},
        )
        assert store.list_cmds("ecg-01") == []

        sustained = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "mute", "params": {"duration_s": 0}},
            headers=auth_headers,
        )
        assert sustained.status_code == 200
        assert sustained.json()["status"] == "sent"
        sustained_frame = await dev.recv_type(protocol.CMD)
        assert sustained_frame.json["op"] == "mute"
        assert sustained_frame.json["params"]["duration_s"] == 0
        assert store.list_cmds("ecg-01") == []

        await send_event(
            dev,
            2100,
            kind="mute",
            uid="boot-mute-0001",
            severity="info",
            title="本地静音",
            meta={"source": "ap3216c_wave"},
        )
        await wait_until(
            lambda: manager.get("ecg-01").mute_active is True,
            message="device mute state was not applied",
        )
        snapshot = manager.build_snapshot(manager.get("ecg-01"))
        assert snapshot["mute_active"] is True
        assert snapshot["mute_source"] == "ap3216c_wave"
        assert store.list_events(device_id="ecg-01", kind="mute") == []

        # unmute is also transient and must not change cloud state optimistically.
        unmute = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "unmute", "params": {}},
            headers=auth_headers,
        )
        assert unmute.status_code == 200
        assert unmute.json()["status"] == "sent"
        unmute_frame = await dev.recv_type(protocol.CMD)
        assert unmute_frame.json["cmd_id"] == unmute.json()["cmd_id"]
        assert unmute_frame.json["op"] == "unmute"
        assert store.list_cmds("ecg-01") == []
        assert manager.get("ecg-01").mute_active is True

        await send_event(
            dev,
            2200,
            kind="mute",
            uid="boot-mute-0002",
            state="off",
            severity="info",
            title="取消静音",
        )
        await wait_until(
            lambda: manager.get("ecg-01").mute_active is False,
            message="device mute-off state was not applied",
        )
        assert manager.build_snapshot(manager.get("ecg-01"))["mute_since_ms"] is None
        assert store.list_events(device_id="ecg-01", kind="mute") == []
    finally:
        await dev.close()


async def test_hello_auto_pushes_desired_config(gateway, manager, store, client, auth_headers):
    updated = await client.put(
        "/api/devices/ecg-01/config",
        json={"thr_low": 48, "thr_high": 128},
        headers=auth_headers,
    )
    assert updated.status_code == 200
    assert updated.json()["cmd"] is None
    assert updated.json()["config_shadow"]["desired"]["cfg_ver"] == 2

    dev = await TcpDevice.connect("127.0.0.1", gateway.port)
    ack = await dev.hello("ecg-01", "token-1", boot_id="boot-cfg", cfg_ver=1, tick_ms=3000)
    assert ack.json["cfg_ver"] == 2

    frame = await dev.recv_type(protocol.CMD)
    body = frame.json
    assert body["op"] == "set_cfg"
    assert body["params"]["cfg_ver"] == 2
    assert body["params"]["thr_low"] == 48
    await dev.send_json(
        protocol.CMD_ACK,
        {
            "cmd_id": body["cmd_id"],
            "ok": True,
            "cfg_ver": 2,
            "saved_eeprom": True,
            "message": "applied",
        },
    )
    await wait_until(
        lambda: manager.get("ecg-01").config_shadow()["sync_state"] == "synced"
    )
    cmds = store.list_cmds("ecg-01")
    assert cmds[0]["operator"] == "system"
    assert cmds[0]["status"] == "acked"
    await dev.close()


async def test_emergency_phone_set_cfg_carries_both_fields(
    gateway, manager, store, client, auth_headers
):
    dev = await connect_device(gateway, boot_id="boot-phone", tick_ms=2000)
    try:
        # Simulate a legacy in-memory row: desired_config lacks the phone keys.
        session = manager.get("ecg-01")
        session.desired_config = {
            "cfg_ver": 1,
            "thr_low": 44,
            "thr_high": 118,
            "notch_50hz": True,
            "fs": 250,
            "fall_sens": "medium",
            "temp_high": 33.0,
            "temp_low": 12.0,
            "humi_high": 70.0,
        }
        updated = await client.put(
            "/api/devices/ecg-01/config",
            json={
                "emergency_phone_1": "13800138000",
                "emergency_phone_2": "120",
            },
            headers=auth_headers,
        )
        assert updated.status_code == 200
        assert updated.json()["config_shadow"]["desired"]["cfg_ver"] == 2
        frame = await dev.recv_type(protocol.CMD)
        body = frame.json
        assert body["op"] == "set_cfg"
        assert body["params"]["cfg_ver"] == 2
        assert body["params"]["emergency_phone_1"] == "13800138000"
        assert body["params"]["emergency_phone_2"] == "120"
        assert body["params"]["thr_low"] == 44
        await dev.send_json(
            protocol.CMD_ACK,
            {
                "cmd_id": body["cmd_id"],
                "ok": True,
                "cfg_ver": 2,
                "saved_eeprom": True,
                "message": "applied",
            },
        )
        await wait_until(
            lambda: manager.get("ecg-01").config_shadow()["sync_state"] == "synced"
        )

        # A threshold-only update must not drop the saved phone numbers.
        thresholds = await client.put(
            "/api/devices/ecg-01/config",
            json={"thr_low": 47},
            headers=auth_headers,
        )
        assert thresholds.status_code == 200
        assert thresholds.json()["config_shadow"]["desired"]["emergency_phone_1"] == "13800138000"
        frame = await dev.recv_type(protocol.CMD)
        body = frame.json
        assert body["params"]["thr_low"] == 47
        assert body["params"]["emergency_phone_1"] == "13800138000"
        assert body["params"]["emergency_phone_2"] == "120"
        await dev.send_json(
            protocol.CMD_ACK,
            {
                "cmd_id": body["cmd_id"],
                "ok": True,
                "cfg_ver": 3,
                "saved_eeprom": True,
                "message": "applied",
            },
        )

        # Clearing a number with "" is pushed as an empty string, not dropped.
        cleared = await client.put(
            "/api/devices/ecg-01/config",
            json={"emergency_phone_2": ""},
            headers=auth_headers,
        )
        assert cleared.status_code == 200
        frame = await dev.recv_type(protocol.CMD)
        body = frame.json
        assert body["params"]["emergency_phone_1"] == "13800138000"
        assert body["params"]["emergency_phone_2"] == ""
        await dev.send_json(
            protocol.CMD_ACK,
            {
                "cmd_id": body["cmd_id"],
                "ok": True,
                "cfg_ver": 4,
                "saved_eeprom": True,
                "message": "applied",
            },
        )
        await wait_until(
            lambda: (
                manager.get("ecg-01").config_shadow()["reported"] or {}
            ).get("emergency_phone_2")
            == "",
            message="cleared emergency phone never reached the reported config",
        )
        shadow = await client.get(
            "/api/devices/ecg-01/config", headers=auth_headers
        )
        assert shadow.json()["reported"]["emergency_phone_2"] == ""
    finally:
        await dev.close()

async def test_hello_syncs_emergency_phone_saved_while_offline(
    gateway, manager, store, client, auth_headers
):
    updated = await client.put(
        "/api/devices/ecg-01/config",
        json={"emergency_phone_1": "13800138000", "emergency_phone_2": "119"},
        headers=auth_headers,
    )
    assert updated.status_code == 200
    assert updated.json()["cmd"] is None  # device is offline
    assert updated.json()["config_shadow"]["desired"]["cfg_ver"] == 2

    dev = await TcpDevice.connect("127.0.0.1", gateway.port)
    ack = await dev.hello(
        "ecg-01", "token-1", boot_id="boot-phone-hello", cfg_ver=1, tick_ms=3000
    )
    assert ack.json["cfg_ver"] == 2
    frame = await dev.recv_type(protocol.CMD)
    body = frame.json
    assert body["op"] == "set_cfg"
    assert body["params"]["cfg_ver"] == 2
    assert body["params"]["emergency_phone_1"] == "13800138000"
    assert body["params"]["emergency_phone_2"] == "119"
    await dev.close()


# ---------------------------------------------------------------------------
# SOS acknowledgement closes the loop
# ---------------------------------------------------------------------------
async def test_ack_sos_sends_sos_ack_command(gateway, manager, store, client, auth_headers):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 5000
    dev = await connect_device(gateway, boot_id="boot-sos", tick_ms=tick)
    queue = manager.broadcaster.subscribe_device("ecg-01")
    try:
        event = await send_event(
            dev,
            tick,
            kind="sos",
            uid="boot-sos-0001",
            severity="critical",
            meta={"trigger": "key1_long"},
            title="患者长按 SOS 急呼",
        )
        await wait_until(
            lambda: manager.get("ecg-01").active_events,
            message="SOS event was not stored",
        )
        session = manager.get("ecg-01")
        assert session.sos_active is True

        stored = store.list_active_events("ecg-01")[0]
        response = await client.post(
            f"/api/events/{stored['id']}/ack",
            json={"ack_by": "值班护士", "note": "医护已响应"},
            headers=auth_headers,
        )
        assert response.status_code == 200
        body = response.json()
        assert body["event"]["ack_by"] == "值班护士"
        assert body["cmd"] is not None
        assert body["cmd"]["op"] == "sos_ack"

        cmd_frame = await dev.recv_type(protocol.CMD)
        cmd = cmd_frame.json
        assert cmd["op"] == "sos_ack"
        assert cmd["params"]["ack_by"] == "值班护士"
        assert cmd["cmd_id"] == body["cmd"]["cmd_id"]
        await dev.send_json(
            protocol.CMD_ACK,
            {
                "cmd_id": cmd["cmd_id"],
                "ok": True,
                "cfg_ver": 1,
                "saved_eeprom": False,
                "message": "sos cleared",
            },
        )
        await wait_until(
            lambda: store.get_cmd(cmd["cmd_id"])["status"] == "acked"
        )

        # Device confirms the local SOS has been cleared.
        await send_event(
            dev,
            tick + 1000,
            kind="sos",
            uid=event["event_uid"],
            state="off",
            severity="info",
            meta={},
            title="SOS 已解除",
        )
        await wait_until(lambda: manager.get("ecg-01").sos_active is False)
        closed = store.get_event(stored["id"])
        assert closed["state"] == "off"
        assert closed["t_end_ms"] is not None
    finally:
        manager.broadcaster.unsubscribe_device("ecg-01", queue)
        await dev.close()


# ---------------------------------------------------------------------------
# SOS acknowledgement retry after a link drop
# ---------------------------------------------------------------------------
async def test_same_boot_reconnect_resends_acked_sos(
    gateway, manager, store, client, auth_headers
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 7000
    dev = await connect_device(gateway, boot_id="boot-sos-retry", tick_ms=tick)
    try:
        await send_event(
            dev,
            tick,
            kind="sos",
            uid="boot-sos-retry-0001",
            severity="critical",
            meta={"trigger": "key1_long"},
            title="患者长按 SOS 急呼",
        )
        await wait_until(
            lambda: manager.get("ecg-01").active_events,
            message="SOS event was not stored",
        )
        session = manager.get("ecg-01")
        assert session.sos_active is True
        stored = store.list_active_events("ecg-01")[0]

        response = await client.post(
            f"/api/events/{stored['id']}/ack",
            json={"ack_by": "值班护士", "note": "已到床旁"},
            headers=auth_headers,
        )
        assert response.status_code == 200
        first_cmd_id = response.json()["cmd"]["cmd_id"]
        first = await dev.recv_type(protocol.CMD)
        assert first.json["op"] == "sos_ack"
        assert first.json["cmd_id"] == first_cmd_id

        # The link drops before the device answers.  The cloud keeps the event
        # acknowledged + active while the original command times out.
        await dev.close()
        await wait_until(
            lambda: store.get_cmd(first_cmd_id)["status"] == "timeout",
            timeout=4.0,
            message="sos_ack was not marked as timed out",
        )
        assert manager.get("ecg-01").sos_active is True
        assert store.get_event(stored["id"])["ack_at_ms"] is not None
    finally:
        await dev.close()

    # Same boot_id reconnect: post_hello must resend sos_ack even though the
    # desired configuration is already reported as current.
    reconnected = await connect_device(
        gateway, boot_id="boot-sos-retry", tick_ms=tick + 500
    )
    try:
        resent = await reconnected.recv_type(protocol.CMD)
        body = resent.json
        assert body["op"] == "sos_ack"
        assert body["params"]["ack_by"] == "值班护士"
        assert body["params"]["note"] == "已到床旁"
        row = store.get_cmd(body["cmd_id"])
        assert row["operator"] == "值班护士"
        assert row["message"] == "auto sos acknowledge sync"

        await reconnected.send_json(
            protocol.CMD_ACK,
            {
                "cmd_id": body["cmd_id"],
                "ok": True,
                "cfg_ver": 1,
                "saved_eeprom": False,
                "message": "sos cleared",
            },
        )
        await wait_until(lambda: store.get_cmd(body["cmd_id"])["status"] == "acked")

        await send_event(
            reconnected,
            tick + 1500,
            kind="sos",
            uid="boot-sos-retry-0001",
            state="off",
            severity="info",
            meta={},
            title="SOS 已解除",
        )
        await wait_until(lambda: manager.get("ecg-01").sos_active is False)
        closed = store.get_event(stored["id"])
        assert closed["state"] == "off"
        assert closed["t_end_ms"] is not None
        assert manager.get("ecg-01").active_events == {}
    finally:
        await reconnected.close()


async def test_reboot_never_resends_acked_sos(
    gateway, manager, store, client, auth_headers
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 9000
    dev = await connect_device(gateway, boot_id="boot-sos-reboot", tick_ms=tick)
    try:
        await send_event(
            dev,
            tick,
            kind="sos",
            uid="boot-sos-reboot-0001",
            severity="critical",
            meta={"trigger": "key1_long"},
            title="患者长按 SOS 急呼",
        )
        await wait_until(
            lambda: manager.get("ecg-01").active_events,
            message="SOS event was not stored",
        )
        stored = store.list_active_events("ecg-01")[0]
        response = await client.post(
            f"/api/events/{stored['id']}/ack",
            json={"ack_by": "值班护士", "note": "已到床旁"},
            headers=auth_headers,
        )
        assert response.status_code == 200
        first = await dev.recv_type(protocol.CMD)
        assert first.json["op"] == "sos_ack"
    finally:
        await dev.close()

    # A new boot_id is a real reboot: attach() closes the old event and clears
    # active_events, so post_hello must not replay the acknowledgement.
    rebooted = await connect_device(
        gateway, boot_id="boot-sos-rebooted", tick_ms=300
    )
    try:
        closed = store.get_event(stored["id"])
        assert closed["state"] == "off"
        assert closed["t_end_ms"] is not None
        session = manager.get("ecg-01")
        assert session.boot_id == "boot-sos-rebooted"
        assert session.active_events == {}
        assert session.sos_active is False
        with pytest.raises(asyncio.TimeoutError):
            await rebooted.recv_type(protocol.CMD, timeout=0.6)
        auto = [
            cmd
            for cmd in store.list_cmds("ecg-01")
            if cmd["message"] == "auto sos acknowledge sync"
        ]
        assert auto == []
    finally:
        await rebooted.close()


# ---------------------------------------------------------------------------
# boot_id continuity: reconnect on 4G, then reboot
# ---------------------------------------------------------------------------
async def test_same_boot_id_reconnects_without_resetting_timeline(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 10_000
    dev1 = await TcpDevice.connect("127.0.0.1", gateway.port)
    await dev1.hello("ecg-01", "token-1", boot_id="boot-shared", tick_ms=tick)
    await send_live(dev1, tick + 200, 0, hr=70)
    clock.advance(200)
    await send_event(
        dev1,
        tick + 200,
        kind="sos",
        uid="boot-shared-sos",
        severity="critical",
        title="SOS",
    )
    session = manager.get("ecg-01")
    await wait_until(lambda: len(session.ring) == 1 and session.active_events)
    ring_before = [block.t0 for block in session.ring]
    event_ids = set(session.active_events)

    dev2 = await TcpDevice.connect("127.0.0.1", gateway.port)
    await dev2.hello("ecg-01", "token-1", boot_id="boot-shared", tick_ms=tick + 400)
    assert await dev1.wait_closed(timeout=2.0)
    assert session.online is True
    assert session.boot_id == "boot-shared"
    assert [block.t0 for block in session.ring] == ring_before
    assert set(session.active_events) == event_ids
    assert session.link["net"] == "4g"
    assert session.sos_active is True

    await send_live(dev2, tick + 600, 1, hr=72)
    await wait_until(lambda: session.last_block_seq == 1)
    assert [block.t0 for block in session.ring] == [0.0, 0.2]
    assert store.list_link_logs("ecg-01") == []

    # A different boot_id is a real reboot: timeline/alarms reset.
    dev3 = await TcpDevice.connect("127.0.0.1", gateway.port)
    await dev3.hello(
        "ecg-01", "token-1", boot_id="boot-new", net="4g", tick_ms=200
    )
    assert await dev2.wait_closed(timeout=2.0)
    assert session.boot_id == "boot-new"
    assert len(session.ring) == 0
    assert session.active_events == {}
    assert session.sos_active is False
    closed = store.get_event(list(event_ids)[0])
    assert closed["state"] == "off"
    assert closed["t_end_ms"] is not None

    await send_live(dev3, 400, 0, hr=75)
    await wait_until(lambda: len(session.ring) == 1)
    assert session.ring[0].t0 == 0.0
    await dev3.close()


# ---------------------------------------------------------------------------
# SDRAM backfill
# ---------------------------------------------------------------------------
async def test_backfill_persists_history_and_reports_progress(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 100_000
    dev = await connect_device(gateway, boot_id="boot-bf", tick_ms=tick)
    queue = manager.broadcaster.subscribe_device("ecg-01")
    try:
        await send_live(dev, tick + 200, 0, hr=70)
        clock.advance(200)
        session = manager.get("ecg-01")
        await wait_until(lambda: session.last_block_seq == 0 and session.ring)
        ring_before = list(session.ring)
        last_t0 = session.last_live_t0
        await drain_queue(queue)

        origin = tick - 20_000
        progress = []
        for index in range(4):
            orig_tick = origin + index * 200
            remain = 3 - index
            payload = protocol.encode_ecg_backfill(
                batch_id=100 + index,
                block_seq=50 + index,
                orig_tick_ms=orig_tick,
                remain_blocks=remain,
                hr=66 + index,
                rhythm_code=1,
                sqi=90,
                ecg_flags=0x04,
                rr_ms=900,
                beat_count=100 + index,
                samples=[2048 + index] * 50,
            )
            await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick + 400 + index)
            ack = await dev.recv_type(protocol.BACKFILL_ACK)
            assert ack.json == {"batch_id": 100 + index, "ok": True}
            if index == 0:
                # Retransmission with the same batch_id: ACKed but not double-counted.
                await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick + 400 + index)
                duplicate_ack = await dev.recv_type(protocol.BACKFILL_ACK)
                assert duplicate_ack.json == {"batch_id": 100, "ok": True}

        done = None
        # Collect progress messages until the completion message.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 3.0
        while True:
            remaining = deadline - loop.time()
            assert remaining > 0, "backfill_progress was not broadcast"
            message = await asyncio.wait_for(queue.get(), remaining)
            if message.get("type") != "backfill_progress":
                continue
            progress.append(message)
            if message["done"]:
                break
        final = progress[-1]
        assert final["synced_blocks"] == 4
        assert final["pending_blocks"] == 0
        assert final["total_blocks"] == 4
        assert final["sync_pct"] == 100.0
        assert final["syncing"] is False
        assert final["filled_from_ms"] is not None
        assert final["filled_to_ms"] >= final["filled_from_ms"]
        assert any(message["done"] is False for message in progress)

        rows = store.query_vitals("ecg-01", 0, manager.now_ms() + 1000, 100)
        backfill_rows = [row for row in rows if row["source"] == "backfill"]
        assert backfill_rows
        assert backfill_rows[0]["hr"] in (66, 67, 68, 69)
        assert session.sdram["pending_blocks"] == 0
        assert session.backfill.syncing is False
        assert list(session.ring) == ring_before
        assert session.last_live_t0 == last_t0

        logs = store.list_link_logs("ecg-01")
        events = [row["event"] for row in logs]
        assert "backfill_start" in events
        assert "backfill_complete" in events
        completion = next(row for row in logs if row["event"] == "backfill_complete")
        assert completion["blocks"] == 4

        # Backfill must never leak into the live ECG stream.
        await asyncio.sleep(0.1)
        leaked = [
            message
            for message in await drain_queue(queue)
            if message.get("type") == "ecg"
        ]
        assert leaked == []
    finally:
        manager.broadcaster.unsubscribe_device("ecg-01", queue)
        await dev.close()


async def test_backfill_fills_missing_event_wave(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 100_000
    dev = await connect_device(gateway, boot_id="boot-bfw", tick_ms=tick)
    try:
        await send_event(
            dev,
            tick,
            kind="fall",
            uid="boot-bfw-0001",
            severity="critical",
            meta={"impact_g": 3.1, "acc_fs": 25, "acc_mag_g": [1.0, 3.1, 1.0]},
            title="跌倒",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="fall", limit=1)
        )
        event_id = stored[0]["id"]
        assert store.get_event_wave(event_id) is None

        # 11 × 1 s blocks cover [-5 s, +6 s] around the event.
        origin = tick - 5000
        for index in range(11):
            payload = protocol.encode_ecg_backfill(
                batch_id=200 + index,
                block_seq=100 + index,
                orig_tick_ms=origin + index * 1000,
                remain_blocks=10 - index,
                hr=90,
                rhythm_code=1,
                sqi=92,
                ecg_flags=0x04,
                rr_ms=700,
                beat_count=300 + index,
                samples=[3000] * 250,
            )
            await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick + 1000 + index)
            clock.advance(1000)
            ack = await dev.recv_type(protocol.BACKFILL_ACK)
            assert ack.json["ok"] is True

        wave = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="backfill did not complete the event wave",
        )
        samples = struct.unpack(f"<{len(wave) // 2}H", wave)
        assert len(samples) == 2500
        assert samples.count(3000) > 2000
    finally:
        await dev.close()


# ---------------------------------------------------------------------------
# Historical / seam / late-event waveform assembly (scheme A regressions)
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("kind", ["tachy", "brady", "sos"])
async def test_historical_outage_event_wave_is_complete(
    gateway, manager, store, kind
):
    """EVENT first, then a reconnecting ECG_LIVE, then BACKFILL frames."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    boot_id = f"boot-hist-{kind}"
    dev = await connect_device(gateway, boot_id=boot_id, tick_ms=tick)
    try:
        event_tick = tick - 600_000  # the alarm happened 10 minutes ago
        await send_event(
            dev,
            event_tick,
            kind=kind,
            uid=f"{boot_id}-0001",
            severity="critical" if kind == "sos" else "high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind=kind, limit=1),
            message="historical event was not stored",
        )
        event_id = int(stored[0]["id"])
        assert stored[0]["t_start_ms"] == event_tick + (clock.now - tick)

        # A live frame after the reconnect advances the wall clock / live
        # progress in the old implementation and used to kill the capture.
        clock.advance(200)
        await send_live(dev, tick + 200, 5000, hr=80)

        for index in range(10):
            first_sample_tick = event_tick - 5000 + index * 1000
            await send_backfill(
                dev,
                batch_id=1000 + index,
                block_seq=100 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=9 - index,
                samples=[3000 + index] * 250,
                tick_ms=tick,
            )

        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="historical event wave was not assembled",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert len(values) == 2500
        assert all(value != 2048 for value in values)
    finally:
        await dev.close()


async def test_event_wave_crosses_live_backfill_seam(gateway, manager, store):
    """Half the ±5 s window is pre-outage live, half is BACKFILL."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 10_000
    dev1 = await connect_device(gateway, boot_id="boot-seam", tick_ms=tick)
    event_tick = 15_000
    for index in range(25):
        clock.advance(200)
        await send_live(
            dev1,
            10_200 + index * 200,
            index,
            samples=[1000] * 50,
        )
    # Disconnect flushes the batched live rows before the seam is assembled.
    await dev1.close()
    await wait_until(
        lambda: store.count_ecg_blocks("ecg-01") == 25,
        message="pre-outage live blocks were not persisted",
    )

    # The device is offline for ten minutes; the same boot id reconnects and
    # only then delivers the queued EVENT.  Its left half is pre-outage live
    # data, its right half arrives as BACKFILL.
    clock.advance(600_000)
    dev2 = await connect_device(
        gateway, boot_id="boot-seam", tick_ms=event_tick + 600_000
    )
    try:
        await send_event(
            dev2,
            event_tick,
            kind="tachy",
            uid="boot-seam-0001",
            severity="high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="tachy", limit=1),
            message="seam event was not stored",
        )
        event_id = int(stored[0]["id"])
        assert stored[0]["t_start_ms"] == event_tick + (clock.now - (event_tick + 600_000))
        for index in range(5):
            first_sample_tick = event_tick + index * 1000
            await send_backfill(
                dev2,
                batch_id=2000 + index,
                block_seq=100 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=4 - index,
                samples=[3000] * 250,
                tick_ms=event_tick + 600_000,
            )
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="seam event wave was not assembled",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert len(values) == 2500
        assert values[:1250] == [1000] * 1250
        assert values[1250:] == [3000] * 1250
    finally:
        await dev2.close()


async def test_short_outage_residual_ring_does_not_write_partial(
    gateway, manager, store
):
    """One stale ring block must not freeze a 2048-filled wave."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-short", tick_ms=tick)
    try:
        event_tick = tick - 6000
        await send_live(dev, tick - 6000, 0, samples=[1111] * 50)
        await send_event(
            dev,
            event_tick,
            kind="brady",
            uid="boot-short-0001",
            severity="high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="brady", limit=1),
            message="short-outage event was not stored",
        )
        event_id = int(stored[0]["id"])

        # This live frame advances last_sample_wall_ms in the old code.
        clock.advance(200)
        await send_live(dev, tick + 200, 1, samples=[2222] * 50)
        await asyncio.sleep(0.15)
        assert store.get_event_wave(event_id) is None

        for index in range(10):
            first_sample_tick = event_tick - 5000 + index * 1000
            await send_backfill(
                dev,
                batch_id=3000 + index,
                block_seq=200 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=9 - index,
                samples=[3000] * 250,
                tick_ms=tick,
            )
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="short-outage event wave was not repaired",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert len(values) == 2500
        assert values.count(3000) > 2400
        assert values.count(2048) <= 25
    finally:
        await dev.close()


async def test_4g_clock_jitter_seam_assembles_on_tick_axis(
    gateway, manager, store
):
    """+300 ms HELLO offset must not open a hole at the outage seam.

    The pre-outage live blocks were anchored by the converged (minimum)
    offset of the old session; the reconnecting session's EVENT and first
    BACKFILL frames are anchored by a single HELLO sample that arrives 300 ms
    late.  Only the device tick axis can stitch them without a gap.
    """
    clock = FakeClock()
    manager.set_clock(clock)
    tick0 = 10_000
    event_tick = tick0 + 5_000
    dev1 = await connect_device(gateway, boot_id="boot-jitter", tick_ms=tick0)
    for index in range(25):  # 5 s of pre-outage live data
        clock.advance(200)
        await send_live(
            dev1,
            tick0 + (index + 1) * 200,
            index,
            samples=[1000] * 50,
        )
    await dev1.close()
    await wait_until(
        lambda: store.count_ecg_blocks("ecg-01") == 25,
        message="pre-outage live blocks were not flushed",
    )

    clock.advance(600_000)
    # The reconnect HELLO reaches the server 300 ms after its device tick,
    # simulating one-way 4G delay; the >30 s outage cleared the old clock
    # window, so this single sample defines the new wall offset.
    clock.advance(300)
    dev2 = await connect_device(
        gateway, boot_id="boot-jitter", tick_ms=event_tick + 600_000
    )
    try:
        await send_event(
            dev2,
            event_tick,
            kind="tachy",
            uid="boot-jitter-0001",
            severity="high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="tachy", limit=1),
            message="jittered seam event was not stored",
        )
        event_id = int(stored[0]["id"])
        assert stored[0]["boot_id"] == "boot-jitter"
        assert stored[0]["orig_tick_ms"] == event_tick
        # The wall anchor really is 300 ms off: the stored onset includes the
        # delayed HELLO offset even though the device tick is exact.
        assert stored[0]["t_start_ms"] == event_tick + (
            clock.now - (event_tick + 600_000)
        )

        # Real firmware shape: 7 frames × 4 × 50 samples (200 samples each).
        for frame in range(7):
            first_tick = event_tick + frame * 800
            await send_backfill(
                dev2,
                batch_id=7000 + frame,
                block_seq=2000 + frame * 4,
                orig_tick_ms=first_tick + 200,
                remain_blocks=6 - frame,
                samples=[3000] * 200,
                tick_ms=event_tick + 600_000,
            )
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="jittered seam wave was not assembled",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert len(values) == 2500
        assert values[:1250] == [1000] * 1250
        assert values[1250:] == [3000] * 1250
        assert values.count(2048) <= 25
    finally:
        await dev2.close()


async def test_unrecoverable_wave_is_abandoned_and_prune_is_per_device(
    gateway, manager, store, caplog, monkeypatch
):
    """A 40%-covered window is dropped after backfill; peer cleanup continues."""
    import logging

    caplog.set_level(logging.WARNING, logger="app.session")
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev1 = await connect_device(gateway, boot_id="boot-abandon", tick_ms=tick)
    dev2 = await connect_device(
        gateway,
        device_id="ecg-02",
        token="token-2",
        boot_id="boot-peer",
        tick_ms=tick,
    )
    try:
        stale_ms = manager.now_ms() - 10_000_000
        for device_id, seq, tick_ms in (
            ("ecg-01", 9000, 1_000),
            ("ecg-02", 9100, 2_000),
        ):
            store.insert_ecg_blocks(
                [
                    {
                        "device_id": device_id,
                        "boot_id": "old-boot",
                        "batch_id": 0,
                        "block_seq": seq,
                        "wall_ms": tick_ms,
                        "orig_tick_ms": tick_ms,
                        "fs": 250,
                        "samples": struct.pack("<50H", *([1000] * 50)),
                        "source": "live",
                        "created_at_ms": stale_ms,
                    }
                ]
            )
        manager.settings.wave_prune_interval_s = 0.0
        manager._last_prune_ms = 0

        event_tick = tick - 600_000
        await send_event(
            dev1,
            event_tick,
            kind="tachy",
            uid="boot-abandon-0001",
            severity="high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="tachy", limit=1),
            message="abandoned event was not stored",
        )
        event_id = int(stored[0]["id"])

        # Leave the round active after the first frames so the device still
        # has an in-flight capture, then exercise the prune gate.
        for index in range(3):
            await send_backfill(
                dev1,
                batch_id=8100 + index,
                block_seq=3000 + index,
                orig_tick_ms=event_tick + index * 1000 + 1000,
                remain_blocks=3 - index,
                samples=[3000] * 250,
                tick_ms=tick,
            )
        session = manager.get("ecg-01")
        assert session.captures or session.pending_wave_events

        await manager.heartbeat_tick()
        # The peer's stale live block is pruned; the busy device (one stale
        # live block + three backfill rows) is skipped entirely.
        assert store.count_ecg_blocks("ecg-02") == 0
        assert store.count_ecg_blocks("ecg-01") == 4

        # Final frame with remain == 0: only 40 % of the 10 s window exists,
        # so the final sweep must abandon the event instead of polling it.
        await send_backfill(
            dev1,
            batch_id=8103,
            block_seq=3003,
            orig_tick_ms=event_tick + 4000,
            remain_blocks=0,
            samples=[3000] * 250,
            tick_ms=tick,
        )
        await wait_until(
            lambda: not session.pending_wave_events and not session.captures,
            message="unrecoverable wave was not abandoned",
        )
        assert store.get_event_wave(event_id) is None
        assert any(
            "abandoning unrecoverable ECG wave" in record.message
            for record in caplog.records
        )

        # No further database scans for the abandoned event.
        queried: list[int] = []
        original = store.get_event

        def counting_get_event(candidate_id):
            queried.append(int(candidate_id))
            return original(candidate_id)

        monkeypatch.setattr(store, "get_event", counting_get_event)
        await session.ensure_pending_waves(force=True)
        await session.ensure_pending_waves(force=True)
        assert queried == []

        # Once the device is no longer busy its own live blocks are pruned in
        # the same per-device sweep.
        store.insert_ecg_blocks(
            [
                {
                    "device_id": "ecg-01",
                    "boot_id": "old-boot",
                    "batch_id": 0,
                    "block_seq": 9001,
                    "wall_ms": 3_000,
                    "orig_tick_ms": 3_000,
                    "fs": 250,
                    "samples": struct.pack("<50H", *([1000] * 50)),
                    "source": "live",
                    "created_at_ms": stale_ms,
                }
            ]
        )
        await manager.heartbeat_tick()
        live_rows = [
            row
            for row in store.list_ecg_blocks("ecg-01", 0, manager.now_ms() + 10**9)
            if row["source"] == "live"
        ]
        assert live_rows == []
        # Four backfill rows (72 h retention) are untouched by the live sweep.
        assert store.count_ecg_blocks("ecg-01") == 4
    finally:
        await dev1.close()
        await dev2.close()


async def test_batched_live_blocks_are_visible_to_assembly_and_replay(
    gateway, manager, store, client, auth_headers, monkeypatch
):
    """Unflushed live rows must be usable by seam assembly and /replay."""
    import app.session as session_module

    monkeypatch.setattr(session_module, "LIVE_FLUSH_BLOCKS", 10_000)
    monkeypatch.setattr(session_module, "LIVE_FLUSH_INTERVAL_MS", 10**9)
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 10_000
    dev = await connect_device(gateway, boot_id="boot-buffer", tick_ms=tick)
    try:
        for index in range(50):  # exactly 10 s of live samples
            clock.advance(200)
            await send_live(
                dev,
                tick + (index + 1) * 200,
                index,
                samples=[1500] * 50,
            )
        session = manager.get("ecg-01")
        await wait_until(
            lambda: session.last_block_seq == 49,
            message="live frames were not processed",
        )
        assert len(session.pending_live_blocks) == 50
        assert store.count_ecg_blocks("ecg-01") == 0

        event_tick = tick + 5_000
        await send_event(
            dev,
            event_tick,
            kind="tachy",
            uid="boot-buffer-0001",
            severity="high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="tachy", limit=1),
            message="buffered event was not stored",
        )
        event_id = int(stored[0]["id"])
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="buffered live blocks were invisible to wave assembly",
        )
        assert list(struct.unpack(f"<{len(samples) // 2}H", samples)) == [
            1500
        ] * 2500
        assert store.count_ecg_blocks("ecg-01") == 0  # still unflushed

        # Replay must rebuild the wave from the same in-memory buffer.
        store.update_event_fields(event_id, wave=None)
        replay = await client.get(
            f"/api/events/{event_id}/replay", headers=auth_headers
        )
        assert replay.status_code == 200
        assert replay.json()["samples"] == [1500] * 2500
        assert store.count_ecg_blocks("ecg-01") == 0
    finally:
        await dev.close()


async def test_backfill_ack_is_withheld_when_vitals_persist_fails(
    gateway, manager, store, monkeypatch
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-vitals", tick_ms=tick)
    try:
        payload = protocol.encode_ecg_backfill(
            batch_id=9600,
            block_seq=1600,
            orig_tick_ms=tick - 600_000,
            remain_blocks=0,
            hr=70,
            rhythm_code=1,
            sqi=95,
            ecg_flags=0x04,
            rr_ms=800,
            beat_count=1,
            samples=[3000] * 250,
        )
        original = store.insert_vitals

        def fail_insert(rows):
            raise RuntimeError("simulated vitals failure")

        monkeypatch.setattr(store, "insert_vitals", fail_insert)
        await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick)
        with pytest.raises(asyncio.TimeoutError):
            await dev.recv_type(protocol.BACKFILL_ACK, timeout=0.5)
        assert 9600 not in manager.get("ecg-01").seen_backfill_batches

        monkeypatch.setattr(store, "insert_vitals", original)
        await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick)
        ack = await dev.recv_type(protocol.BACKFILL_ACK)
        assert ack.json == {"batch_id": 9600, "ok": True}
        assert store.count_ecg_blocks("ecg-01") == 1
    finally:
        await dev.close()


async def test_backfill_rejects_zero_orig_tick(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-zero-tick", tick_ms=tick)
    try:
        payload = protocol.encode_ecg_backfill(
            batch_id=9700,
            block_seq=1700,
            orig_tick_ms=0,
            remain_blocks=0,
            hr=70,
            rhythm_code=1,
            sqi=95,
            ecg_flags=0x04,
            rr_ms=800,
            beat_count=1,
            samples=[3000] * 250,
        )
        await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick)
        ack = await dev.recv_type(protocol.BACKFILL_ACK)
        assert ack.json == {"batch_id": 9700, "ok": False}
        assert store.count_ecg_blocks("ecg-01") == 0
        assert 9700 not in manager.get("ecg-01").seen_backfill_batches
    finally:
        await dev.close()


async def test_event_arriving_after_all_backfill_is_assembled(
    gateway, manager, store
):
    """EVENT can be later than every BACKFILL frame; history is in the DB."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-late-event", tick_ms=tick)
    try:
        event_tick = tick - 600_000
        for index in range(10):
            first_sample_tick = event_tick - 5000 + index * 1000
            await send_backfill(
                dev,
                batch_id=4000 + index,
                block_seq=300 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=9 - index,
                samples=[3100] * 250,
                tick_ms=tick,
            )
        await send_event(
            dev,
            event_tick,
            kind="tachy",
            uid="boot-late-event-0001",
            severity="high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="tachy", limit=1),
            message="late event was not stored",
        )
        event_id = int(stored[0]["id"])
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="late event wave was not assembled from ecg_blocks",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert len(values) == 2500
        assert values == [3100] * 2500
    finally:
        await dev.close()


async def test_duplicate_backfill_batch_is_idempotent(
    gateway, manager, store
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-dup", tick_ms=tick)
    try:
        event_tick = tick - 600_000
        await send_event(
            dev,
            event_tick,
            kind="sos",
            uid="boot-dup-0001",
            severity="critical",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="sos", limit=1),
            message="duplicate-batch event was not stored",
        )
        event_id = int(stored[0]["id"])
        for index in range(10):
            first_sample_tick = event_tick - 5000 + index * 1000
            args = dict(
                batch_id=5000 + index,
                block_seq=400 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=9 - index,
                samples=[3200] * 250,
                tick_ms=tick,
            )
            await send_backfill(dev, **args)
            if index == 0:
                await send_backfill(dev, **args)
        session = manager.get("ecg-01")
        assert session.backfill.synced == 10
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="duplicate batch blocked wave assembly",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert values == [3200] * 2500
        assert store.count_ecg_blocks("ecg-01") == 10
    finally:
        await dev.close()


async def test_off_event_uses_historical_transition_time(
    gateway, manager, store
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-off", tick_ms=tick)
    try:
        on_tick = tick - 600_000
        off_tick = on_tick + 120_000
        uid = "boot-off-0001"
        await send_event(
            dev, on_tick, kind="tachy", uid=uid, severity="high"
        )
        await wait_until(
            lambda: store.get_event_by_uid(uid),
            message="on event was not stored",
        )
        await send_event(
            dev,
            off_tick,
            kind="tachy",
            uid=uid,
            state="off",
            severity="high",
        )
        row = await wait_until(
            lambda: _off_event_row(store, uid),
            message="off event did not close the alarm",
        )
        expected_end = off_tick + (clock.now - tick)
        assert row["t_end_ms"] == expected_end
        assert row["t_end_ms"] != manager.now_ms()
    finally:
        await dev.close()


async def test_server_restart_keeps_active_event_and_repairs_wave(
    app_env, gateway, manager, store
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    boot_id = "boot-restart"
    dev1 = await connect_device(gateway, boot_id=boot_id, tick_ms=tick)
    event_tick = tick - 600_000
    try:
        await send_event(
            dev1,
            event_tick,
            kind="tachy",
            uid="boot-restart-0001",
            severity="high",
        )
        stored = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="tachy", limit=1),
            message="restart event was not stored",
        )
        event_id = int(stored[0]["id"])
        # First half of the window is persisted before the restart.
        for index in range(5):
            first_sample_tick = event_tick - 5000 + index * 1000
            await send_backfill(
                dev1,
                batch_id=6000 + index,
                block_seq=500 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=9 - index,
                samples=[3300] * 250,
                tick_ms=tick,
            )
    finally:
        await dev1.close()

    clock.advance(600_000)
    settings = manager.settings
    restarted = SessionManager(settings, store)
    restarted.set_clock(clock)
    await restarted.initialize()
    app_env.state.manager = restarted
    gateway.manager = restarted
    assert store.get_device("ecg-01")["boot_id"] == boot_id
    assert event_id in restarted.get("ecg-01").active_events

    dev2 = await connect_device(
        gateway, boot_id=boot_id, tick_ms=tick + 600_000
    )
    try:
        for index in range(5, 10):
            first_sample_tick = event_tick - 5000 + index * 1000
            await send_backfill(
                dev2,
                batch_id=6000 + index,
                block_seq=500 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=9 - index,
                samples=[3300] * 250,
                tick_ms=tick + 600_000,
            )
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="wave was not repaired after server restart",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert values == [3300] * 2500
        assert event_id in restarted.get("ecg-01").active_events
    finally:
        await dev2.close()


async def test_backfill_multi_block_frame_is_split(gateway, manager, store):
    """A 4×50-sample frame must become four first-sample-anchored rows."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-split", tick_ms=tick)
    try:
        orig_tick = tick - 600_000
        await send_backfill(
            dev,
            batch_id=8000,
            block_seq=900,
            orig_tick_ms=orig_tick,
            remain_blocks=0,
            samples=[3000] * 200,
            tick_ms=tick,
        )
        rows = store.list_ecg_blocks(
            "ecg-01", 0, manager.now_ms() + 10**9
        )
        assert [row["block_seq"] for row in rows] == [900, 901, 902, 903]
        assert [len(row["samples"]) // 2 for row in rows] == [50] * 4
        walls = [row["wall_ms"] for row in rows]
        assert walls[1] - walls[0] == 200
        assert walls[2] - walls[1] == 200
        assert walls[3] - walls[2] == 200
    finally:
        await dev.close()


async def test_off_only_event_gets_historical_wave(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-off-only", tick_ms=tick)
    try:
        off_tick = tick - 600_000
        uid = "boot-off-only-0001"
        await send_event(
            dev,
            off_tick,
            kind="tachy",
            uid=uid,
            state="off",
            severity="high",
        )
        row = await wait_until(
            lambda: store.get_event_by_uid(uid),
            message="off-only event was not stored",
        )
        expected = off_tick + (clock.now - tick)
        assert row["t_start_ms"] == expected
        assert row["t_end_ms"] == expected
        event_id = int(row["id"])

        for index in range(10):
            first_sample_tick = off_tick - 5000 + index * 1000
            await send_backfill(
                dev,
                batch_id=9000 + index,
                block_seq=1000 + index,
                orig_tick_ms=first_sample_tick + 1000,
                remain_blocks=9 - index,
                samples=[3400] * 250,
                tick_ms=tick,
            )
        samples = await wait_until(
            lambda: store.get_event_wave(event_id),
            message="off-only event wave was not assembled",
        )
        values = list(struct.unpack(f"<{len(samples) // 2}H", samples))
        assert values == [3400] * 2500
    finally:
        await dev.close()


async def test_backfill_ack_is_withheld_when_persistence_fails(
    gateway, manager, store, monkeypatch
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 2_000_000
    dev = await connect_device(gateway, boot_id="boot-ack", tick_ms=tick)
    try:
        event_tick = tick - 600_000
        payload = protocol.encode_ecg_backfill(
            batch_id=9500,
            block_seq=1500,
            orig_tick_ms=event_tick,
            remain_blocks=0,
            hr=70,
            rhythm_code=1,
            sqi=95,
            ecg_flags=0x04,
            rr_ms=800,
            beat_count=1,
            samples=[3000] * 250,
        )
        original = store.insert_ecg_blocks

        def fail_insert(rows):
            raise RuntimeError("simulated database failure")

        monkeypatch.setattr(store, "insert_ecg_blocks", fail_insert)
        await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick)
        with pytest.raises(asyncio.TimeoutError):
            await dev.recv_type(protocol.BACKFILL_ACK, timeout=0.5)
        assert 9500 not in manager.get("ecg-01").seen_backfill_batches

        monkeypatch.setattr(store, "insert_ecg_blocks", original)
        await dev.send(protocol.ECG_BACKFILL, payload, tick_ms=tick)
        ack = await dev.recv_type(protocol.BACKFILL_ACK)
        assert ack.json == {"batch_id": 9500, "ok": True}
        assert store.count_ecg_blocks("ecg-01") == 1
    finally:
        await dev.close()


# ---------------------------------------------------------------------------
# device-authoritative events: ECG_LIVE never produces clinical events
# ---------------------------------------------------------------------------
async def test_live_ecg_tachycardia_never_creates_cloud_events(gateway, manager, store):
    """hr=155 frames without an EVENT stay cloud-silent, motion flag or not."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 20_000
    dev = await connect_device(gateway, boot_id="boot-live-tachy", tick_ms=tick)
    try:
        block = 0
        for _ in range(8):
            tick += 1000
            clock.advance(1000)
            await send_live(dev, tick, block, hr=150, rhythm=2, flags=0x04 | 0x10)
            block += 5
        for _ in range(12):
            tick += 1000
            clock.advance(1000)
            await send_live(dev, tick, block, hr=155, rhythm=2, flags=0x04)
            block += 5
        await asyncio.sleep(0.2)
        await manager.heartbeat_tick()
        assert store.list_events(device_id="ecg-01", limit=20) == []
        assert manager.get("ecg-01").active_events == {}
    finally:
        await dev.close()


async def test_live_ecg_bradycardia_and_lead_off_never_create_cloud_events(
    gateway, manager, store
):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 40_000
    dev = await connect_device(gateway, boot_id="boot-live-brady", tick_ms=tick)
    try:
        block = 0
        for _ in range(12):
            tick += 1000
            clock.advance(1000)
            await send_live(dev, tick, block, hr=42, rhythm=3, flags=0x04)
            block += 5
        for _ in range(12):
            tick += 1000
            clock.advance(1000)
            await send_live(
                dev, tick, block, hr=0, rhythm=5, sqi=5, flags=0x04 | 0x01
            )
            block += 5
        await asyncio.sleep(0.2)
        await manager.heartbeat_tick()
        assert store.list_events(device_id="ecg-01", limit=20) == []
        assert manager.get("ecg-01").active_events == {}
    finally:
        await dev.close()


async def test_device_event_is_the_only_event_source(gateway, manager, store):
    """A device EVENT is stored once; live frames never duplicate or replace it."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 30_000
    dev = await connect_device(gateway, boot_id="boot-edge", tick_ms=tick)
    try:
        await send_event(
            dev,
            tick,
            kind="tachy",
            uid="boot-edge-tachy",
            severity="high",
            meta={"thr_high": 120},
            title="端侧心动过速",
            hr=150,
        )
        await wait_until(lambda: store.list_active_events("ecg-01"))
        for index in range(8):
            tick += 1000
            clock.advance(1000)
            await send_live(dev, tick, index * 5, hr=152, rhythm=2, flags=0x04)
        await asyncio.sleep(0.2)
        events = store.list_events(device_id="ecg-01", kind="tachy", limit=10)
        assert len(events) == 1
        assert events[0]["source"] == "edge"
        assert events[0]["event_uid"] == "boot-edge-tachy"
        assert json.loads(events[0]["meta_json"])["thr_high"] == 120
    finally:
        await dev.close()


# ---------------------------------------------------------------------------
# offline detection
# ---------------------------------------------------------------------------
async def test_lifespan_shutdown_closes_connected_devices(tmp_path):
    settings = build_settings(tmp_path)
    app = create_app(settings)
    dev = None
    async with app.router.lifespan_context(app):
        gateway = app.state.gateway
        dev = await TcpDevice.connect("127.0.0.1", gateway.port)
        await dev.hello("ecg-01", "token-1", boot_id="boot-shutdown", tick_ms=1000)
        assert app.state.manager.get("ecg-01").online is True
    assert dev is not None
    assert await dev.wait_closed(timeout=2.0)


async def test_heartbeat_marks_silent_device_offline(tmp_path):
    settings = build_settings(
        tmp_path, offline_after_s=0.8, heartbeat_interval_s=0.2
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        gateway = app.state.gateway
        manager = app.state.manager
        dev = await TcpDevice.connect("127.0.0.1", gateway.port)
        await dev.hello("ecg-01", "token-1", boot_id="boot-silent", tick_ms=1000)
        session = manager.get("ecg-01")
        assert session.online is True
        await wait_until(
            lambda: session.online is False,
            timeout=4.0,
            message="silent device was never marked offline",
        )
        assert manager.online_count() == 0
        assert await dev.wait_closed(timeout=2.0)


async def test_beep_tts_encodes_chinese_as_gbkhex_on_wire(
    client, gateway, store, auth_headers
):
    """Non-ASCII beep.tts must go on the wire as GBKHEX while logs stay UTF-8."""
    dev = await connect_device(gateway, boot_id="boot-tts", tick_ms=10_000)
    try:
        # 1. Chinese text -> GBKHEX on wire, UTF-8 in HTTP response & cmd_logs
        resp = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "beep", "params": {"pattern": "page", "tts": "测试信息"}},
            headers=auth_headers,
        )
        assert resp.status_code == 200
        cmd = resp.json()
        assert cmd["params"]["tts"] == "测试信息"
        frame = await dev.recv_type(protocol.CMD)
        expected_hex = "测试信息".encode("gbk").hex().upper()
        assert frame.json["params"]["tts"] == f"GBKHEX:{expected_hex}"
        logged = store.get_cmd(cmd["cmd_id"])
        assert json.loads(logged["params_json"])["tts"] == "测试信息"

        # 2. Pure ASCII passes through untouched
        resp2 = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "beep", "params": {"pattern": "short", "tts": "Room 302 OK"}},
            headers=auth_headers,
        )
        assert resp2.status_code == 200
        frame2 = await dev.recv_type(protocol.CMD)
        assert frame2.json["params"]["tts"] == "Room 302 OK"

        # 3. Overlong Chinese (>48 chars = 96 GBK bytes) truncates cleanly on char boundary
        long_text = "请立即测量血压" * 10  # 70 chars = 140 GBK bytes
        resp3 = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "beep", "params": {"pattern": "page", "tts": long_text}},
            headers=auth_headers,
        )
        assert resp3.status_code == 200
        frame3 = await dev.recv_type(protocol.CMD)
        wire_tts = frame3.json["params"]["tts"]
        assert wire_tts.startswith("GBKHEX:")
        raw_gbk = bytes.fromhex(wire_tts[len("GBKHEX:") :])
        assert len(raw_gbk) <= 96
        assert raw_gbk.decode("gbk") == long_text[:48]

        # 4. Pure unencodable emoji -> tts omitted from wire frame (never sends raw UTF-8)
        resp4 = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "beep", "params": {"pattern": "short", "tts": "😀🎉"}},
            headers=auth_headers,
        )
        assert resp4.status_code == 200
        frame4 = await dev.recv_type(protocol.CMD)
        assert "tts" not in frame4.json["params"]
    finally:
        await dev.close()


async def test_offline_and_deleted_device_live_ecg_blocks_are_cleaned(
    gateway, manager, store
):
    """P1-1: offline devices still prune old live blocks, and delete_device wipes ecg_blocks."""
    clock = FakeClock()
    manager.set_clock(clock)
    dev = await connect_device(gateway, boot_id="boot-prune-off", tick_ms=10_000)
    await send_live(dev, 10_200, 1, samples=[2100] * 50)
    await dev.close()
    await wait_until(
        lambda: manager.get("ecg-01").online is False,
        message="device did not disconnect",
    )
    assert store.count_ecg_blocks("ecg-01") >= 1
    # Advance past live retention (15 min) while offline -> heartbeat must still prune.
    clock.advance(int(manager.settings.wave_live_retention_s * 1000) + 120_000)
    await manager.heartbeat_tick()
    assert store.count_ecg_blocks("ecg-01") == 0

    # Re-insert a block and verify delete_device cascades ecg_blocks.
    store.insert_ecg_blocks(
        [
            {
                "device_id": "ecg-01",
                "boot_id": "boot-prune-off",
                "batch_id": 0,
                "block_seq": 99,
                "wall_ms": clock.now,
                "orig_tick_ms": 1000,
                "fs": 250,
                "samples": struct.pack("<50H", *([2000] * 50)),
                "source": "live",
                "created_at_ms": clock.now,
            }
        ]
    )
    assert store.count_ecg_blocks("ecg-01") == 1
    store.delete_device("ecg-01")
    assert store.count_ecg_blocks("ecg-01") == 0


async def test_link_delay_ms_comes_only_from_device_reported_rtt(
    client, gateway, manager, auth_headers
):
    """link.delay_ms must reflect device-reported TELEMETRY.rtt_ms, never cloud jitter."""
    clock = FakeClock()
    manager.set_clock(clock)
    dev = await connect_device(gateway, boot_id="boot-rtt", tick_ms=10_000)
    try:
        def current_delay():
            return manager.build_snapshot(manager.get("ecg-01"))["link"]["delay_ms"]

        # Before any TELEMETRY.rtt_ms, delay_ms stays None (not a fake 0 ms).
        assert current_delay() is None

        # Jittered ECG_LIVE frames must NOT synthesise or overwrite delay_ms.
        clock.advance(250)
        await send_live(dev, 10_200, 1)
        clock.advance(400)
        await send_live(dev, 10_400, 2)
        await asyncio.sleep(0.05)
        assert current_delay() is None

        # Device reports real PING/PONG RTT via TELEMETRY.rtt_ms.
        clock.advance(200)
        await dev.send_json(
            protocol.TELEMETRY,
            {"net": "4g", "csq": 24, "rtt_ms": 86, "uptime_s": 10},
            tick_ms=10_600,
        )
        await wait_until(
            lambda: current_delay() == 86,
            message="device-reported rtt_ms was not applied",
        )

        # Subsequent live frames and CMD_ACK must NOT clobber device-reported delay_ms.
        clock.advance(180)
        await send_live(dev, 10_800, 3)
        resp = await client.post(
            "/api/devices/ecg-01/cmd",
            json={"op": "beep", "params": {"pattern": "short"}},
            headers=auth_headers,
        )
        assert resp.status_code == 200
        cmd_frame = await dev.recv_type(protocol.CMD)
        await dev.send_json(
            protocol.CMD_ACK,
            {"cmd_id": cmd_frame.json["cmd_id"], "ok": True, "message": "beep queued"},
        )
        await asyncio.sleep(0.05)
        assert current_delay() == 86

        # Next TELEMETRY updates delay_ms cleanly.
        clock.advance(2000)
        await dev.send_json(
            protocol.TELEMETRY,
            {"net": "4g", "csq": 24, "rtt_ms": 114, "uptime_s": 12},
            tick_ms=12_800,
        )
        await wait_until(
            lambda: current_delay() == 114,
            message="updated rtt_ms was not applied",
        )
    finally:
        await dev.close()


async def test_event_start_is_capped_to_server_now(gateway, manager, store):
    """A slightly future device tick must never make the row start in the future."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 30_000
    dev = await connect_device(
        gateway, boot_id="boot-future-start", tick_ms=tick
    )
    try:
        await send_event(
            dev,
            tick + 1_500,
            kind="tachy",
            uid="boot-future-start-tachy",
            severity="high",
        )
        rows = await wait_until(
            lambda: store.list_events(
                device_id="ecg-01", kind="tachy", limit=1
            ),
            message="future-tick event was not stored",
        )
        assert rows[0]["t_start_ms"] <= clock.now
        assert rows[0]["t_start_ms"] == clock.now
    finally:
        await dev.close()


async def test_fresh_event_is_visible_to_the_default_recent_window(
    client, auth_headers, gateway, manager, store
):
    """GET without from/to uses [server now - 24 h, server now] and sees a just-stored EVENT(on)."""
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 30_000
    dev = await connect_device(
        gateway, boot_id="boot-recent-window", tick_ms=tick
    )
    try:
        await send_event(
            dev,
            tick,
            kind="sos",
            uid="boot-recent-window-sos",
            severity="critical",
        )
        await wait_until(
            lambda: store.get_event_by_uid("boot-recent-window-sos") is not None,
            message="fresh EVENT was not stored",
        )
        response = await client.get(
            "/api/devices/ecg-01/events", headers=auth_headers
        )
        assert response.status_code == 200
        assert [item["event_uid"] for item in response.json()] == [
            "boot-recent-window-sos"
        ]
        assert response.json()[0]["t_start_ms"] == clock.now
    finally:
        await dev.close()
