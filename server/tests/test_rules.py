from __future__ import annotations

import asyncio
from urllib.parse import parse_qs, urlsplit

import pytest

from app import protocol
from app.models import event_to_item
from app.rules import validate_rule
from tests.support import (
    AsyncHttpServer,
    FakeClock,
    TcpDevice,
    create_device,
    register_user,
    wait_until,
)


def _live_payload(block_seq: int, hr: int, flags: int = 0x04) -> bytes:
    return protocol.encode_ecg_live(
        block_seq=block_seq,
        hr=hr,
        rhythm_code=1 if hr >= 60 else 3,
        sqi=96,
        ecg_flags=flags,
        rr_ms=810,
        beat_count=block_seq + 1,
        samples=[2048 + ((index * 5) % 40) - 20 for index in range(50)],
    )


async def _prepare(client, app, *, device_id: str = "ecg-rules"):
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    created = await create_device(
        client, alice["headers"], device_id=device_id, bed_name="客厅监护"
    )
    clock = FakeClock()
    app.state.manager.set_clock(clock)
    return alice, created, clock


async def _connect(app, device_id: str, device_token: str) -> TcpDevice:
    dev = await TcpDevice.connect("127.0.0.1", app.state.gateway.port)
    await dev.hello(device_id, device_token, boot_id="boot-rules", tick_ms=1000)
    return dev


async def _telemetry(
    dev: TcpDevice,
    *,
    motion: int = 5,
    tick: int = 1100,
    session=None,
) -> None:
    await dev.send_json(
        protocol.TELEMETRY,
        {
            "posture": "sitting",
            "tilt_deg": 4,
            "motion_score": motion,
            "steps": 10,
            "temp_c": 24.6,
            "humi_pct": 52.0,
            "press_hpa": 1013.0,
            "press_trend": "stable",
            "lux": 320,
            "light_state": "day",
            "env_level": "comfort",
            "net": "4g",
            "cfg_ver": 1,
            "uptime_s": 10,
        },
        tick_ms=tick,
    )
    if session is not None:
        await wait_until(
            lambda: int(session.imu.get("motion_score") or 0) == motion,
            message="telemetry motion score was not applied",
        )
    else:
        await asyncio.sleep(0.05)


async def _live(dev: TcpDevice, seq: int, hr: int, tick: int, flags: int = 0x04) -> None:
    await dev.send(protocol.ECG_LIVE, _live_payload(seq, hr, flags), tick_ms=tick)
    await asyncio.sleep(0.08)


def _rule_events(store, manager, device_id: str, limit: int = 50):
    now = manager.now_ms()
    return [
        event_to_item(row, now)
        for row in store.list_events(
            device_id=device_id, kind="rule", limit=limit
        )
    ]


async def _create_rule(client, headers, device_id: str, **fields):
    payload = {
        "name": "测试规则",
        "severity": "high",
        "logic": "AND",
        "conditions": [{"metric": "hr", "op": ">", "value": 100}],
        "duration_s": 0,
        "cooldown_s": 0,
        "ignore_motion_artifact": False,
        "notify_on_recover": False,
        "title_template": "【#BED_NAME#】#RULE_NAME##STATE#",
        "message_template": "#TIME# #RULE_NAME# #STATE# 心率 #HR#",
        "channel_ids": [],
    }
    payload.update(fields)
    response = await client.post(
        f"/api/devices/{device_id}/rules", json=payload, headers=headers
    )
    assert response.status_code == 201, response.text
    return response.json()


async def test_alarm_presets_and_resting_tachy_rule_with_recovery_and_cooldown(
    empty_client, empty_app
):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(client, empty_app)
    device_id = created["device"]["device_id"]
    token = created["device_token"]

    presets = await client.get("/api/alarm-presets", headers=alice["headers"])
    assert presets.status_code == 200
    items = presets.json()["presets"]
    assert len(items) == 6
    keys = {item["preset_key"] for item in items}
    assert keys == {
        "hr_classic",
        "sos_fall",
        "resting_tachy",
        "heat_stress",
        "night_guard",
        "link_offline",
    }
    for item in items:
        assert item["conditions"]
        assert item["title_template"] and item["message_template"]
    preset = next(item for item in items if item["preset_key"] == "resting_tachy")
    payload = {key: value for key, value in preset.items() if key != "description"}
    payload.update(duration_s=0, cooldown_s=60, channel_ids=[])
    rule = await _create_rule(client, alice["headers"], device_id, **payload)
    assert rule["preset_key"] == "resting_tachy"
    assert rule["logic"] == "AND"
    assert len(rule["conditions"]) == 2

    dev = await _connect(empty_app, device_id, token)
    try:
        await _telemetry(dev, motion=5)
        await _live(dev, 0, 117, 1200)
        row = await wait_until(
            lambda: (_rule_events(store, manager, device_id, 10) or [None])[0],
            message="resting tachycardia rule never fired",
        )
        assert row["source"] == "rule"
        assert row["severity"] == "high"
        assert "客厅监护" in row["title"]
        assert "静息心动过速守护" in row["title"]
        assert row["meta"]["rule_id"] == rule["id"]
        assert row["meta"]["metrics"]["hr"] == 117
        assert manager.get(device_id).active_events

        await _live(dev, 1, 70, 2200)
        await wait_until(
            lambda: (
                lambda current: current is not None and current["state"] == "off"
            )(store.get_event(int(row["id"]))),
            message="rule event did not recover",
        )

        # Cooldown suppresses an immediate re-trigger after recovery.
        clock.advance(10_000)
        await _live(dev, 2, 117, 3200)
        assert len(_rule_events(store, manager, device_id, 10)) == 1

        clock.advance(61_000)
        await _live(dev, 3, 117, 4200)
        await wait_until(
            lambda: len(_rule_events(store, manager, device_id, 10)) == 2,
            message="rule did not re-trigger after cooldown",
        )
    finally:
        await dev.close()


async def test_rule_event_captures_ten_second_wave(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-wave"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="截波规则",
        duration_s=0,
        cooldown_s=0,
    )
    dev = await _connect(empty_app, device_id, token)
    try:
        await _telemetry(dev, motion=5, session=manager.get(device_id))
        # A 10 s event replay needs 5 s of history before the trigger.  Send
        # non-alarming blocks first so the rule fires on the intended block.
        seq = 0
        tick = 1200
        for _ in range(25):
            clock.advance(200)
            tick += 200
            await _live(dev, seq, 70, tick)
            seq += 1
        clock.advance(200)
        tick += 200
        await _live(dev, seq, 110, tick)
        seq += 1
        row = await wait_until(
            lambda: (_rule_events(store, manager, device_id, 10) or [None])[0],
            message="rule event was not created",
        )
        event_id = int(row["id"])
        session = manager.get(device_id)
        await wait_until(
            lambda: event_id in session.captures,
            message="rule event did not start a 10 s wave capture",
        )
        for _ in range(28):
            clock.advance(200)
            tick += 200
            current = seq
            await dev.send(
                protocol.ECG_LIVE, _live_payload(seq, 110), tick_ms=tick
            )
            await wait_until(
                lambda: session.last_block_seq == current,
                message="live frame was not processed",
            )
            seq += 1
        await wait_until(
            lambda: store.get_event(event_id)["has_wave"],
            message="rule event wave was never persisted",
        )
        wave = store.get_event_wave(event_id)
        assert wave and len(wave) % 2 == 0
        replay = _rule_events(store, manager, device_id, 10)[0]
        assert replay["has_wave"] is True
    finally:
        await dev.close()


async def test_hr_rule_does_not_fire_without_valid_hr(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, _clock = await _prepare(
        client, empty_app, device_id="ecg-rules-no-hr"
    )
    device_id = created["device"]["device_id"]
    await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="经典心率上下限",
        logic="OR",
        conditions=[
            {"metric": "hr", "op": ">", "value": 120},
            {"metric": "hr", "op": "<", "value": 50},
        ],
        duration_s=0,
        cooldown_s=0,
    )
    await manager.heartbeat_tick()
    assert _rule_events(store, manager, device_id, 10) == []


async def test_duration_debounce_and_or_logic(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-duration"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="持续 3 秒心动过速",
        duration_s=3,
        cooldown_s=0,
    )

    dev = await _connect(empty_app, device_id, token)
    try:
        # Duration debounce: first two samples are too early.
        await _telemetry(dev, motion=5, session=manager.get(device_id))
        await _live(dev, 0, 110, 1200)
        assert _rule_events(store, manager, device_id, 20) == []
        clock.advance(2000)
        await _live(dev, 1, 110, 2200)
        assert _rule_events(store, manager, device_id, 20) == []
        clock.advance(2000)
        await _live(dev, 2, 110, 3200)
        await wait_until(
            lambda: len(_rule_events(store, manager, device_id, 20)) >= 1,
            message="duration-debounced rule never fired",
        )
        names = {
            row["meta"]["rule_name"]
            for row in _rule_events(store, manager, device_id, 20)
        }
        assert "持续 3 秒心动过速" in names

        # AND / OR rules are imported while the device stays connected.
        await _create_rule(
            client,
            alice["headers"],
            device_id,
            name="AND 静息规则",
            logic="AND",
            conditions=[
                {"metric": "hr", "op": ">", "value": 100},
                {"metric": "motion_score", "op": "<", "value": 20},
            ],
            duration_s=0,
            cooldown_s=0,
        )
        await _create_rule(
            client,
            alice["headers"],
            device_id,
            name="OR 体动规则",
            logic="OR",
            conditions=[
                {"metric": "hr", "op": ">", "value": 200},
                {"metric": "motion_score", "op": ">", "value": 80},
            ],
            duration_s=0,
            cooldown_s=0,
        )
        clock.advance(1000)
        await _telemetry(dev, motion=5, tick=5200, session=manager.get(device_id))
        await _live(dev, 3, 110, 5300)
        await wait_until(
            lambda: any(
                row["meta"]["rule_name"] == "AND 静息规则"
                for row in _rule_events(store, manager, device_id, 50)
            ),
            message="AND rule never fired",
        )
        assert not any(
            row["meta"]["rule_name"] == "OR 体动规则"
            for row in _rule_events(store, manager, device_id, 50)
        )

        # OR rule fires from high motion even when HR is normal.
        clock.advance(1000)
        await _telemetry(dev, motion=90, tick=6200, session=manager.get(device_id))
        await _live(dev, 4, 70, 6300)
        await wait_until(
            lambda: any(
                row["meta"]["rule_name"] == "OR 体动规则"
                for row in _rule_events(store, manager, device_id, 50)
            ),
            message="OR motion rule never fired",
        )
        # AND rule must not fire a second time while motion is high.
        and_events = [
            row
            for row in _rule_events(store, manager, device_id, 50)
            if row["meta"]["rule_name"] == "AND 静息规则"
        ]
        assert len(and_events) == 1
        assert manager.get(device_id).online is True
    finally:
        await dev.close()


async def test_ignore_motion_artifact_suppresses_false_alarm(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, _clock = await _prepare(
        client, empty_app, device_id="ecg-rules-motion"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    rule = await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="体动抑制规则",
        duration_s=0,
        cooldown_s=0,
        ignore_motion_artifact=True,
    )
    assert rule["ignore_motion_artifact"] is True

    dev = await _connect(empty_app, device_id, token)
    try:
        await _telemetry(dev, motion=85, tick=1200, session=empty_app.state.manager.get(device_id))
        await _live(dev, 0, 120, 1300)
        assert _rule_events(store, manager, device_id, 10) == []

        await _telemetry(dev, motion=4, tick=2200, session=empty_app.state.manager.get(device_id))
        await _live(dev, 1, 120, 2300)
        await wait_until(
            lambda: len(_rule_events(store, manager, device_id, 10)) == 1,
            message="rule did not fire after motion artefact cleared",
        )
    finally:
        await dev.close()


async def test_event_kind_rule_reuses_edge_event_and_rule_validation(
    empty_client, empty_app
):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, _clock = await _prepare(
        client, empty_app, device_id="ecg-rules-event"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    rule = await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="SOS 急救",
        severity="critical",
        logic="OR",
        conditions=[{"metric": "event_kind", "op": "in", "value": ["sos", "fall"]}],
        duration_s=0,
        cooldown_s=0,
    )

    dev = await _connect(empty_app, device_id, token)
    try:
        await dev.send_json(
            protocol.EVENT,
            {
                "event_uid": "rule-event-sos-1",
                "kind": "sos",
                "severity": "critical",
                "state": "on",
                "orig_tick_ms": 1200,
                "hr": 95,
                "title": "SOS",
                "meta": {"trigger": "key1_long"},
            },
        )
        await wait_until(
            lambda: manager.get(device_id).evaluator.states.get(int(rule["id"]), {}).get(
                "last_trigger"
            )
            is not None,
            message="event-kind rule never evaluated the edge SOS",
        )
        # The edge event is reused; no duplicate source=rule event is inserted.
        assert _rule_events(store, manager, device_id, 10) == []
        sos_rows = store.list_events(device_id=device_id, kind="sos", limit=10)
        assert [row["event_uid"] for row in sos_rows] == ["rule-event-sos-1"]
    finally:
        await dev.close()

    # Invalid metric / logic / foreign channel are rejected as 422.
    invalid_metric = await client.post(
        f"/api/devices/{device_id}/rules",
        json={
            "name": "bad",
            "conditions": [{"metric": "bogus", "op": ">", "value": 1}],
        },
        headers=alice["headers"],
    )
    assert invalid_metric.status_code == 422
    invalid_logic = await client.post(
        f"/api/devices/{device_id}/rules",
        json={
            "name": "bad",
            "logic": "XOR",
            "conditions": [{"metric": "hr", "op": ">", "value": 1}],
        },
        headers=alice["headers"],
    )
    assert invalid_logic.status_code == 422
    invalid_value = await client.post(
        f"/api/devices/{device_id}/rules",
        json={
            "name": "bad",
            "conditions": [{"metric": "event_kind", "op": "in", "value": []}],
        },
        headers=alice["headers"],
    )
    assert invalid_value.status_code == 422

    bob = await register_user(client, "bob")
    bob_channel = await client.post(
        "/api/notify-channels",
        json={
            "name": "bob",
            "url": "http://127.0.0.1:1/hook",
            "request_method": "GET",
        },
        headers=bob["headers"],
    )
    assert bob_channel.status_code == 201
    foreign = await client.post(
        f"/api/devices/{device_id}/rules",
        json={
            "name": "foreign",
            "conditions": [{"metric": "hr", "op": ">", "value": 1}],
            "channel_ids": [bob_channel.json()["id"]],
        },
        headers=alice["headers"],
    )
    assert foreign.status_code == 422

    rules = await client.get(
        f"/api/devices/{device_id}/rules", headers=alice["headers"]
    )
    assert len(rules.json()["rules"]) == 1
    deleted = await client.delete(
        f"/api/devices/{device_id}/rules/{rule['id']}", headers=alice["headers"]
    )
    assert deleted.status_code == 200
    assert (
        await client.get(f"/api/devices/{device_id}/rules", headers=alice["headers"])
    ).json() == {"rules": []}


async def test_rule_put_updates_switch_templates_and_conditions(empty_client, empty_app):
    client = empty_client
    alice, created, _clock = await _prepare(
        client, empty_app, device_id="ecg-rules-update"
    )
    device_id = created["device"]["device_id"]
    rule = await _create_rule(
        client, alice["headers"], device_id, name="待更新规则"
    )
    updated = await client.put(
        f"/api/devices/{device_id}/rules/{rule['id']}",
        json={
            "name": "已更新规则",
            "preset_key": "resting_tachy",
            "enabled": False,
            "severity": "critical",
            "logic": "OR",
            "conditions": [
                {"metric": "temp_c", "op": ">=", "value": 30},
                {"metric": "light_state", "op": "==", "value": "night"},
            ],
            "duration_s": 12,
            "cooldown_s": 90,
            "ignore_motion_artifact": True,
            "notify_on_recover": True,
            "title_template": "【#BED_NAME#】更新",
            "message_template": "更新 #STATE# #TEMP#",
            "channel_ids": [],
        },
        headers=alice["headers"],
    )
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert body["name"] == "已更新规则"
    assert body["preset_key"] == "resting_tachy"
    assert body["enabled"] is False
    assert body["severity"] == "critical"
    assert body["logic"] == "OR"
    assert body["conditions"] == [
        {"metric": "temp_c", "op": ">=", "value": 30},
        {"metric": "light_state", "op": "==", "value": "night"},
    ]
    assert body["duration_s"] == 12
    assert body["cooldown_s"] == 90
    assert body["ignore_motion_artifact"] is True
    assert body["notify_on_recover"] is True
    assert body["title_template"] == "【#BED_NAME#】更新"
    assert body["message_template"] == "更新 #STATE# #TEMP#"

    listing = await client.get(
        f"/api/devices/{device_id}/rules", headers=alice["headers"]
    )
    assert listing.json()["rules"][0] == body
    # Disabled rules are excluded from the live evaluator.
    assert empty_app.state.manager.get(device_id).evaluator.rules == []

    missing = await client.put(
        f"/api/devices/{device_id}/rules/999999",
        json={
            "name": "missing",
            "conditions": [{"metric": "hr", "op": ">", "value": 1}],
        },
        headers=alice["headers"],
    )
    assert missing.status_code == 404


async def test_offline_rule_triggers_and_recovers(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-offline"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="离线守卫",
        logic="OR",
        conditions=[{"metric": "offline_s", "op": ">=", "value": 5}],
        duration_s=0,
        cooldown_s=0,
        notify_on_recover=True,
    )

    dev = await _connect(empty_app, device_id, token)
    await dev.close()
    await wait_until(
        lambda: manager.get(device_id).online is False,
        message="device did not go offline",
    )
    clock.advance(6000)
    await manager.heartbeat_tick()
    row = await wait_until(
        lambda: (_rule_events(store, manager, device_id, 10) or [None])[0],
        message="offline rule never fired",
    )
    assert row["state"] == "on"

    recovered_dev = await _connect(empty_app, device_id, token)
    try:
        await manager.heartbeat_tick()
        await wait_until(
            lambda: (
                lambda current: current is not None and current["state"] == "off"
            )(store.get_event(int(row["id"]))),
            message="offline rule did not recover after reconnect",
        )
    finally:
        await recovered_dev.close()


async def test_offline_rule_covers_never_connected_device(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-never-online"
    )
    device_id = created["device"]["device_id"]
    await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="从未上线守卫",
        logic="OR",
        conditions=[{"metric": "offline_s", "op": ">=", "value": 5}],
        duration_s=0,
        cooldown_s=0,
    )
    clock.advance(6000)
    await manager.heartbeat_tick()
    row = await wait_until(
        lambda: (_rule_events(store, manager, device_id, 10) or [None])[0],
        message="offline rule never fired for a never-connected device",
    )
    assert row["state"] == "on"
    assert row["meta"]["metrics"]["offline_s"] >= 5


async def test_rule_notification_trigger_and_recovery_state(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-notify"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    server = await AsyncHttpServer().start()
    try:
        channel = await client.post(
            "/api/notify-channels",
            json={
                "name": "恢复测试通道",
                "url": f"{server.url}/hook?state=#STATE#&title=#TITLE#",
                "request_method": "GET",
                "request_type": "json",
                "request_headers": {},
                "request_body": "",
                "verify_tls": True,
            },
            headers=alice["headers"],
        )
        assert channel.status_code == 201, channel.text
        channel_id = channel.json()["id"]
        await _create_rule(
            client,
            alice["headers"],
            device_id,
            name="恢复测试",
            duration_s=0,
            cooldown_s=0,
            notify_on_recover=True,
            title_template="【#BED_NAME#】#RULE_NAME##STATE#",
            message_template="#TIME# #RULE_NAME# #STATE# 心率 #HR#",
            channel_ids=[channel_id],
        )

        dev = await _connect(empty_app, device_id, token)
        try:
            await _telemetry(dev, motion=5, session=empty_app.state.manager.get(device_id))
            await _live(dev, 0, 110, 1200)
            await wait_until(
                lambda: len(
                    store.list_notify_logs(int(alice["user"]["id"]), limit=10)
                )
                >= 1,
                message="trigger notification was not logged",
            )
            clock.advance(1000)
            await _live(dev, 1, 70, 2200)
            await wait_until(
                lambda: len(
                    store.list_notify_logs(int(alice["user"]["id"]), limit=10)
                )
                >= 2,
                message="recovery notification was not logged",
            )
            logs = store.list_notify_logs(int(alice["user"]["id"]), limit=10)
            titles = {row["title"] for row in logs}
            assert "【客厅监护】恢复测试触发" in titles
            assert "【客厅监护】恢复测试恢复" in titles
            states = []
            for request in server.requests:
                query = parse_qs(urlsplit(request["path"]).query)
                states.append(query["state"][0])
            assert sorted(states) == ["恢复", "触发"]
        finally:
            await dev.close()
    finally:
        await server.stop()


def test_validate_rule_rejects_bad_shapes():
    with pytest.raises(ValueError):
        validate_rule(logic="XOR", conditions=[], duration_s=0, cooldown_s=0)
    with pytest.raises(ValueError):
        validate_rule(
            logic="AND",
            conditions=[{"metric": "unknown", "op": ">", "value": 1}],
            duration_s=0,
            cooldown_s=0,
        )
    with pytest.raises(ValueError):
        validate_rule(
            logic="AND",
            conditions=[{"metric": "posture", "op": ">", "value": "sitting"}],
            duration_s=0,
            cooldown_s=0,
        )
    with pytest.raises(ValueError):
        validate_rule(logic="AND", conditions=[], duration_s=0, cooldown_s=0)
    cleaned = validate_rule(
        logic="and",
        conditions=[{"metric": "event_kind", "op": "in", "value": "sos,fall"}],
        duration_s=0,
        cooldown_s=0,
    )
    assert cleaned == [
        {"metric": "event_kind", "op": "in", "value": ["sos", "fall"]}
    ]
