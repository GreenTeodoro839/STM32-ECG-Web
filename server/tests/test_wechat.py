from __future__ import annotations

import asyncio
import contextlib
import json
import re
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

from httpx import ASGITransport, AsyncClient

from app import protocol
from app.api import create_app
from app.wechat import (
    WECHAT_CHANNEL_ID,
    WECHAT_CHANNEL_NAME,
    sanitize_subscribe_value,
)
from tests.support import (
    FakeClock,
    TcpDevice,
    build_settings,
    create_device,
    register_user,
    wait_until,
)

STABLE_TOKEN_PATH = "/cgi-bin/stable_token"
SUBSCRIBE_SEND_PATH = "/cgi-bin/message/subscribe/send"
JSCODE_PATH = "/sns/jscode2session"


class MockWeChatServer:
    """Minimal WeChat API double speaking real HTTP on loopback.

    ``jscode2session`` / ``stable_token`` / ``subscribe/send`` are routed to
    per-test handlers so a scenario can inject ``errcode`` responses and count
    exactly how many upstream calls the client made.
    """

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.jscode_handler: Callable[
            [dict[str, list[str]]], dict[str, Any]
        ] = lambda query: {
            "openid": f"oOpenId{query['js_code'][0]}",
            "unionid": None,
            "session_key": "session",
        }
        self.token_handler: Callable[
            [dict[str, Any]], dict[str, Any]
        ] = lambda body: {
            "access_token": f"token-{self.count(STABLE_TOKEN_PATH)}",
            "expires_in": 7200,
        }
        self.send_handler: Callable[
            [dict[str, list[str]], dict[str, Any]], Any
        ] = lambda query, body: {"errcode": 0, "errmsg": "ok"}
        self._server: asyncio.base_events.Server | None = None
        self.port = 0

    async def start(self) -> "MockWeChatServer":
        self._server = await asyncio.start_server(
            self._handle, host="127.0.0.1", port=0
        )
        sockets = self._server.sockets or ()
        if sockets:
            self.port = int(sockets[0].getsockname()[1])
        return self

    async def stop(self) -> None:
        if self._server is not None:
            self._server.close()
            with contextlib.suppress(Exception):
                await self._server.wait_closed()
            self._server = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def requests_for(self, path: str) -> list[dict[str, Any]]:
        return [request for request in self.requests if request["path"] == path]

    def count(self, path: str) -> int:
        return len(self.requests_for(path))

    def sends(self) -> list[dict[str, Any]]:
        return self.requests_for(SUBSCRIBE_SEND_PATH)

    async def _handle(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            request_line = await reader.readline()
            if not request_line:
                return
            parts = request_line.decode("latin-1").strip().split(" ")
            method, target = (parts + ["", ""])[0], (parts + ["", ""])[1]
            headers: dict[str, str] = {}
            while True:
                line = await reader.readline()
                if line in (b"\r\n", b"\n", b""):
                    break
                key, _, value = line.decode("latin-1").partition(":")
                headers[key.strip().lower()] = value.strip()
            length = int(headers.get("content-length") or 0)
            raw = await reader.readexactly(length) if length else b""
            split = urlsplit(target)
            query = parse_qs(split.query)
            try:
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except (ValueError, UnicodeDecodeError):
                body = {}
            self.requests.append(
                {
                    "method": method,
                    "path": split.path,
                    "query": query,
                    "body": body,
                }
            )
            if split.path == JSCODE_PATH:
                response = self.jscode_handler(query)
            elif split.path == STABLE_TOKEN_PATH:
                response = self.token_handler(body)
            elif split.path == SUBSCRIBE_SEND_PATH:
                response = self.send_handler(query, body)
            else:
                response = {"errcode": 404, "errmsg": "unknown path"}
            status = 200
            if isinstance(response, tuple):
                status, response = response
            if isinstance(response, str):
                payload = response.encode("utf-8")
            else:
                payload = json.dumps(response, ensure_ascii=False).encode("utf-8")
            writer.write(
                (
                    f"HTTP/1.1 {status} OK\r\n"
                    "Content-Type: application/json; charset=utf-8\r\n"
                    f"Content-Length: {len(payload)}\r\n"
                    "Connection: close\r\n\r\n"
                ).encode("latin-1")
                + payload
            )
            await writer.drain()
        finally:
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()


@contextlib.asynccontextmanager
async def wechat_env(tmp_path, *, configure: bool = True, **overrides: Any):
    """Run the ASGI app against a loopback mock WeChat API."""
    server = await MockWeChatServer().start()
    values: dict[str, Any] = {"wechat_api_base": server.url, "wechat_timeout_s": 3.0}
    if configure:
        values.update(
            wechat_appid="wx-test-appid",
            wechat_secret="wx-test-secret",
            wechat_subscribe_template_id="tpl-subscribe",
        )
    values.update(overrides)
    settings = build_settings(tmp_path, devices={}, **values)
    app = create_app(settings)
    try:
        async with app.router.lifespan_context(app):
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                yield client, app, server
    finally:
        await server.stop()


async def _bind(client, headers, code: str, **extra: Any):
    return await client.post(
        "/api/auth/wechat/bind", json={"code": code, **extra}, headers=headers
    )


def _wechat_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# ---------------------------------------------------------------------------
# 1. unconfigured deployment
# ---------------------------------------------------------------------------
async def test_unconfigured_deployment_disables_binding_login_and_push(tmp_path):
    async with wechat_env(tmp_path, configure=False) as (client, _app, _server):
        alice = await register_user(client, "alice", "secret123", "爱丽丝")

        status = await client.get(
            "/api/auth/wechat/status", headers=alice["headers"]
        )
        assert status.status_code == 200
        body = status.json()
        assert body["configured"] is False
        assert body["push_configured"] is False
        assert body["bound"] is False
        assert body["openid_masked"] is None
        assert body["push_enabled"] is False
        assert body["template_id"] == ""

        bind = await _bind(client, alice["headers"], "any-code")
        assert bind.status_code == 503
        login = await client.post(
            "/api/auth/wechat/login", json={"code": "any-code"}
        )
        assert login.status_code == 503
        test = await client.post(
            "/api/auth/wechat/test", json={}, headers=alice["headers"]
        )
        assert test.status_code == 503


# ---------------------------------------------------------------------------
# 2. bind / status / toggle / unbind lifecycle
# ---------------------------------------------------------------------------
async def test_bind_status_toggle_transfer_and_unbind(tmp_path):
    openids = {
        "alice-code": "oAliceOpenId0001234",
        "bob-code": "oBobOpenId00012345",
        "carol-code": "oCarolOpenId000123",
    }

    async with wechat_env(tmp_path) as (client, app, server):
        alice = await register_user(client, "alice", "secret123", "爱丽丝")
        bob = await register_user(client, "bob")
        carol = await register_user(client, "carol")
        store = app.state.store

        server.jscode_handler = lambda query: {
            "openid": openids[query["js_code"][0]],
            "unionid": "union-abc",
        }

        # An invalid wx.login code is rejected by WeChat and surfaces as 400.
        server.jscode_handler = lambda query: {
            "errcode": 40029,
            "errmsg": "invalid code",
        }
        invalid = await _bind(client, alice["headers"], "expired-code")
        assert invalid.status_code == 400
        assert "40029" in invalid.json()["detail"]

        server.jscode_handler = lambda query: {
            "openid": openids[query["js_code"][0]],
            "unionid": "union-abc",
        }
        response = await _bind(client, alice["headers"], "alice-code")
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["configured"] is True
        assert body["push_configured"] is True
        assert body["bound"] is True
        assert body["push_enabled"] is True
        assert body["openid_masked"] == "oAli***1234"
        assert body["template_id"] == "tpl-subscribe"
        # Neither the AppSecret nor the raw OpenID may leak in any response.
        assert "wx-test-secret" not in response.text
        assert openids["alice-code"] not in response.text

        request = server.requests_for(JSCODE_PATH)[-1]
        assert request["query"]["appid"] == ["wx-test-appid"]
        assert request["query"]["secret"] == ["wx-test-secret"]
        assert request["query"]["js_code"] == ["alice-code"]
        assert request["query"]["grant_type"] == ["authorization_code"]

        binding = store.get_wechat_binding_by_user(int(alice["user"]["id"]))
        assert binding is not None
        assert binding["openid"] == openids["alice-code"]
        assert binding["unionid"] == "union-abc"
        created_at = int(binding["created_at_ms"])

        # Re-binding the same account is idempotent and keeps created_at.
        again = await _bind(client, alice["headers"], "alice-code")
        assert again.status_code == 200
        assert again.json()["bound"] is True
        binding = store.get_wechat_binding_by_user(int(alice["user"]["id"]))
        assert int(binding["created_at_ms"]) == created_at

        # The same OpenID belongs to one account: conflict unless forced.
        conflict = await _bind(client, bob["headers"], "alice-code")
        assert conflict.status_code == 409
        forced = await _bind(client, bob["headers"], "alice-code", force=True)
        assert forced.status_code == 200, forced.text
        assert forced.json()["bound"] is True
        alice_status = await client.get(
            "/api/auth/wechat/status", headers=alice["headers"]
        )
        assert alice_status.json()["bound"] is False
        assert store.get_wechat_binding_by_user(int(alice["user"]["id"])) is None
        assert store.get_wechat_binding_by_user(int(bob["user"]["id"])) is not None

        assert (await client.get("/api/auth/config")).json()["wechat_configured"] is True
        # Both the mini program PUT and the original PATCH toggle the same binding.
        mobile = await client.put(
            "/api/auth/wechat/push",
            json={"push_enabled": False},
            headers=bob["headers"],
        )
        assert mobile.status_code == 200
        assert mobile.json()["push_enabled"] is False
        assert (await client.get(
            "/api/auth/wechat/status", headers=bob["headers"]
        )).json()["push_enabled"] is False
        for code, expected in [(None, 422), ("bob-code", 409), ("alice-code", 200)]:
            enabled = await client.put(
                "/api/auth/wechat/push",
                json={"push_enabled": True, "code": code},
                headers=bob["headers"],
            )
            assert enabled.status_code == expected
            assert bool(store.get_wechat_binding_by_user(int(bob["user"]["id"]))["push_enabled"]) == (expected == 200)
        toggle = await client.patch(
            "/api/auth/wechat/bind",
            json={"push_enabled": False},
            headers=bob["headers"],
        )
        assert toggle.status_code == 200
        assert toggle.json()["push_enabled"] is False
        toggle = await client.patch(
            "/api/auth/wechat/bind",
            json={"push_enabled": True},
            headers=bob["headers"],
        )
        assert toggle.status_code == 200
        assert toggle.json()["push_enabled"] is True
        unbound_toggle = await client.patch(
            "/api/auth/wechat/bind",
            json={"push_enabled": True},
            headers=carol["headers"],
        )
        assert unbound_toggle.status_code == 404

        # DELETE is clean and idempotent.
        deleted = await client.delete(
            "/api/auth/wechat/bind", headers=bob["headers"]
        )
        assert deleted.status_code == 200
        assert deleted.json() == {"ok": True, "bound": False}
        assert store.get_wechat_binding_by_user(int(bob["user"]["id"])) is None
        deleted_again = await client.delete(
            "/api/auth/wechat/bind", headers=bob["headers"]
        )
        assert deleted_again.status_code == 200
        assert deleted_again.json() == {"ok": True, "bound": False}


# ---------------------------------------------------------------------------
# 3. quick login
# ---------------------------------------------------------------------------
async def test_wechat_quick_login_issues_working_token(tmp_path):
    async with wechat_env(tmp_path) as (client, _app, _server):
        alice = await register_user(client, "alice", "secret123", "爱丽丝")
        server = _server
        server.jscode_handler = lambda query: {
            "openid": (
                "oAliceLoginOpenId777"
                if query["js_code"][0] == "alice-login-code"
                else "oStrangerOpenId888"
            ),
            "unionid": None,
        }
        bound = await _bind(client, alice["headers"], "alice-login-code")
        assert bound.status_code == 200

        unbound = await client.post(
            "/api/auth/wechat/login", json={"code": "stranger-code"}
        )
        assert unbound.status_code == 404

        login = await client.post(
            "/api/auth/wechat/login", json={"code": "alice-login-code"}
        )
        assert login.status_code == 200, login.text
        body = login.json()
        assert body["user"]["id"] == alice["user"]["id"]
        assert body["wechat"]["bound"] is True
        assert body["wechat"]["openid_masked"] == "oAli***d777"
        assert "wx-test-secret" not in login.text
        assert "oAliceLoginOpenId777" not in login.text

        headers = _wechat_headers(body["token"])
        me = await client.get("/api/auth/me", headers=headers)
        assert me.status_code == 200
        assert me.json()["user"]["username"] == "alice"
        devices = await client.get("/api/devices", headers=headers)
        assert devices.status_code == 200
        assert "devices" in devices.json()


# ---------------------------------------------------------------------------
# 4. access_token caching and automatic refresh retry
# ---------------------------------------------------------------------------
async def test_access_token_is_cached_between_pushes(tmp_path):
    async with wechat_env(tmp_path) as (client, _app, server):
        alice = await register_user(client, "alice")
        assert (
            await _bind(client, alice["headers"], "alice-code")
        ).status_code == 200

        first = await client.post(
            "/api/auth/wechat/test", json={}, headers=alice["headers"]
        )
        second = await client.post(
            "/api/auth/wechat/test", json={}, headers=alice["headers"]
        )
        assert first.status_code == 200 and first.json()["ok"] is True
        assert second.status_code == 200 and second.json()["ok"] is True
        assert server.count(STABLE_TOKEN_PATH) == 1
        assert server.count(SUBSCRIBE_SEND_PATH) == 2


async def test_invalid_token_triggers_refresh_and_single_retry(tmp_path):
    async with wechat_env(tmp_path) as (client, _app, server):
        alice = await register_user(client, "alice")
        assert (
            await _bind(client, alice["headers"], "alice-code")
        ).status_code == 200

        state = {"failed": False}

        def send_handler(query, body):
            if not state["failed"]:
                state["failed"] = True
                return {"errcode": 40001, "errmsg": "invalid credential"}
            return {"errcode": 0, "errmsg": "ok"}

        server.send_handler = send_handler
        response = await client.post(
            "/api/auth/wechat/test", json={}, headers=alice["headers"]
        )
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["ok"] is True
        assert result["errcode"] == 0
        # One failed send with token-1, one successful retry with token-2.
        assert server.count(SUBSCRIBE_SEND_PATH) == 2
        sends = server.sends()
        assert sends[0]["query"]["access_token"] == ["token-1"]
        assert sends[1]["query"]["access_token"] == ["token-2"]
        # Initial token + one refresh.
        assert server.count(STABLE_TOKEN_PATH) == 2


# ---------------------------------------------------------------------------
# 5. /api/auth/wechat/test payload sanitisation, permissions and logging
# ---------------------------------------------------------------------------
async def test_wechat_test_sanitizes_payload_and_records_result(tmp_path):
    long_bed = "一二三四五六七八九十一二三四五六七八九十甲乙"
    async with wechat_env(
        tmp_path,
        wechat_subscribe_page="pages/device/index?device=#DEVICE_ID#",
    ) as (client, app, server):
        alice = await register_user(client, "alice", "secret123", "爱丽丝")
        bob = await register_user(client, "bob")
        server.jscode_handler = lambda query: {
            "openid": f"oOpenId{query['js_code'][0].replace('-', '')}",
            "unionid": None,
        }
        device = await create_device(
            client,
            alice["headers"],
            device_id="ecg-wx-test",
            bed_name=long_bed,
        )
        assert device["device"]["device_id"] == "ecg-wx-test"
        assert (
            await _bind(client, alice["headers"], "alice-code")
        ).status_code == 200
        assert (await _bind(client, bob["headers"], "bob-code")).status_code == 200

        response = await client.post(
            "/api/auth/wechat/test",
            json={"device_id": "ecg-wx-test"},
            headers=alice["headers"],
        )
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["ok"] is True
        assert result["errcode"] == 0
        assert result["status_code"] == 200
        assert result["error"] is None

        payload = server.sends()[-1]["body"]
        assert payload["template_id"] == "tpl-subscribe"
        assert payload["miniprogram_state"] == "formal"
        assert payload["touser"] == "oOpenIdalicecode"
        assert payload["page"] == "pages/device/index?device=ecg-wx-test"
        data = payload["data"]
        assert set(data) == {"thing1", "time2", "thing3"}
        thing1 = data["thing1"]["value"]
        assert len(thing1) <= 20
        assert thing1.endswith("…")
        assert re.fullmatch(
            r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}", data["time2"]["value"]
        )
        assert data["thing3"]["value"]

        # Another account without access to the device is rejected.
        forbidden = await client.post(
            "/api/auth/wechat/test",
            json={"device_id": "ecg-wx-test"},
            headers=bob["headers"],
        )
        assert forbidden.status_code == 403

        store = app.state.store
        logs = store.list_notify_logs(int(alice["user"]["id"]), limit=10)
        assert len(logs) == 1
        assert logs[0]["channel_id"] == WECHAT_CHANNEL_ID == 0
        assert logs[0]["channel_name"] == WECHAT_CHANNEL_NAME == "微信订阅消息"
        assert logs[0]["device_id"] == "ecg-wx-test"
        assert logs[0]["rule_name"] == "微信模拟测试"
        assert logs[0]["title"] == f"【{long_bed}】模拟异常测试"
        assert bool(logs[0]["ok"]) is True

        status = (
            await client.get("/api/auth/wechat/status", headers=alice["headers"])
        ).json()
        assert status["last_push_at_ms"] is not None
        assert status["last_push_ok"] is True
        assert status["last_push_errcode"] == 0
        assert status["last_push_error"] is None

        # 43101: the user never subscribed / quota exhausted.
        server.send_handler = lambda query, body: {
            "errcode": 43101,
            "errmsg": "user refuse to accept the msg",
        }
        failed = await client.post(
            "/api/auth/wechat/test",
            json={"device_id": "ecg-wx-test"},
            headers=alice["headers"],
        )
        assert failed.status_code == 200, failed.text
        failed_body = failed.json()
        assert failed_body["ok"] is False
        assert failed_body["errcode"] == 43101
        assert "43101" in (failed_body["error"] or "")

        logs = store.list_notify_logs(int(alice["user"]["id"]), limit=10)
        assert bool(logs[0]["ok"]) is False
        assert logs[0]["channel_id"] == WECHAT_CHANNEL_ID
        assert "43101" in (logs[0]["error"] or "")
        status = (
            await client.get("/api/auth/wechat/status", headers=alice["headers"])
        ).json()
        assert status["last_push_ok"] is False
        assert status["last_push_errcode"] == 43101
        assert "43101" in (status["last_push_error"] or "")


def test_subscribe_value_sanitizers_cover_every_field_prefix():
    assert sanitize_subscribe_value("thing1", "  a\r\nb\t\tc  ") == "a b c"
    assert sanitize_subscribe_value("thing2", "") == "无"
    assert sanitize_subscribe_value("thing3", "x" * 30) == "x" * 19 + "…"
    assert sanitize_subscribe_value("phrase1", "ab异常12") == "异常"
    assert sanitize_subscribe_value("phrase2", "") == "异常"
    assert (
        sanitize_subscribe_value("phrase3", "一二三四五六七")
        == "一二三四五"
    )
    assert sanitize_subscribe_value("character_string1", "ab c中文!\x00") == "abc!"
    assert sanitize_subscribe_value("character_string2", "中文") == "none"
    assert sanitize_subscribe_value("number1", "abc-12.3+4") == "-12.3+4"
    assert sanitize_subscribe_value("number2", "中文") == "0"
    assert sanitize_subscribe_value("name1", "张" * 20) == "张" * 10
    assert sanitize_subscribe_value("name2", "a" * 30) == "a" * 20
    assert sanitize_subscribe_value("name3", "  ") == "未知"
    assert sanitize_subscribe_value("time1", "2025-01-02 03:04:05") == (
        "2025-01-02 03:04:05"
    )
    assert sanitize_subscribe_value("date2", " 2025-01-02 ") == "2025-01-02"
    assert len(sanitize_subscribe_value("other1", "x" * 100)) == 64


# ---------------------------------------------------------------------------
# 6. end-to-end: alarm rule -> WeChat fan-out with RBAC / cooldown / recovery
# ---------------------------------------------------------------------------
async def test_rule_wechat_push_respects_cooldown_recovery_and_device_rbac(tmp_path):
    async with wechat_env(tmp_path) as (client, app, server):
        server.jscode_handler = lambda query: {
            "openid": f"oOpenId{query['js_code'][0].replace('-', '')}",
            "unionid": None,
        }
        users = {}
        for name in ("alice", "bob", "charlie", "dave"):
            users[name] = await register_user(
                client, name, "secret123", name
            )

        created = await create_device(
            client,
            users["alice"]["headers"],
            device_id="ecg-wx-rules",
            bed_name="监护床",
        )
        device_id = created["device"]["device_id"]
        device_token = created["device_token"]

        for name, role in (("bob", "manager"), ("charlie", "viewer")):
            member = await client.post(
                f"/api/devices/{device_id}/members",
                json={"username": name, "role": role},
                headers=users["alice"]["headers"],
            )
            assert member.status_code == 201, member.text

        openids: dict[str, str] = {}
        for name, user in users.items():
            response = await _bind(
                client, user["headers"], f"{name}-code"
            )
            assert response.status_code == 200, response.text
            openids[name] = f"oOpenId{name}code"

        rule = await client.post(
            f"/api/devices/{device_id}/rules",
            json={
                "name": "微信推送规则",
                "severity": "high",
                "trigger_type": "event",
                "event_kinds": ["tachy"],
                "cooldown_s": 60,
                "notify_on_recover": True,
                "title_template": "【#BED_NAME#】#RULE_NAME#",
                "message_template": "#STATE# #KIND#",
                "channel_ids": [],
            },
            headers=users["alice"]["headers"],
        )
        assert rule.status_code == 201, rule.text
        assert rule.json()["channel_ids"] == []

        clock = FakeClock()
        app.state.manager.set_clock(clock)
        dev = await TcpDevice.connect("127.0.0.1", app.state.gateway.port)
        await dev.hello(device_id, device_token, boot_id="boot-wx", tick_ms=1000)
        try:
            def event(uid: str, state: str, tick: int) -> dict[str, Any]:
                return {
                    "event_uid": uid,
                    "kind": "tachy",
                    "state": state,
                    "orig_tick_ms": tick,
                    "severity": "high",
                    "title": "tachy",
                    "hr": 150,
                }

            await dev.send_json(protocol.EVENT, event("wx-evt-1", "on", 2000))
            await wait_until(
                lambda: len(server.sends()) >= 3,
                timeout=5.0,
                message="rule trigger did not reach the WeChat recipients",
            )
            await asyncio.sleep(0.1)
            sends = server.sends()
            assert len(sends) == 3
            assert {item["body"]["touser"] for item in sends} == {
                openids["alice"],
                openids["bob"],
                openids["charlie"],
            }
            assert openids["dave"] not in {
                item["body"]["touser"] for item in sends
            }

            # Inside cooldown: a second trigger pushes nothing.
            clock.advance(10_000)
            await dev.send_json(protocol.EVENT, event("wx-evt-1b", "on", 2100))
            await asyncio.sleep(0.3)
            assert len(server.sends()) == 3

            # Recovery notification goes to every authorized recipient.
            clock.advance(1_000)
            await dev.send_json(protocol.EVENT, event("wx-evt-1", "off", 2200))
            await wait_until(
                lambda: len(server.sends()) >= 6,
                timeout=5.0,
                message="rule recovery did not reach the WeChat recipients",
            )
            await asyncio.sleep(0.1)
            sends = server.sends()
            assert len(sends) == 6
            recovery = sends[3:]
            assert {item["body"]["touser"] for item in recovery} == {
                openids["alice"],
                openids["bob"],
                openids["charlie"],
            }
            assert "恢复" in recovery[0]["body"]["data"]["thing3"]["value"]

            # bob opts out and charlie loses device access.
            toggled = await client.patch(
                "/api/auth/wechat/bind",
                json={"push_enabled": False},
                headers=users["bob"]["headers"],
            )
            assert toggled.status_code == 200
            removed = await client.delete(
                f"/api/devices/{device_id}/members/"
                f"{users['charlie']['user']['id']}",
                headers=users["alice"]["headers"],
            )
            assert removed.status_code == 200

            clock.advance(61_000)
            before = len(server.sends())
            await dev.send_json(protocol.EVENT, event("wx-evt-2", "on", 2300))
            await wait_until(
                lambda: len(server.sends()) >= before + 1,
                timeout=5.0,
                message="post-cooldown trigger did not reach alice",
            )
            await asyncio.sleep(0.2)
            sends = server.sends()
            assert len(sends) == before + 1
            assert sends[-1]["body"]["touser"] == openids["alice"]

            # bob is a manager: config push and event acknowledgement work.
            config = await client.put(
                f"/api/devices/{device_id}/config",
                json={"thr_high": 130},
                headers=users["bob"]["headers"],
            )
            assert config.status_code == 200, config.text
            assert config.json()["config_shadow"]["desired"]["thr_high"] == 130

            events = app.state.store.list_events(device_id=device_id, limit=20)
            tachy = next(
                row for row in events if row["event_uid"] == "wx-evt-1"
            )
            ack = await client.post(
                f"/api/events/{tachy['id']}/ack",
                json={"note": "已处理"},
                headers=users["bob"]["headers"],
            )
            assert ack.status_code == 200, ack.text
            assert ack.json()["event"]["ack_note"] == "已处理"
        finally:
            await dev.close()
