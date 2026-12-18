from __future__ import annotations

import asyncio
import json
from urllib.parse import urlsplit

from httpx import ASGITransport, AsyncClient

from app import protocol
from app.api import create_app
from app.models import NOTIFY_EVENT_KINDS
from tests.support import (
    AsyncHttpServer,
    FakeClock,
    TcpDevice,
    build_settings,
    create_device,
    register_user,
    wait_until,
)


async def _prepare(client, app, *, device_id: str = "ecg-rules"):
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    created = await create_device(
        client, alice["headers"], device_id=device_id, bed_name="客厅监护"
    )
    clock = FakeClock()
    app.state.manager.set_clock(clock)
    return alice, created, clock


async def _connect(app, device_id: str, device_token: str, *, boot: str = "boot-rules") -> TcpDevice:
    dev = await TcpDevice.connect("127.0.0.1", app.state.gateway.port)
    await dev.hello(device_id, device_token, boot_id=boot, tick_ms=1000)
    return dev


async def _send_event(
    dev: TcpDevice,
    kind: str,
    *,
    state: str = "on",
    uid: str | None = None,
    tick: int = 2000,
    hr: int | None = None,
    meta: dict | None = None,
):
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
    if meta is not None:
        payload["meta"] = meta
    await dev.send_json(protocol.EVENT, payload)
    await asyncio.sleep(0.05)


async def _channel(
    client,
    headers,
    server: AsyncHttpServer,
    *,
    name: str,
    path: str,
    scope: str = "all",
) -> int:
    response = await client.post(
        "/api/notify-channels",
        json={
            "provider": "wecom",
            "name": name,
            "target": f"{server.url}{path}",
            "secret": "",
            "scope": scope,
            "enabled": True,
        },
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _requests(server: AsyncHttpServer, path: str) -> list[dict]:
    return [
        request
        for request in server.requests
        if urlsplit(request["path"]).path == path
    ]


def _content(request: dict) -> str:
    payload = json.loads(request["body"].decode("utf-8"))
    return payload["markdown"]["content"]


async def _put_settings(client, headers, device_id: str, **fields):
    payload = {
        "enabled": True,
        "event_kinds": list(NOTIFY_EVENT_KINDS),
        "cooldown_s": 300,
        "notify_on_recover": False,
    }
    payload.update(fields)
    return await client.put(
        f"/api/devices/{device_id}/notify-settings",
        json=payload,
        headers=headers,
    )


async def test_personal_notify_settings_defaults_and_independent_updates(
    empty_client, empty_app
):
    client = empty_client
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    bob = await register_user(client, "bob")
    carol = await register_user(client, "carol")
    created = await create_device(
        client, alice["headers"], device_id="ecg-notify-settings"
    )
    device_id = created["device"]["device_id"]
    for username, role in (("bob", "viewer"), ("carol", "manager")):
        response = await client.post(
            f"/api/devices/{device_id}/members",
            json={"username": username, "role": role},
            headers=alice["headers"],
        )
        assert response.status_code == 201, response.text

    for account in (alice, bob, carol):
        response = await client.get(
            f"/api/devices/{device_id}/notify-settings",
            headers=account["headers"],
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["device_id"] == device_id
        assert body["enabled"] is True
        assert body["event_kinds"] == list(NOTIFY_EVENT_KINDS)
        assert len(body["event_kinds"]) == 11
        assert body["cooldown_s"] == 300
        assert body["notify_on_recover"] is False
        assert body["offline_threshold_s"] == 60
        assert body["updated_at_ms"] == 0

    # Every role configures their own row: viewer/manager/owner never collide.
    bob_update = await _put_settings(
        client,
        bob["headers"],
        device_id,
        event_kinds=["sos", "fall"],
        cooldown_s=60,
        notify_on_recover=True,
    )
    assert bob_update.status_code == 200, bob_update.text
    alice_update = await _put_settings(
        client,
        alice["headers"],
        device_id,
        event_kinds=["tachy"],
        cooldown_s=900,
    )
    assert alice_update.status_code == 200
    carol_update = await _put_settings(
        client,
        carol["headers"],
        device_id,
        enabled=False,
        event_kinds=["offline"],
    )
    assert carol_update.status_code == 200

    bob_row = (
        await client.get(
            f"/api/devices/{device_id}/notify-settings", headers=bob["headers"]
        )
    ).json()
    assert bob_row["event_kinds"] == ["sos", "fall"]
    assert bob_row["cooldown_s"] == 60
    assert bob_row["notify_on_recover"] is True
    assert bob_row["updated_at_ms"] > 0

    alice_row = (
        await client.get(
            f"/api/devices/{device_id}/notify-settings", headers=alice["headers"]
        )
    ).json()
    assert alice_row["event_kinds"] == ["tachy"]
    assert alice_row["cooldown_s"] == 900
    carol_row = (
        await client.get(
            f"/api/devices/{device_id}/notify-settings", headers=carol["headers"]
        )
    ).json()
    assert carol_row["enabled"] is False
    assert carol_row["event_kinds"] == ["offline"]

    bad_kind = await _put_settings(
        client, bob["headers"], device_id, event_kinds=["bogus"]
    )
    assert bad_kind.status_code == 422
    bad_cooldown = await _put_settings(
        client, bob["headers"], device_id, cooldown_s=120
    )
    assert bad_cooldown.status_code == 422

    # Removing a member drops their subscription row.
    removed = await client.delete(
        f"/api/devices/{device_id}/members/{bob['user']['id']}",
        headers=alice["headers"],
    )
    assert removed.status_code == 200
    assert (
        empty_app.state.store.get_notify_subscription(
            int(bob["user"]["id"]), device_id
        )
        is None
    )

    # Deleting the device drops every remaining subscription row.
    assert (
        await client.delete(
            f"/api/devices/{device_id}", headers=alice["headers"]
        )
    ).status_code == 200
    assert (
        empty_app.state.store.get_notify_subscription(
            int(alice["user"]["id"]), device_id
        )
        is None
    )


async def test_event_dispatch_cooldown_scope_and_recovery(empty_client, empty_app):
    client = empty_client
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-dispatch"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]
    bob = await register_user(client, "bob")
    await client.post(
        f"/api/devices/{device_id}/members",
        json={"username": "bob", "role": "viewer"},
        headers=alice["headers"],
    )
    server = await AsyncHttpServer().start()
    try:
        await _channel(
            client, alice["headers"], server, name="alice", path="/alice"
        )
        await _channel(client, bob["headers"], server, name="bob", path="/bob")
        # alice cools down for 15 minutes, bob only 60 s.
        assert (await _put_settings(
            client, alice["headers"], device_id,
            cooldown_s=900, notify_on_recover=True,
        )).status_code == 200
        assert (await _put_settings(
            client, bob["headers"], device_id,
            cooldown_s=60, notify_on_recover=False,
        )).status_code == 200

        dev = await _connect(empty_app, device_id, token)
        try:
            await _send_event(dev, "tachy", uid="tachy-1", tick=2100, hr=150)
            await wait_until(
                lambda: len(_requests(server, "/alice")) == 1
                and len(_requests(server, "/bob")) == 1,
                message="trigger did not reach both members",
            )
            alice_trigger = _content(_requests(server, "/alice")[0])
            assert "心动过速" in alice_trigger
            assert "触发心率 150 bpm" in alice_trigger

            # Within alice's 900 s cooldown but past bob's 60 s one.
            clock.advance(61_000)
            await _send_event(dev, "tachy", uid="tachy-2", tick=2200, hr=151)
            await wait_until(
                lambda: len(_requests(server, "/bob")) == 2,
                message="bob did not re-trigger after his cooldown",
            )
            await asyncio.sleep(0.1)
            assert len(_requests(server, "/alice")) == 1

            # Cooldown is per (user, kind): brady is a separate bucket.
            await _send_event(dev, "brady", uid="brady-1", tick=2300, hr=42)
            await wait_until(
                lambda: len(_requests(server, "/alice")) == 2
                and len(_requests(server, "/bob")) == 3,
                message="per-kind cooldown did not isolate brady",
            )

            # sos / fall never cool down, even seconds apart.
            await _send_event(dev, "sos", uid="sos-1", tick=2400, hr=95)
            await _send_event(dev, "sos", uid="sos-2", tick=2500, hr=96)
            await wait_until(
                lambda: len(_requests(server, "/alice")) == 4,
                message="sos was incorrectly throttled",
            )

            # Recovery only for members who opted in (alice), never for bob.
            before_bob = len(_requests(server, "/bob"))
            clock.advance(1000)
            await _send_event(
                dev, "tachy", state="off", uid="tachy-1", tick=2600
            )
            await wait_until(
                lambda: len(_requests(server, "/alice")) == 5,
                message="recovery notification did not reach alice",
            )
            await asyncio.sleep(0.1)
            recovery = _content(_requests(server, "/alice")[-1])
            assert "已恢复" in recovery
            assert "心率已" in recovery
            assert len(_requests(server, "/bob")) == before_bob
        finally:
            await dev.close()

        # ``scope="urgent"`` channels skip routine events but get urgent ones.
        await _put_settings(
            client, bob["headers"], device_id,
            event_kinds=list(NOTIFY_EVENT_KINDS), cooldown_s=60,
        )
        await _channel(
            client, bob["headers"], server,
            name="bob urgent", path="/bob-urgent", scope="urgent",
        )
        dev = await _connect(empty_app, device_id, token, boot="boot-scope")
        try:
            await _send_event(dev, "env_temp", uid="env-1", tick=3000)
            await asyncio.sleep(0.2)
            assert _requests(server, "/bob-urgent") == []
            await _send_event(dev, "fall", uid="fall-1", tick=3100)
            await wait_until(
                lambda: len(_requests(server, "/bob-urgent")) == 1,
                message="urgent-scope channel missed a fall",
            )
        finally:
            await dev.close()
    finally:
        await server.stop()


async def test_notify_bypass_cooldown_setting_skips_only_server_cooldown(
    tmp_path, monkeypatch
):
    from app.config import Settings

    monkeypatch.delenv("ECG_NOTIFY_BYPASS_COOLDOWN", raising=False)
    assert Settings.load(tmp_path / "missing.env").notify_bypass_cooldown is False
    monkeypatch.setenv("ECG_NOTIFY_BYPASS_COOLDOWN", "true")
    assert Settings.load(tmp_path / "missing.env").notify_bypass_cooldown is True

    settings = build_settings(
        tmp_path, devices={}, notify_bypass_cooldown=True
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            alice = await register_user(http, "alice", "secret123", "爱丽丝")
            created = await create_device(
                http, alice["headers"], device_id="ecg-bypass"
            )
            device_id = created["device"]["device_id"]
            token = created["device_token"]
            clock = FakeClock()
            app.state.manager.set_clock(clock)
            server = await AsyncHttpServer().start()
            try:
                await _channel(
                    http, alice["headers"], server, name="demo", path="/demo"
                )
                assert (await _put_settings(
                    http, alice["headers"], device_id,
                    cooldown_s=900, notify_on_recover=True,
                )).status_code == 200
                dev = await _connect(app, device_id, token, boot="boot-bypass")
                try:
                    await _send_event(dev, "tachy", uid="bypass-1", tick=2100, hr=150)
                    await wait_until(
                        lambda: len(_requests(server, "/demo")) == 1,
                        message="first trigger was not pushed",
                    )
                    # Same kind immediately again: bypass ignores the 900 s cooldown.
                    await _send_event(dev, "tachy", uid="bypass-2", tick=2200, hr=151)
                    await wait_until(
                        lambda: len(_requests(server, "/demo")) == 2,
                        message="cooldown was not bypassed",
                    )
                    # Recovery bookkeeping still works while bypass is active.
                    await _send_event(
                        dev, "tachy", state="off", uid="bypass-1", tick=2300
                    )
                    await wait_until(
                        lambda: len(_requests(server, "/demo")) == 3,
                        message="recovery push missing after bypassed triggers",
                    )
                    # Disabling the test switch restores the normal 900 s cooldown.
                    settings.notify_bypass_cooldown = False
                    await _send_event(dev, "tachy", uid="bypass-3", tick=2400, hr=152)
                    await asyncio.sleep(0.2)
                    assert len(_requests(server, "/demo")) == 3
                finally:
                    await dev.close()
            finally:
                await server.stop()


async def test_offline_guard_never_fires_for_never_connected_device(
    empty_client, empty_app
):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice, created, clock = await _prepare(
        client, empty_app, device_id="ecg-guard-never"
    )
    device_id = created["device"]["device_id"]
    server = await AsyncHttpServer().start()
    try:
        await _channel(
            client, alice["headers"], server, name="offline", path="/offline"
        )
        clock.advance(600_000)
        await manager.heartbeat_tick()
        await asyncio.sleep(0.2)
        assert store.list_events(device_id=device_id, kind="offline") == []
        assert _requests(server, "/offline") == []
        assert manager.get(device_id).dispatcher.offline_event_id is None
    finally:
        await server.stop()


async def test_offline_guard_triggers_recovers_and_reports_real_duration(tmp_path):
    settings = build_settings(tmp_path, devices={}, offline_guard_s=5.0)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            alice = await register_user(http, "alice", "secret123", "爱丽丝")
            created = await create_device(
                http, alice["headers"], device_id="ecg-guard"
            )
            device_id = created["device"]["device_id"]
            token = created["device_token"]
            clock = FakeClock()
            app.state.manager.set_clock(clock)
            server = await AsyncHttpServer().start()
            try:
                await _channel(
                    http, alice["headers"], server,
                    name="离线通道", path="/offline",
                )
                assert (await _put_settings(
                    http, alice["headers"], device_id,
                    notify_on_recover=True,
                )).status_code == 200

                dev = await TcpDevice.connect(
                    "127.0.0.1", app.state.gateway.port
                )
                await dev.hello(device_id, token, boot_id="boot-guard", tick_ms=1000)
                await dev.close()
                await wait_until(
                    lambda: app.state.manager.get(device_id).online is False,
                    message="device did not go offline",
                )
                clock.advance(6_000)
                await app.state.manager.heartbeat_tick()
                row = await wait_until(
                    lambda: (
                        app.state.store.list_events(
                            device_id=device_id, kind="offline", limit=5
                        )
                        or [None]
                    )[0],
                    message="offline guard never fired",
                )
                assert row["state"] == "on"
                assert row["source"] == "offline"
                meta = json.loads(row["meta_json"])
                assert meta["offline_s"] >= 5
                await wait_until(
                    lambda: len(_requests(server, "/offline")) == 1,
                    message="offline trigger push was not sent",
                )
                trigger = _content(_requests(server, "/offline")[0])
                assert "设备已离线超过" in trigger
                assert "请检查供电与 4G 信号" in trigger

                clock.advance(2_000)
                await app.state.manager.heartbeat_tick()
                assert (
                    len(
                        app.state.store.list_events(
                            device_id=device_id, kind="offline", limit=10
                        )
                    )
                    == 1
                )

                # Reconnect: close + recovery with the real offline duration.
                clock.advance(10_000)
                dev2 = await TcpDevice.connect(
                    "127.0.0.1", app.state.gateway.port
                )
                await dev2.hello(
                    device_id, token, boot_id="boot-guard", tick_ms=30_000
                )
                try:
                    await wait_until(
                        lambda: app.state.store.get_event(int(row["id"]))["state"]
                        == "off",
                        message="offline event did not close on reconnect",
                    )
                    await wait_until(
                        lambda: len(_requests(server, "/offline")) == 2,
                        message="offline recovery push was not sent",
                    )
                    recovery = _content(_requests(server, "/offline")[-1])
                    assert "已重新上线" in recovery
                    assert "请检查供电" not in recovery
                    assert "本次离线约" in recovery
                    assert "约 0 秒" not in recovery
                finally:
                    await dev2.close()
            finally:
                await server.stop()


async def test_offline_event_is_adopted_after_service_restart(tmp_path):
    settings = build_settings(tmp_path, devices={}, offline_guard_s=5.0)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            alice = await register_user(http, "alice", "secret123", "爱丽丝")
            created = await create_device(
                http, alice["headers"], device_id="ecg-guard-restart"
            )
            device_id = created["device"]["device_id"]
            token = created["device_token"]
            clock = FakeClock()
            app.state.manager.set_clock(clock)
            dev = await TcpDevice.connect("127.0.0.1", app.state.gateway.port)
            await dev.hello(device_id, token, boot_id="boot-restart", tick_ms=1000)
            await dev.close()
            await wait_until(
                lambda: app.state.manager.get(device_id).online is False,
                message="device did not go offline",
            )
            clock.advance(6_000)
            await app.state.manager.heartbeat_tick()
            row = await wait_until(
                lambda: (
                    app.state.store.list_events(
                        device_id=device_id, kind="offline", limit=5
                    )
                    or [None]
                )[0],
                message="offline guard never fired before restart",
            )
            event_id = int(row["id"])

    restarted = create_app(settings)
    async with restarted.router.lifespan_context(restarted):
        manager = restarted.state.manager
        store = restarted.state.store
        session = manager.get(device_id)
        assert session is not None
        assert session.dispatcher.offline_event_id == event_id
        await manager.heartbeat_tick()
        assert (
            len(store.list_events(device_id=device_id, kind="offline", limit=10))
            == 1
        ), "restored offline event was duplicated"

        dev = await TcpDevice.connect(
            "127.0.0.1", restarted.state.gateway.port
        )
        await dev.hello(device_id, token, boot_id="boot-restart", tick_ms=1000)
        try:
            await wait_until(
                lambda: store.get_event(event_id)["state"] == "off",
                message="restored offline event did not recover",
            )
        finally:
            await dev.close()


async def test_removed_rule_endpoints_are_gone(empty_client, empty_app):
    alice = await register_user(empty_client, "alice", "secret123", "爱丽丝")
    created = await create_device(
        empty_client, alice["headers"], device_id="ecg-legacy"
    )
    device_id = created["device"]["device_id"]
    for method, path in (
        ("get", "/api/alarm-presets"),
        ("get", "/api/notify-presets"),
        ("get", f"/api/devices/{device_id}/rules"),
        ("post", f"/api/devices/{device_id}/rules"),
    ):
        response = await getattr(empty_client, method)(
            path,
            headers=alice["headers"],
            **({"json": {"name": "x"}} if method == "post" else {}),
        )
        assert response.status_code == 404, (method, path, response.status_code)


async def test_reboot_resets_environment_snapshot(empty_client, empty_app):
    """A new boot must never describe the previous boot's room readings."""
    client = empty_client
    manager = empty_app.state.manager
    alice, created, _clock = await _prepare(
        client, empty_app, device_id="ecg-env-reset"
    )
    device_id = created["device"]["device_id"]
    token = created["device_token"]

    dev = await _connect(empty_app, device_id, token, boot="boot-env-a")
    try:
        await dev.send_json(
            protocol.TELEMETRY,
            {
                "temp_c": 31.5,
                "humi_pct": 71.0,
                "press_hpa": 1001.2,
                "lux": 420,
                "env_level": "warn",
                "light_state": "night",
                "press_trend": "rising",
            },
            tick_ms=2000,
        )
        await wait_until(
            lambda: manager.get(device_id).env["temp_c"] == 31.5,
            message="telemetry was not applied",
        )
    finally:
        await dev.close()
    await wait_until(
        lambda: manager.get(device_id).online is False,
        message="device did not disconnect",
    )

    dev2 = await TcpDevice.connect("127.0.0.1", empty_app.state.gateway.port)
    await dev2.hello(device_id, token, boot_id="boot-env-b", tick_ms=3000)
    try:
        session = manager.get(device_id)
        assert session.env["temp_c"] is None
        assert session.env["humi_pct"] is None
        assert session.env["press_hpa"] is None
        assert session.env["lux"] is None
        assert session.env["heat_index_c"] is None
        assert session.env["env_level"] == "comfort"
        assert session.env["light_state"] == "day"
        assert session.env["press_trend"] == "stable"
    finally:
        await dev2.close()
