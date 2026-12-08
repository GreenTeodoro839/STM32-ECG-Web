from __future__ import annotations

import asyncio
from urllib.parse import parse_qs, urlsplit

import pytest
from httpx import ASGITransport, AsyncClient

from app import protocol
from app.api import create_app
from app.models import kind_label
from app.rules import validate_rule
from tests.support import (
    AsyncHttpServer,
    FakeClock,
    TcpDevice,
    build_settings,
    create_device,
    register_user,
    wait_until,
)


def _live_payload(block_seq: int, hr: int, rhythm: int = 1, sqi: int = 96) -> bytes:
    return protocol.encode_ecg_live(
        block_seq=block_seq,
        hr=hr,
        rhythm_code=rhythm,
        sqi=sqi,
        ecg_flags=0x04,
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


async def _send_event(dev: TcpDevice, kind: str, *, state: str = "on", uid: str | None = None, tick: int = 2000, hr: int | None = None):
    payload = {
        "event_uid": uid or f"rule-{kind}-{state}-{tick}",
        "kind": kind,
        "state": state,
        "orig_tick_ms": tick,
        "severity": "high",
        "title": kind,
    }
    if hr is not None:
        payload["hr"] = hr
    await dev.send_json(protocol.EVENT, payload)
    await asyncio.sleep(0.05)


async def _create_rule(client, headers, device_id: str, **fields):
    payload = {
        "name": "测试推送规则",
        "severity": "high",
        "trigger_type": "event",
        "event_kinds": ["tachy"],
        "cooldown_s": 0,
        "notify_on_recover": False,
        "title_template": "【#BED_NAME#】#RULE_NAME##STATE#",
        "message_template": "#TIME# #RULE_NAME# #STATE# #KIND# 心率 #HR#",
        "channel_ids": [],
    }
    payload.update(fields)
    response = await client.post(
        f"/api/devices/{device_id}/rules", json=payload, headers=headers
    )
    assert response.status_code == 201, response.text
    return response.json()


async def _channel(client, headers, server: AsyncHttpServer, name: str = "测试通道") -> int:
    response = await client.post(
        "/api/notify-channels",
        json={
            "name": name,
            "url": f"{server.url}/hook?state=#STATE#&title=#TITLE#&kind=#KIND#",
            "request_method": "GET",
            "request_type": "json",
            "request_headers": {},
            "request_body": "",
            "verify_tls": True,
        },
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _logs(store, user_id: int) -> list[dict]:
    return store.list_notify_logs(int(user_id), limit=50)


def _queries(server: AsyncHttpServer) -> list[dict]:
    return [
        parse_qs(urlsplit(request["path"]).query) for request in server.requests
    ]


async def test_alarm_presets_are_pure_notification_policies(empty_client, empty_app):
    alice = await register_user(empty_client, "alice", "secret123", "爱丽丝")
    response = await empty_client.get("/api/alarm-presets", headers=alice["headers"])
    assert response.status_code == 200
    presets = response.json()["presets"]
    assert [item["preset_key"] for item in presets] == [
        "sos_fall",
        "hr_rhythm",
        "lead_env",
        "link_offline",
    ]
    by_key = {item["preset_key"]: item for item in presets}
    assert by_key["sos_fall"]["event_kinds"] == ["sos", "fall"]
    assert by_key["sos_fall"]["severity"] == "critical"
    assert by_key["sos_fall"]["notify_on_recover"] is False
    assert by_key["hr_rhythm"]["event_kinds"] == ["tachy", "brady", "arrhythmia"]
    assert by_key["lead_env"]["event_kinds"] == [
        "lead_off",
        "env_temp",
        "env_humi",
        "env_pressure",
    ]
    assert by_key["link_offline"]["trigger_type"] == "offline"
    assert by_key["link_offline"]["offline_s"] == 60
    assert by_key["link_offline"]["notify_on_recover"] is True
    for preset in presets:
        assert preset["title_template"] and preset["message_template"]
        # The retired metric-condition engine must not leak into the presets.
        assert "conditions" not in preset
        assert "logic" not in preset
        assert "duration_s" not in preset
        assert "ignore_motion_artifact" not in preset


async def test_event_rule_pushes_without_creating_rule_events(
    empty_client, empty_app
):
    client = empty_client
    store = empty_app.state.store
    alice, created, _clock = await _prepare(
        client, empty_app, device_id="ecg-rules-event"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    server = await AsyncHttpServer().start()
    try:
        channel_id = await _channel(client, alice["headers"], server)
        rule = await _create_rule(
            client,
            alice["headers"],
            device_id,
            name="SOS 推送",
            severity="critical",
            event_kinds=["sos", "fall"],
            cooldown_s=30,
            channel_ids=[channel_id],
        )
        assert rule["trigger_type"] == "event"
        assert rule["event_kinds"] == ["sos", "fall"]
        assert rule["offline_s"] is None

        dev = await _connect(empty_app, device_id, token)
        try:
            await _send_event(dev, "sos", hr=95)
            logs = await wait_until(
                lambda: _logs(store, alice["user"]["id"]),
                message="event rule notification was never logged",
            )
            assert len(logs) == 1
            query = _queries(server)[0]
            assert query["state"] == ["触发"]
            assert query["kind"] == [kind_label("sos")]
            assert "SOS 推送" in query["title"][0]

            # The device EVENT is the single events row; rules never insert.
            events = store.list_events(device_id=device_id, limit=20)
            assert [row["kind"] for row in events] == ["sos"]
            assert events[0]["source"] == "edge"
            assert store.list_events(device_id=device_id, kind="rule") == []

            # A retransmission must not duplicate the push.
            await _send_event(dev, "sos", uid="rule-sos-on-2000", hr=95)
            await asyncio.sleep(0.1)
            assert len(_logs(store, alice["user"]["id"])) == 1

            # A non-subscribed event kind is ignored.
            await _send_event(dev, "tachy", uid="rule-tachy-1", hr=150)
            await asyncio.sleep(0.1)
            assert len(_logs(store, alice["user"]["id"])) == 1
        finally:
            await dev.close()
    finally:
        await server.stop()


async def test_live_ecg_never_creates_cloud_alarms_even_with_rules(
    empty_client, empty_app
):
    """High/low HR or lead-off ECG_LIVE frames must stay cloud-silent."""
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-no-cloud"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="心率推送",
        event_kinds=["tachy", "brady", "arrhythmia"],
    )
    await _create_rule(
        client,
        alice["headers"],
        device_id,
        name="导联推送",
        event_kinds=["lead_off"],
    )
    dev = await _connect(empty_app, device_id, token)
    try:
        # Sustained tachycardia frames without an EVENT.
        for index in range(12):
            clock.advance(1000)
            await dev.send(
                protocol.ECG_LIVE,
                _live_payload(index * 5, hr=155, rhythm=2, sqi=96),
                tick_ms=2000 + index * 1000,
            )
            await asyncio.sleep(0.05)
        await wait_until(
            lambda: manager.get(device_id).last_block_seq == 55,
            message="live frames were not processed",
        )
        # Bradycardia frames.
        for index in range(12):
            clock.advance(1000)
            await dev.send(
                protocol.ECG_LIVE,
                _live_payload((12 + index) * 5, hr=40, rhythm=3, sqi=96),
                tick_ms=14000 + index * 1000,
            )
            await asyncio.sleep(0.05)
        # Lead-off / no-signal frames.
        for index in range(12):
            clock.advance(1000)
            await dev.send(
                protocol.ECG_LIVE,
                _live_payload((24 + index) * 5, hr=0, rhythm=5, sqi=5),
                tick_ms=26000 + index * 1000,
            )
            await asyncio.sleep(0.05)
        await asyncio.sleep(0.2)
        await manager.heartbeat_tick()

        assert store.list_events(device_id=device_id, limit=50) == []
        assert _logs(store, alice["user"]["id"]) == []
        assert manager.get(device_id).active_events == {}
    finally:
        await dev.close()


async def test_event_rule_cooldown_and_recovery_notification(
    empty_client, empty_app
):
    client = empty_client
    store = empty_app.state.store
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-recover"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    server = await AsyncHttpServer().start()
    try:
        channel_id = await _channel(client, alice["headers"], server)
        await _create_rule(
            client,
            alice["headers"],
            device_id,
            name="恢复推送",
            event_kinds=["tachy"],
            cooldown_s=60,
            notify_on_recover=True,
            channel_ids=[channel_id],
        )
        dev = await _connect(empty_app, device_id, token)
        try:
            await _send_event(dev, "tachy", uid="tachy-on-1", tick=2100, hr=150)
            await wait_until(
                lambda: len(_logs(store, alice["user"]["id"])) == 1,
                message="trigger notification was not logged",
            )
            await _send_event(dev, "tachy", state="off", uid="tachy-on-1", tick=2200)
            await wait_until(
                lambda: len(_logs(store, alice["user"]["id"])) == 2,
                message="recovery notification was not logged",
            )
            states = [query["state"][0] for query in _queries(server)]
            assert states == ["触发", "恢复"]
            assert _queries(server)[1]["kind"] == ["心动过速"]

            # Cooldown suppresses a re-trigger immediately after recovery.
            clock.advance(10_000)
            await _send_event(dev, "tachy", uid="tachy-on-2", tick=2300, hr=151)
            await asyncio.sleep(0.1)
            assert len(_logs(store, alice["user"]["id"])) == 2

            clock.advance(61_000)
            await _send_event(dev, "tachy", uid="tachy-on-3", tick=2400, hr=152)
            await wait_until(
                lambda: len(_logs(store, alice["user"]["id"])) == 3,
                message="rule did not re-trigger after cooldown",
            )
            assert [query["state"][0] for query in _queries(server)] == [
                "触发",
                "恢复",
                "触发",
            ]
        finally:
            await dev.close()
    finally:
        await server.stop()


async def test_offline_rule_triggers_and_recovers(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-rules-offline"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    server = await AsyncHttpServer().start()
    try:
        channel_id = await _channel(client, alice["headers"], server)
        rule = await _create_rule(
            client,
            alice["headers"],
            device_id,
            name="离线守卫",
            severity="warn",
            trigger_type="offline",
            event_kinds=[],
            offline_s=5,
            cooldown_s=0,
            notify_on_recover=True,
            channel_ids=[channel_id],
        )
        assert rule["offline_s"] == 5
        assert rule["event_kinds"] == []

        dev = await _connect(empty_app, device_id, token)
        await dev.close()
        await wait_until(
            lambda: manager.get(device_id).online is False,
            message="device did not go offline",
        )
        clock.advance(6000)
        await manager.heartbeat_tick()
        row = await wait_until(
            lambda: (
                store.list_events(device_id=device_id, kind="offline", limit=5)
                or [None]
            )[0],
            message="offline rule never fired",
        )
        assert row["state"] == "on"
        assert row["source"] == "offline"
        assert manager.get(device_id).active_events[int(row["id"])]["kind"] == "offline"
        await wait_until(
            lambda: len(_logs(store, alice["user"]["id"])) == 1,
            message="offline trigger notification was not logged",
        )
        assert _queries(server)[0]["state"] == ["触发"]

        # A second heartbeat while still offline must not duplicate the event.
        clock.advance(2000)
        await manager.heartbeat_tick()
        assert (
            len(store.list_events(device_id=device_id, kind="offline", limit=10))
            == 1
        )

        recovered_dev = await _connect(empty_app, device_id, token)
        try:
            await wait_until(
                lambda: store.get_event(int(row["id"]))["state"] == "off",
                message="offline event did not recover after reconnect",
            )
            await wait_until(
                lambda: len(_logs(store, alice["user"]["id"])) == 2,
                message="offline recovery notification was not logged",
            )
            assert [query["state"][0] for query in _queries(server)] == [
                "触发",
                "恢复",
            ]
            assert manager.get(device_id).active_events == {}
        finally:
            await recovered_dev.close()
    finally:
        await server.stop()


async def test_offline_rule_covers_never_connected_device(
    empty_client, empty_app
):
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
        trigger_type="offline",
        event_kinds=[],
        offline_s=5,
        cooldown_s=0,
    )
    clock.advance(6000)
    await manager.heartbeat_tick()
    row = await wait_until(
        lambda: (
            store.list_events(device_id=device_id, kind="offline", limit=5)
            or [None]
        )[0],
        message="offline rule never fired for a never-connected device",
    )
    assert row["state"] == "on"
    assert row["source"] == "offline"
    meta = store.get_event(int(row["id"]))["meta_json"]
    assert '"offline_s"' in meta


async def test_offline_event_is_adopted_after_service_restart(tmp_path):
    settings = build_settings(tmp_path, devices={}, offline_after_s=0.2)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            alice = await register_user(http, "alice", "secret123", "爱丽丝")
            created = await create_device(
                http, alice["headers"], device_id="ecg-rules-restart"
            )
            device_id = created["device"]["device_id"]
            token = created["device_token"]
            clock = FakeClock()
            app.state.manager.set_clock(clock)
            await http.post(
                f"/api/devices/{device_id}/rules",
                json={
                    "name": "重启接管守卫",
                    "trigger_type": "offline",
                    "offline_s": 5,
                    "cooldown_s": 0,
                    "notify_on_recover": True,
                },
                headers=alice["headers"],
            )
            dev = await TcpDevice.connect(
                "127.0.0.1", app.state.gateway.port
            )
            await dev.hello(device_id, token, boot_id="boot-restart", tick_ms=1000)
            await dev.close()
            await wait_until(
                lambda: app.state.manager.get(device_id).online is False,
                message="device did not go offline",
            )
            clock.advance(6000)
            await app.state.manager.heartbeat_tick()
            row = await wait_until(
                lambda: (
                    app.state.store.list_events(
                        device_id=device_id, kind="offline", limit=5
                    )
                    or [None]
                )[0],
                message="offline rule never fired before restart",
            )
            event_id = int(row["id"])

    restarted = create_app(settings)
    async with restarted.router.lifespan_context(restarted):
        manager = restarted.state.manager
        store = restarted.state.store
        session = manager.get(device_id)
        assert session is not None
        # restore_active_events() adopts the active offline event.
        assert session.evaluator.states, "offline rule state was not restored"
        assert any(
            state.get("active") and state.get("event_id") == event_id
            for state in session.evaluator.states.values()
        )
        await manager.heartbeat_tick()
        assert (
            len(store.list_events(device_id=device_id, kind="offline", limit=10))
            == 1
        ), "restored offline event was duplicated"

        dev = await TcpDevice.connect("127.0.0.1", restarted.state.gateway.port)
        await dev.hello(device_id, token, boot_id="boot-restart", tick_ms=1000)
        try:
            await wait_until(
                lambda: store.get_event(event_id)["state"] == "off",
                message="restored offline event did not recover on reconnect",
            )
        finally:
            await dev.close()


async def test_rule_validation_and_crud(
    empty_client, empty_app
):
    client = empty_client
    alice, created, _clock = await _prepare(
        client, empty_app, device_id="ecg-rules-crud"
    )
    device_id = created["device"]["device_id"]

    # Legacy condition-engine fields are rejected outright.
    legacy = await client.post(
        f"/api/devices/{device_id}/rules",
        json={
            "name": "旧规则",
            "conditions": [{"metric": "hr", "op": ">", "value": 100}],
            "logic": "AND",
            "duration_s": 5,
            "ignore_motion_artifact": True,
        },
        headers=alice["headers"],
    )
    assert legacy.status_code == 422

    bad_kind = await client.post(
        f"/api/devices/{device_id}/rules",
        json={"name": "bad", "event_kinds": ["bogus"]},
        headers=alice["headers"],
    )
    assert bad_kind.status_code == 422
    empty_kinds = await client.post(
        f"/api/devices/{device_id}/rules",
        json={"name": "bad", "trigger_type": "event", "event_kinds": []},
        headers=alice["headers"],
    )
    assert empty_kinds.status_code == 422
    bad_offline = await client.post(
        f"/api/devices/{device_id}/rules",
        json={"name": "bad", "trigger_type": "offline", "offline_s": 0},
        headers=alice["headers"],
    )
    assert bad_offline.status_code == 422
    bad_trigger = await client.post(
        f"/api/devices/{device_id}/rules",
        json={"name": "bad", "trigger_type": "metric"},
        headers=alice["headers"],
    )
    assert bad_trigger.status_code == 422

    rule = await _create_rule(client, alice["headers"], device_id, name="待更新")
    updated = await client.put(
        f"/api/devices/{device_id}/rules/{rule['id']}",
        json={
            "name": "已更新离线规则",
            "preset_key": "link_offline",
            "enabled": False,
            "severity": "critical",
            "trigger_type": "offline",
            "offline_s": 90,
            "cooldown_s": 300,
            "notify_on_recover": True,
            "title_template": "【#BED_NAME#】离线",
            "message_template": "#STATE# 离线 #OFFLINE_S# 秒",
            "channel_ids": [],
        },
        headers=alice["headers"],
    )
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert body["trigger_type"] == "offline"
    assert body["event_kinds"] == []
    assert body["offline_s"] == 90
    assert body["enabled"] is False
    # Disabled rules are excluded from the live evaluator.
    assert empty_app.state.manager.get(device_id).evaluator.rules == []

    listing = await client.get(
        f"/api/devices/{device_id}/rules", headers=alice["headers"]
    )
    assert listing.json()["rules"][0] == body
    deleted = await client.delete(
        f"/api/devices/{device_id}/rules/{rule['id']}", headers=alice["headers"]
    )
    assert deleted.status_code == 200
    assert (
        await client.get(f"/api/devices/{device_id}/rules", headers=alice["headers"])
    ).json() == {"rules": []}


def test_validate_rule_normalises_and_rejects_bad_shapes():
    with pytest.raises(ValueError):
        validate_rule(
            trigger_type="metric", event_kinds=[], offline_s=None, cooldown_s=0
        )
    with pytest.raises(ValueError):
        validate_rule(
            trigger_type="event", event_kinds=[], offline_s=None, cooldown_s=0
        )
    with pytest.raises(ValueError):
        validate_rule(
            trigger_type="event",
            event_kinds=["sos", "unknown"],
            offline_s=None,
            cooldown_s=0,
        )
    with pytest.raises(ValueError):
        validate_rule(
            trigger_type="offline", event_kinds=[], offline_s=0, cooldown_s=0
        )
    with pytest.raises(ValueError):
        validate_rule(
            trigger_type="offline", event_kinds=[], offline_s=-3, cooldown_s=0
        )
    with pytest.raises(ValueError):
        validate_rule(
            trigger_type="event",
            event_kinds=["sos"],
            offline_s=None,
            cooldown_s=-1,
        )
    cleaned = validate_rule(
        trigger_type="event",
        event_kinds=["sos", "sos", "fall"],
        offline_s=120,
        cooldown_s=30,
    )
    assert cleaned == {
        "trigger_type": "event",
        "event_kinds": ["sos", "fall"],
        "offline_s": None,
    }
    default_offline = validate_rule(
        trigger_type="offline", event_kinds=[], offline_s=None, cooldown_s=30
    )
    assert default_offline == {
        "trigger_type": "offline",
        "event_kinds": [],
        "offline_s": 60,
    }


async def test_disabling_offline_rule_closes_active_event_and_recovery_reports_duration(
    empty_client, empty_app
):
    client = empty_client
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-offline-edge"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]

    server = await AsyncHttpServer().start()
    try:
        channel_id = await _channel(client, alice["headers"], server, name="离线通知")
        rule_payload = {
            "name": "离线守卫",
            "preset_key": "link_offline",
            "enabled": True,
            "severity": "warn",
            "trigger_type": "offline",
            "event_kinds": [],
            "offline_s": 10,
            "cooldown_s": 0,
            "notify_on_recover": True,
            "title_template": "【#BED_NAME#】离线",
            "message_template": "#STATE# 已离线 #OFFLINE_S# 秒",
            "channel_ids": [channel_id],
        }
        rule = await _create_rule(client, alice["headers"], device_id, **rule_payload)

        dev = await TcpDevice.connect("127.0.0.1", empty_app.state.gateway.port)
        await dev.hello(device_id, token, boot_id="boot-off-1", tick_ms=1000)
        await dev.close()
        await wait_until(
            lambda: empty_app.state.manager.get(device_id).online is False,
            message="device did not go offline",
        )
        clock.advance(15_000)
        await empty_app.state.manager.heartbeat_tick()
        ev = await wait_until(
            lambda: (
                empty_app.state.store.list_events(
                    device_id=device_id, kind="offline", limit=5
                )
                or [None]
            )[0],
            message="offline event did not fire",
        )
        assert ev["state"] == "on"

        # Disabling the rule immediately closes its active offline event (no orphan hanging).
        res = await client.put(
            f"/api/devices/{device_id}/rules/{rule['id']}",
            json={**rule_payload, "enabled": False},
            headers=alice["headers"],
        )
        assert res.status_code == 200, res.text
        assert empty_app.state.store.get_event(ev["id"])["state"] == "off"
        assert empty_app.state.manager.get(device_id).active_events == {}

        # Re-enabling triggers a single fresh offline event, and reconnect reports real offline_s (>0).
        clock.advance(1000)
        res = await client.put(
            f"/api/devices/{device_id}/rules/{rule['id']}",
            json={**rule_payload, "enabled": True},
            headers=alice["headers"],
        )
        assert res.status_code == 200, res.text
        await empty_app.state.manager.heartbeat_tick()
        ev2 = await wait_until(
            lambda: next(
                (
                    row
                    for row in empty_app.state.store.list_events(
                        device_id=device_id, kind="offline", limit=5
                    )
                    if row["id"] != ev["id"]
                ),
                None,
            ),
            message="re-enabled offline rule did not fire",
        )
        await wait_until(
            lambda: len(server.requests) >= 2,
            message="re-enabled offline notification did not send",
        )
        clock.advance(10_000)
        before_calls = len(server.requests)
        dev2 = await TcpDevice.connect("127.0.0.1", empty_app.state.gateway.port)
        await dev2.hello(device_id, token, boot_id="boot-off-1", tick_ms=26_000)
        try:
            await wait_until(
                lambda: empty_app.state.store.get_event(ev2["id"])["state"] == "off"
                and len(server.requests) > before_calls,
                message="offline recovery notification did not send",
            )
            last_query = _queries(server)[-1]
            rendered = " ".join(
                value for values in last_query.values() for value in values
            )
            assert "恢复" in rendered
            assert "已离线 0 秒" not in rendered
        finally:
            await dev2.close()
    finally:
        await server.stop()
