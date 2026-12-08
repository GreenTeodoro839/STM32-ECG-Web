from __future__ import annotations

import json
from urllib.parse import parse_qs, urlsplit

from httpx import ASGITransport, AsyncClient

from app.api import create_app
from app.notifier import (
    NOTIFY_PRESETS,
    NOTIFY_TOKENS,
    build_test_context,
    render_body,
    render_headers,
    render_url,
)
from tests.support import AsyncHttpServer, build_settings, create_device, register_user


def test_context_aware_placeholder_rendering():
    values = {
        "#TITLE#": 'A&B "quoted"\nsecond line',
        "#MESSAGE#": "path/with spaces",
        "#DEVICE_ID#": "ecg-01",
    }
    url = render_url(
        "https://example.com/hook?title=#TITLE#&message=#MESSAGE#", values
    )
    assert "%26" in url and "%22" in url and "%0A" in url
    assert "%2F" in url and "%20" in url

    json_body = render_body(
        '{"title":"#TITLE#","message":"#MESSAGE#"}', values, "json"
    )
    parsed = json.loads(json_body)
    assert parsed["title"] == values["#TITLE#"]
    assert parsed["message"] == values["#MESSAGE#"]

    form_body = render_body("title=#TITLE#&message=#MESSAGE#", values, "form")
    assert form_body == (
        'title=A&B "quoted"\nsecond line&message=path/with spaces'
    )
    text_body = render_body("#TITLE#", values, "text")
    assert text_body == values["#TITLE#"]

    headers = render_headers(
        {"X-Title": "#TITLE#", "X-Device": "#DEVICE_ID#"}, values
    )
    assert "\n" not in headers["X-Title"] and "\r" not in headers["X-Title"]
    assert headers["X-Device"] == "ecg-01"

    # Preset catalogue itself is complete.
    assert {item["preset_key"] for item in NOTIFY_PRESETS} == {
        "bark",
        "wecom",
        "feishu",
        "dingtalk",
        "telegram",
        "pushplus",
        "webhook",
    }
    tags = {item["tag"] for item in NOTIFY_TOKENS}
    assert {
        "#TITLE#",
        "#MESSAGE#",
        "#BED_NAME#",
        "#DEVICE_ID#",
        "#PATIENT_NOTE#",
        "#RULE_NAME#",
        "#SEVERITY#",
        "#KIND#",
        "#STATE#",
        "#TIME#",
        "#TIMESTAMP#",
        "#HR#",
        "#RR#",
        "#SQI#",
        "#POSTURE#",
        "#MOTION#",
        "#TEMP#",
        "#HUMI#",
        "#PRESSURE#",
        "#LUX#",
        "#ENV_LEVEL#",
        "#LIGHT_STATE#",
        "#RHYTHM_CODE#",
        "#OFFLINE_S#",
    } == tags


async def test_notify_presets_and_channel_crud_permissions(empty_client, empty_app):
    client = empty_client
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    bob = await register_user(client, "bob")

    presets = await client.get("/api/notify-presets", headers=alice["headers"])
    assert presets.status_code == 200
    body = presets.json()
    assert len(body["presets"]) == 7
    assert len(body["placeholders"]) == 24
    assert body["tokens"] == body["placeholders"]
    by_key = {item["preset_key"]: item for item in body["presets"]}
    assert by_key["bark"]["request_method"] == "GET"
    assert by_key["wecom"]["request_method"] == "POST"
    assert by_key["telegram"]["request_type"] == "json"

    invalid = await client.post(
        "/api/notify-channels",
        json={"name": "bad", "url": "ftp://example.com/hook"},
        headers=alice["headers"],
    )
    assert invalid.status_code == 422

    created = await client.post(
        "/api/notify-channels",
        json={
            "name": "家人 Bark",
            "preset_key": "bark",
            "enabled": True,
            "url": "https://api.day.app/KEY/#TITLE#/#MESSAGE#",
            "request_method": "GET",
            "request_type": "json",
            "request_headers": {"X-Source": "ECG"},
            "request_body": "",
            "verify_tls": True,
        },
        headers=alice["headers"],
    )
    assert created.status_code == 201, created.text
    channel = created.json()
    channel_id = channel["id"]
    assert channel["owner_user_id"] == alice["user"]["id"]
    assert channel["request_headers"] == {"X-Source": "ECG"}

    assert (
        await client.get("/api/notify-channels", headers=bob["headers"])
    ).json() == {"channels": []}
    for method, path, body in (
        (
            "put",
            f"/api/notify-channels/{channel_id}",
            {
                "name": "hijack",
                "url": "http://127.0.0.1:1/hook",
                "request_method": "POST",
            },
        ),
        ("delete", f"/api/notify-channels/{channel_id}", None),
        ("post", f"/api/notify-channels/{channel_id}/test", {}),
    ):
        response = (
            await getattr(client, method)(path, json=body, headers=bob["headers"])
            if body is not None
            else await getattr(client, method)(path, headers=bob["headers"])
        )
        assert response.status_code == 403, (method, path, response.text)

    updated = await client.put(
        f"/api/notify-channels/{channel_id}",
        json={
            "name": "家人 Bark 2",
            "preset_key": "bark",
            "enabled": False,
            "url": "https://api.day.app/KEY2/#TITLE#",
            "request_method": "GET",
            "request_type": "json",
            "request_headers": {},
            "request_body": "",
            "verify_tls": False,
        },
        headers=alice["headers"],
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "家人 Bark 2"
    assert updated.json()["enabled"] is False

    # Deleting a channel removes it from rule channel_ids.
    device = await create_device(
        client, alice["headers"], device_id="ecg-notify-crud"
    )
    rule = await client.post(
        "/api/devices/ecg-notify-crud/rules",
        json={
            "name": "绑定通道规则",
            "trigger_type": "event",
            "event_kinds": ["tachy", "brady"],
            "channel_ids": [channel_id],
        },
        headers=alice["headers"],
    )
    assert rule.status_code == 201, rule.text
    assert rule.json()["channel_ids"] == [channel_id]
    deleted = await client.delete(
        f"/api/notify-channels/{channel_id}", headers=alice["headers"]
    )
    assert deleted.status_code == 200
    rules = await client.get(
        f"/api/devices/{device['device']['device_id']}/rules",
        headers=alice["headers"],
    )
    assert rules.json()["rules"][0]["channel_ids"] == []


async def test_get_webhook_real_request_test_endpoint_and_logs(empty_client, empty_app):
    client = empty_client
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    server = await AsyncHttpServer().start()
    try:
        created = await client.post(
            "/api/notify-channels",
            json={
                "name": "GET 通道",
                "url": f"{server.url}/hook?title=#TITLE#&message=#MESSAGE#",
                "request_method": "GET",
                "request_type": "json",
            },
            headers=alice["headers"],
        )
        assert created.status_code == 201
        channel_id = created.json()["id"]

        result = await client.post(
            f"/api/notify-channels/{channel_id}/test",
            json={},
            headers=alice["headers"],
        )
        assert result.status_code == 200, result.text
        payload = result.json()
        assert payload["ok"] is True
        assert payload["status_code"] == 200
        assert payload["latency_ms"] >= 0
        assert payload["error"] is None
        assert "ok" in (payload["response_preview"] or "")

        request = server.last()
        assert request["method"] == "GET"
        query = parse_qs(urlsplit(request["path"]).query)
        context = build_test_context()
        assert query["title"][0] == context["#TITLE#"]
        assert query["message"][0] == context["#MESSAGE#"]

        logs = await client.get("/api/notify-logs", headers=alice["headers"])
        assert logs.status_code == 200
        items = logs.json()["logs"]
        assert len(items) == 1
        assert items[0]["channel_id"] == channel_id
        assert items[0]["channel_name"] == "GET 通道"
        assert items[0]["ok"] is True
        assert items[0]["status_code"] == 200
        assert items[0]["title"] == context["#TITLE#"]
        assert items[0]["created_at_ms"] > 1_700_000_000_000

        filtered = await client.get(
            "/api/notify-logs",
            params={"channel_id": channel_id + 1},
            headers=alice["headers"],
        )
        assert filtered.json() == {"logs": []}
    finally:
        await server.stop()


async def test_post_json_webhook_escapes_quotes_and_newlines(empty_client, empty_app):
    client = empty_client
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    server = await AsyncHttpServer().start()
    try:
        request_body = json.dumps(
            {
                "title": "#TITLE#",
                "message": "#MESSAGE#",
                "device_id": "#DEVICE_ID#",
                "note": "line1\nline2",
            },
            ensure_ascii=False,
        )
        created = await client.post(
            "/api/notify-channels",
            json={
                "name": "POST JSON",
                "url": f"{server.url}/hook",
                "request_method": "POST",
                "request_type": "json",
                "request_headers": {"X-Device": "#DEVICE_ID#"},
                "request_body": request_body,
                "verify_tls": True,
            },
            headers=alice["headers"],
        )
        assert created.status_code == 201, created.text
        channel = created.json()
        title = 'A&B "quoted"\nsecond line'
        message = "胸闷/心悸：请立即查看\r\n备注"
        context = build_test_context(
            device_id="ecg-json", bed_name="客厅", patient_note="父亲"
        )
        context["#TITLE#"] = title
        context["#MESSAGE#"] = message
        result = await empty_app.state.notifier.test_channel(
            empty_app.state.store.get_channel(channel["id"]),
            context,
            device_id="ecg-json",
        )
        assert result["ok"] is True, result
        request = server.last()
        assert request["method"] == "POST"
        assert "application/json" in request["headers"]["content-type"]
        assert request["headers"]["x-device"] == "ecg-json"
        payload = json.loads(request["body"].decode("utf-8"))
        assert payload["title"] == title
        assert payload["message"] == message
        assert payload["device_id"] == "ecg-json"
        assert payload["note"] == "line1\nline2"

        logs = (
            await client.get(
                "/api/notify-logs",
                params={"device_id": "ecg-json"},
                headers=alice["headers"],
            )
        ).json()["logs"]
        assert len(logs) == 1
        assert logs[0]["title"] == title
        assert logs[0]["ok"] is True
    finally:
        await server.stop()


async def test_form_channel_and_failed_status_logged(empty_client):
    client = empty_client
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    server = await AsyncHttpServer(status=500, response_body='{"error":"boom"}').start()
    try:
        created = await client.post(
            "/api/notify-channels",
            json={
                "name": "FORM 通道",
                "url": f"{server.url}/hook",
                "request_method": "POST",
                "request_type": "form",
                "request_body": "title=#TITLE#&message=#MESSAGE#",
            },
            headers=alice["headers"],
        )
        assert created.status_code == 201
        result = await client.post(
            f"/api/notify-channels/{created.json()['id']}/test",
            json={},
            headers=alice["headers"],
        )
        assert result.status_code == 200
        payload = result.json()
        assert payload["ok"] is False
        assert payload["status_code"] == 500
        assert "boom" in payload["response_preview"]

        request = server.last()
        assert "application/x-www-form-urlencoded" in request["headers"][
            "content-type"
        ]
        raw = request["body"].decode("utf-8")
        context = build_test_context()
        assert context["#TITLE#"] in raw
        assert context["#MESSAGE#"] in raw

        logs = (
            await client.get("/api/notify-logs", headers=alice["headers"])
        ).json()["logs"]
        assert logs[0]["ok"] is False
        assert logs[0]["status_code"] == 500
    finally:
        await server.stop()


async def test_channel_test_uses_real_device_name(empty_client):
    client = empty_client
    alice = await register_user(client, "alice")
    bob = await register_user(client, "bob")
    device = await create_device(
        client,
        alice["headers"],
        device_id="ecg-real-name",
        bed_name="主卧监护",
        patient_note="母亲",
    )
    server = await AsyncHttpServer().start()
    try:
        created = await client.post(
            "/api/notify-channels",
            json={
                "name": "真实设备测试",
                "url": (
                    f"{server.url}/hook?bed=#BED_NAME#&patient=#PATIENT_NOTE#"
                    "&device=#DEVICE_ID#&hr=#HR#"
                ),
                "request_method": "GET",
                "request_type": "json",
            },
            headers=alice["headers"],
        )
        assert created.status_code == 201
        result = await client.post(
            f"/api/notify-channels/{created.json()['id']}/test",
            json={"device_id": device["device"]["device_id"]},
            headers=alice["headers"],
        )
        assert result.status_code == 200
        assert result.json()["ok"] is True
        query = parse_qs(urlsplit(server.last()["path"]).query)
        assert query["bed"][0] == "主卧监护"
        assert query["patient"][0] == "母亲"
        assert query["device"][0] == "ecg-real-name"
        assert query["hr"][0] == "0"

        forbidden = await client.post(
            f"/api/notify-channels/{created.json()['id']}/test",
            json={"device_id": "ecg-real-name"},
            headers=bob["headers"],
        )
        assert forbidden.status_code == 403
    finally:
        await server.stop()


async def test_private_webhook_target_is_blocked_when_disabled(tmp_path):
    app = create_app(
        build_settings(tmp_path, devices={}, webhook_allow_private=False)
    )
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            alice = await register_user(http, "alice", "secret123", "爱丽丝")
            created = await http.post(
                "/api/notify-channels",
                json={
                    "name": "本地私网",
                    "url": "http://127.0.0.1:9/hook?title=#TITLE#",
                    "request_method": "GET",
                },
                headers=alice["headers"],
            )
            assert created.status_code == 201
            result = await http.post(
                f"/api/notify-channels/{created.json()['id']}/test",
                json={},
                headers=alice["headers"],
            )
            assert result.status_code == 200
            payload = result.json()
            assert payload["ok"] is False
            assert payload["status_code"] is None
            assert "私网" in (payload["error"] or "")

            logs = (
                await http.get("/api/notify-logs", headers=alice["headers"])
            ).json()["logs"]
            assert logs[0]["ok"] is False
            assert "私网" in (logs[0]["error"] or "")
