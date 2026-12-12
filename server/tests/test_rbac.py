from __future__ import annotations

from httpx import ASGITransport, AsyncClient

from app.api import create_app
from tests.support import build_settings, create_device, register_user


async def _three_users(client):
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    bob = await register_user(client, "bob", "secret123", "鲍勃")
    carol = await register_user(client, "carol", "secret123", "卡罗尔")
    dave = await register_user(client, "dave", "secret123", "戴夫")
    return alice, bob, carol, dave


async def test_role_hierarchy_and_member_management(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    alice, bob, carol, dave = await _three_users(client)

    created = await create_device(
        client,
        alice["headers"],
        device_id="ecg-rbac",
        bed_name="客厅监护",
        patient_note="父亲",
    )
    device_id = created["device"]["device_id"]
    assert created["device"]["my_role"] == "owner"
    assert created["device"]["owner_username"] == "alice"

    # Owner shares with bob (viewer) and carol (manager).
    bob_member = await client.post(
        f"/api/devices/{device_id}/members",
        json={"username": "bob", "role": "viewer"},
        headers=alice["headers"],
    )
    assert bob_member.status_code == 201, bob_member.text
    assert bob_member.json()["role"] == "viewer"
    assert bob_member.json()["username"] == "bob"
    carol_member = await client.post(
        f"/api/devices/{device_id}/members",
        json={"username": "carol", "role": "manager"},
        headers=alice["headers"],
    )
    assert carol_member.status_code == 201
    assert carol_member.json()["role"] == "manager"

    # Duplicate membership / missing account / invalid owner role.
    assert (
        await client.post(
            f"/api/devices/{device_id}/members",
            json={"username": "bob", "role": "viewer"},
            headers=alice["headers"],
        )
    ).status_code == 409
    assert (
        await client.post(
            f"/api/devices/{device_id}/members",
            json={"username": "nobody", "role": "viewer"},
            headers=alice["headers"],
        )
    ).status_code == 404
    assert (
        await client.post(
            f"/api/devices/{device_id}/members",
            json={"username": "dave", "role": "owner"},
            headers=alice["headers"],
        )
    ).status_code == 422

    # Each role sees the device with its own my_role.
    for auth, expected in ((alice, "owner"), (bob, "viewer"), (carol, "manager")):
        listing = await client.get("/api/devices", headers=auth["headers"])
        assert listing.status_code == 200
        devices = listing.json()["devices"]
        assert len(devices) == 1
        assert devices[0]["device_id"] == device_id
        assert devices[0]["my_role"] == expected
        assert devices[0]["owner_username"] == "alice"
        compact = await client.get("/api/devices?compact=true", headers=auth["headers"])
        assert compact.json()["devices"] == [{
            "device_id": device_id, "bed_name": "客厅监护",
            "my_role": expected, "online": False,
        }]
        detail = await client.get(
            f"/api/devices/{device_id}", headers=auth["headers"]
        )
        assert detail.status_code == 200
        assert detail.json()["my_role"] == expected
        history = await client.get(
            f"/api/devices/{device_id}/history", headers=auth["headers"]
        )
        assert history.status_code == 200
        assert history.json()["mean"] is None

    # Non-member cannot see the device at all.
    compact = await client.get("/api/devices?compact=true", headers=dave["headers"])
    assert compact.json() == {"devices": []}
    assert (
        await client.get(f"/api/devices/{device_id}/history", headers=dave["headers"])
    ).status_code == 403
    assert (
        await client.get(f"/api/devices/{device_id}", headers=dave["headers"])
    ).status_code == 403
    assert (
        await client.get(
            f"/api/devices/{device_id}/vitals", headers=dave["headers"]
        )
    ).status_code == 403
    assert (
        await client.get(
            f"/api/devices/{device_id}/events", headers=dave["headers"]
        )
    ).status_code == 403
    assert (
        await client.get(
            f"/api/devices/{device_id}/config", headers=dave["headers"]
        )
    ).status_code == 403
    assert (
        await client.get(
            f"/api/devices/{device_id}/notify-settings", headers=dave["headers"]
        )
    ).status_code == 403
    assert (await client.get("/api/devices", headers=dave["headers"])).json() == {
        "devices": []
    }
    assert (await client.get("/api/events", headers=dave["headers"])).json() == []

    # viewer: read-only device operations (personal notification settings are
    # deliberately writable by every member, so they are not in this list).
    for method, path, body in (
        ("patch", f"/api/devices/{device_id}", {"bed_name": "x"}),
        ("put", f"/api/devices/{device_id}/config", {"thr_high": 140}),
        ("post", f"/api/devices/{device_id}/cmd", {"op": "beep", "params": {}}),
        (
            "post",
            f"/api/devices/{device_id}/shares",
            {"label": "viewer share"},
        ),
        (
            "post",
            f"/api/devices/{device_id}/pair",
            {"pair_code": "123456"},
        ),
        ("get", f"/api/devices/{device_id}/members", None),
        ("get", f"/api/devices/{device_id}/shares", None),
    ):
        response = (
            await getattr(client, method)(path, json=body, headers=bob["headers"])
            if body is not None
            else await getattr(client, method)(path, headers=bob["headers"])
        )
        assert response.status_code == 403, (method, path, response.text)

    # viewer can read history/config/commands.
    for path in (
        f"/api/devices/{device_id}",
        f"/api/devices/{device_id}/vitals",
        f"/api/devices/{device_id}/events",
        f"/api/devices/{device_id}/config",
        f"/api/devices/{device_id}/cmds",
        f"/api/devices/{device_id}/links",
        f"/api/devices/{device_id}/notify-settings",
        f"/api/devices/{device_id}/export.csv",
    ):
        assert (await client.get(path, headers=bob["headers"])).status_code == 200, path

    # manager: can operate the device and shares, but not members/deletion.
    assert (
        await client.patch(
            f"/api/devices/{device_id}",
            json={"bed_name": "卡罗尔改的床位"},
            headers=carol["headers"],
        )
    ).status_code == 200
    assert (
        await client.put(
            f"/api/devices/{device_id}/config",
            json={"thr_high": 140},
            headers=carol["headers"],
        )
    ).status_code == 200
    assert (
        await client.post(
            f"/api/devices/{device_id}/cmd",
            json={"op": "beep", "params": {"pattern": "short"}},
            headers=carol["headers"],
        )
    ).status_code == 200
    manager_settings = await client.put(
        f"/api/devices/{device_id}/notify-settings",
        json={
            "enabled": True,
            "event_kinds": ["tachy", "sos"],
            "cooldown_s": 60,
            "notify_on_recover": True,
        },
        headers=carol["headers"],
    )
    assert manager_settings.status_code == 200, manager_settings.text
    assert manager_settings.json()["event_kinds"] == ["tachy", "sos"]
    manager_share = await client.post(
        f"/api/devices/{device_id}/shares",
        json={"label": "经理生成", "ttl_hours": 24},
        headers=carol["headers"],
    )
    assert manager_share.status_code == 201
    assert (await client.get(
        f"/api/devices/{device_id}/members", headers=carol["headers"]
    )).status_code == 200

    for method, path, body in (
        ("post", f"/api/devices/{device_id}/members", {"username": "dave", "role": "viewer"}),
        ("patch", f"/api/devices/{device_id}/members/{bob['user']['id']}", {"role": "manager"}),
        ("delete", f"/api/devices/{device_id}/members/{bob['user']['id']}", None),
        ("delete", f"/api/devices/{device_id}", None),
        ("get", f"/api/devices/{device_id}/credentials", None),
        ("post", f"/api/devices/{device_id}/rotate-token", None),
        (
            "post",
            f"/api/devices/{device_id}/pair",
            {"pair_code": "123456"},
        ),
        (
            "patch",
            f"/api/devices/{device_id}",
            {"iotda_host": "iot.example.com"},
        ),
    ):
        response = (
            await getattr(client, method)(path, json=body, headers=carol["headers"])
            if body is not None
            else await getattr(client, method)(path, headers=carol["headers"])
        )
        assert response.status_code == 403, (method, path, response.text)

    # manager can acknowledge alarms but viewer cannot.
    event = store.insert_event(
        {
            "event_uid": "rbac-event-1",
            "device_id": device_id,
            "kind": "fall",
            "severity": "critical",
            "state": "on",
            "source": "edge",
            "t_start_ms": empty_app.state.manager.now_ms(),
        }
    )
    assert (
        await client.post(
            f"/api/events/{event['id']}/ack",
            json={"note": "viewer"},
            headers=bob["headers"],
        )
    ).status_code == 403
    manager_ack = await client.post(
        f"/api/events/{event['id']}/ack",
        json={"note": "manager"},
        headers=carol["headers"],
    )
    assert manager_ack.status_code == 200
    assert manager_ack.json()["event"]["ack_by"] == "卡罗尔"

    # owner can change roles, remove members, rotate credentials and delete.
    promoted = await client.patch(
        f"/api/devices/{device_id}/members/{bob['user']['id']}",
        json={"role": "manager"},
        headers=alice["headers"],
    )
    assert promoted.status_code == 200
    assert promoted.json()["role"] == "manager"
    assert (
        await client.patch(
            f"/api/devices/{device_id}",
            json={"bed_name": "bob promoted"},
            headers=bob["headers"],
        )
    ).status_code == 200

    removed = await client.delete(
        f"/api/devices/{device_id}/members/{carol['user']['id']}",
        headers=alice["headers"],
    )
    assert removed.status_code == 200
    assert (
        await client.get(f"/api/devices/{device_id}", headers=carol["headers"])
    ).status_code == 403

    # Owner itself cannot be removed through the member endpoint.
    assert (
        await client.delete(
            f"/api/devices/{device_id}/members/{alice['user']['id']}",
            headers=alice["headers"],
        )
    ).status_code == 403

    credentials = await client.get(
        f"/api/devices/{device_id}/credentials", headers=alice["headers"]
    )
    assert credentials.status_code == 200
    assert credentials.json()["device_token"] == created["device_token"]
    assert credentials.json()["tcp_port"] == empty_app.state.gateway.port
    rotated = await client.post(
        f"/api/devices/{device_id}/rotate-token", headers=alice["headers"]
    )
    assert rotated.status_code == 200
    assert rotated.json()["device_token"] != created["device_token"]

    # Self-leave is allowed for non-owners.
    assert (
        await client.delete(
            f"/api/devices/{device_id}/members/{bob['user']['id']}",
            headers=bob["headers"],
        )
    ).status_code == 200
    assert (
        await client.get(f"/api/devices/{device_id}", headers=bob["headers"])
    ).status_code == 403

    assert (
        await client.delete(f"/api/devices/{device_id}", headers=alice["headers"])
    ).status_code == 200
    assert (
        await client.get(f"/api/devices/{device_id}", headers=alice["headers"])
    ).status_code == 404


async def test_global_events_are_scoped_to_permitted_devices(empty_client, empty_app):
    client = empty_client
    store = empty_app.state.store
    manager = empty_app.state.manager
    alice = await register_user(client, "alice")
    bob = await register_user(client, "bob")
    await create_device(client, alice["headers"], device_id="ecg-alice")
    await create_device(client, bob["headers"], device_id="ecg-bob")
    now = manager.now_ms()
    store.insert_event(
        {
            "event_uid": "alice-event",
            "device_id": "ecg-alice",
            "kind": "tachy",
            "severity": "high",
            "state": "on",
            "source": "edge",
            "t_start_ms": now,
        }
    )
    store.insert_event(
        {
            "event_uid": "bob-event",
            "device_id": "ecg-bob",
            "kind": "sos",
            "severity": "critical",
            "state": "on",
            "source": "edge",
            "t_start_ms": now,
        }
    )

    alice_events = await client.get("/api/events", headers=alice["headers"])
    bob_events = await client.get("/api/events", headers=bob["headers"])
    assert [item["event_uid"] for item in alice_events.json()] == ["alice-event"]
    assert [item["event_uid"] for item in bob_events.json()] == ["bob-event"]
    assert (
        await client.get(
            "/api/events", params={"device": "ecg-bob"}, headers=alice["headers"]
        )
    ).status_code == 403
    assert (
        await client.get("/api/events/2/replay", headers=alice["headers"])
    ).status_code == 403


async def test_devices_members_notify_settings_and_shares_survive_restart(tmp_path):
    settings = build_settings(tmp_path, devices={})
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            alice = await register_user(http, "alice", "secret123", "爱丽丝")
            bob = await register_user(http, "bob")
            created = await create_device(
                http, alice["headers"], device_id="ecg-restart"
            )
            device_id = created["device"]["device_id"]
            assert (
                await http.post(
                    f"/api/devices/{device_id}/members",
                    json={"username": "bob", "role": "viewer"},
                    headers=alice["headers"],
                )
            ).status_code == 201
            assert (
                await http.put(
                    f"/api/devices/{device_id}/notify-settings",
                    json={
                        "enabled": True,
                        "event_kinds": ["tachy", "offline"],
                        "cooldown_s": 300,
                        "notify_on_recover": True,
                    },
                    headers=alice["headers"],
                )
            ).status_code == 200
            share = await http.post(
                f"/api/devices/{device_id}/shares",
                json={"label": "持久化分享", "ttl_hours": 24},
                headers=alice["headers"],
            )
            assert share.status_code == 201
            share_token = share.json()["token"]

    restarted = create_app(settings)
    async with restarted.router.lifespan_context(restarted):
        async with AsyncClient(
            transport=ASGITransport(app=restarted), base_url="http://test"
        ) as http:
            bob_detail = await http.get(
                f"/api/devices/{device_id}", headers=bob["headers"]
            )
            assert bob_detail.status_code == 200, bob_detail.text
            assert bob_detail.json()["my_role"] == "viewer"
            assert bob_detail.json()["owner_username"] == "alice"
            alice_settings = await http.get(
                f"/api/devices/{device_id}/notify-settings", headers=alice["headers"]
            )
            assert alice_settings.json()["event_kinds"] == ["tachy", "offline"]
            assert alice_settings.json()["notify_on_recover"] is True
            public = await http.get(f"/api/share/{share_token}")
            assert public.status_code == 200
            assert public.json()["share"]["label"] == "持久化分享"


async def test_bootstrap_admin_account_has_no_implicit_devices(tmp_path):
    app = create_app(
        build_settings(
            tmp_path,
            devices={},
            admin_user="admin",
            admin_pass="admin123",
        )
    )
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            login = await http.post(
                "/api/auth/login",
                json={"username": "admin", "password": "admin123"},
            )
            assert login.status_code == 200
            assert login.json()["user"]["is_admin"] is True
            admin_headers = {
                "Authorization": f"Bearer {login.json()['token']}"
            }
            # The bootstrap admin account owns no device and gets no implicit
            # owner role on devices created by other accounts.
            assert (
                await http.get("/api/devices", headers=admin_headers)
            ).json() == {"devices": []}

            alice = await register_user(http, "alice", "secret123", "爱丽丝")
            created = await create_device(
                http, alice["headers"], device_id="ecg-admin-test"
            )
            assert created["device"]["my_role"] == "owner"
            assert (
                await http.get("/api/devices", headers=admin_headers)
            ).json() == {"devices": []}
            assert (
                await http.get(
                    "/api/devices/ecg-admin-test", headers=admin_headers
                )
            ).status_code == 403

            # The admin can add and own its own device through the normal flow.
            own = await create_device(
                http, admin_headers, device_id="ecg-admin-own"
            )
            assert own["device"]["my_role"] == "owner"
            admin_devices = await http.get(
                "/api/devices", headers=admin_headers
            )
            assert [item["device_id"] for item in admin_devices.json()["devices"]] == [
                "ecg-admin-own"
            ]
