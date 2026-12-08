from __future__ import annotations

import asyncio
import json
import struct

import pytest
from httpx import ASGITransport, AsyncClient

from app import protocol
from app.api import create_app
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
            "steps": 5000,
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
# cloud alarm re-check
# ---------------------------------------------------------------------------
async def test_cloud_rechecks_tachycardia_and_respects_motion_flag(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 20_000
    dev = await connect_device(gateway, boot_id="boot-cloud", tick_ms=tick)
    try:
        block = 0
        # Motion artefact + high HR must be suppressed (ecg_flags bit4).
        for _ in range(8):
            tick += 1000
            clock.advance(1000)
            await send_live(
                dev, tick, block, hr=150, rhythm=2, flags=0x04 | 0x10
            )
            block += 5
        await asyncio.sleep(0.2)
        assert store.list_events(device_id="ecg-01", kind="tachy") == []

        # Sustained tachycardia triggers a cloud event after 6 s.
        for _ in range(8):
            tick += 1000
            clock.advance(1000)
            await send_live(dev, tick, block, hr=152, rhythm=2, flags=0x04)
            block += 5
        events = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="tachy", limit=5),
            message="cloud tachycardia event was not created",
        )
        assert len(events) == 1
        assert events[0]["source"] == "cloud"
        assert events[0]["severity"] == "high"
        assert events[0]["state"] == "on"
        assert json.loads(events[0]["meta_json"])["thr_high"] == 120
        cloud_id = events[0]["id"]
        assert manager.get("ecg-01").active_events[cloud_id]["source"] == "cloud"

        # Recovery clears the alarm after 8 normal seconds.
        for _ in range(10):
            tick += 1000
            clock.advance(1000)
            await send_live(dev, tick, block, hr=72, rhythm=1, flags=0x04)
            block += 5
        await wait_until(
            lambda: store.get_event(cloud_id)["state"] == "off",
            message="cloud tachycardia event was not cleared",
        )
        assert manager.get("ecg-01").active_events.get(cloud_id) is None
    finally:
        await dev.close()


async def test_cloud_rechecks_bradycardia_and_lead_off(gateway, manager, store):
    clock = FakeClock()
    manager.set_clock(clock)
    tick = 40_000
    dev = await connect_device(gateway, boot_id="boot-cloud2", tick_ms=tick)
    try:
        block = 0
        for _ in range(8):
            tick += 1000
            clock.advance(1000)
            await send_live(dev, tick, block, hr=42, rhythm=3, flags=0x04)
            block += 5
        brady = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="brady", limit=5),
            message="cloud bradycardia was not created",
        )
        assert brady[0]["source"] == "cloud"
        assert brady[0]["severity"] == "high"

        for _ in range(7):
            tick += 1000
            clock.advance(1000)
            await send_live(
                dev, tick, block, hr=0, rhythm=5, sqi=5, flags=0x04 | 0x01
            )
            block += 5
        lead_off = await wait_until(
            lambda: store.list_events(device_id="ecg-01", kind="lead_off", limit=5),
            message="cloud lead-off was not created",
        )
        assert lead_off[0]["source"] == "cloud"
        assert lead_off[0]["severity"] == "warn"
        assert store.list_events(device_id="ecg-01", kind="tachy") == []
    finally:
        await dev.close()


async def test_edge_event_suppresses_cloud_duplicate(gateway, manager, store):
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
