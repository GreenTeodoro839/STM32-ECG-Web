from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import hmac
import json
import re
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

from httpx import ASGITransport, AsyncClient

from app.api import create_app
from app.notifier import (
    Notifier,
    _serverchan_url,
    compose_notification,
    format_duration,
)
from tests.support import build_settings, create_device, register_user

FIXED_NOW = 1_800_000_000_000
EVENT_MS = FIXED_NOW - 3_600_000


def _compose(**overrides: Any) -> dict[str, Any]:
    values: dict[str, Any] = {
        "device_id": "ecg-01",
        "bed_name": "01床",
        "patient_note": "父亲",
        "kind": "tachy",
        "severity": "high",
        "t_start_ms": EVENT_MS,
        "hr_trigger": 150,
        "meta": {"thr_high": 120},
        "vitals": {"hr": 150, "sqi": 96},
        "imu": {"posture": "sitting"},
        "env": {"temp_c": 24.6, "humi_pct": 52.0, "press_hpa": 1013.2},
        "state": "trigger",
        "now_ms": FIXED_NOW,
    }
    values.update(overrides)
    return compose_notification(**values)


FORBIDDEN_RAW_CODES = ("comfort", "critical", "warn", "high", "info", "day", "dim", "night")


def _assert_clean(message: str) -> None:
    for raw in FORBIDDEN_RAW_CODES:
        assert raw not in message, (raw, message)
    assert re.search(r"(?<!\d)0 bpm", message) is None, message
    assert "（患者 ）" not in message


def test_sos_composition_uses_note_hr_and_posture():
    message = _compose(kind="sos", severity="critical", hr_trigger=95)
    assert message["title"] == "【01床】SOS 紧急呼叫"
    assert "患者备注：父亲" in message["message"]
    assert "心率 95 bpm" in message["message"]
    assert "姿态：静坐" in message["message"]
    assert message["message"].endswith("患者触发紧急求助，请立即确认安全")
    assert message["summary"] == "患者父亲 · 心率95 · 立即查看"
    assert len(message["summary"]) <= 20
    assert message["feishu_card"]["header"]["template"] == "red"
    _assert_clean(message["message"])
    _assert_clean(message["summary"])


def test_empty_note_and_missing_hr_are_omitted_not_blank():
    message = _compose(
        kind="sos",
        patient_note="",
        hr_trigger=None,
        vitals={},
        imu={},
    )
    assert "患者备注" not in message["message"]
    assert "bpm" not in message["message"]
    assert message["summary"] == "紧急呼叫 · 立即查看"
    _assert_clean(message["message"])
    _assert_clean(message["summary"])

    tachy = _compose(kind="tachy", hr_trigger=None, vitals={}, imu={})
    assert "bpm" not in tachy["message"]
    assert "0 bpm" not in tachy["message"]
    assert tachy["title"] == "【01床】心动过速"
    assert tachy["summary"].startswith("心动过速")
    _assert_clean(tachy["message"])


def test_fall_reports_impact_and_keeps_summary_short():
    message = _compose(
        kind="fall",
        severity="critical",
        meta={"impact_g": 2.8},
        hr_trigger=88,
        imu={"posture": "fallen"},
    )
    assert message["title"] == "【01床】跌倒告警"
    assert "冲击强度 2.8 g" in message["message"]
    assert "姿态：疑似跌倒" in message["message"]
    assert message["message"].endswith("请立即确认患者安全")
    assert message["summary"].startswith("跌倒2.8g")
    assert "立即查看" in message["summary"]
    assert len(message["summary"]) <= 20
    _assert_clean(message["message"])


def test_heart_rhythm_messages_use_event_trigger_time_and_thresholds():
    message = _compose(kind="tachy", severity="high")
    assert "上限 120" in message["message"]
    assert "信号质量 96%" in message["message"]
    assert message["title"] == "【01床】心动过速（150 bpm）"
    assert message["summary"] == "心率150bpm · 静坐"
    assert len(message["summary"]) <= 20
    from datetime import datetime

    expected = datetime.fromtimestamp(EVENT_MS / 1000).strftime("%Y-%m-%d %H:%M:%S")
    assert message["time"] == expected
    assert expected in message["message"]

    brady = _compose(kind="brady", meta={"thr_low": 50}, hr_trigger=40)
    assert "下限 50" in brady["message"]
    assert brady["title"] == "【01床】心动过缓（40 bpm）"
    _assert_clean(brady["message"])


def test_ai_pvc_notification_is_distinct_from_rr_screening():
    ai_meta = {
        "source": "ai",
        "ai_model": "ecg_beat_1dcnn_int8",
        "ai_class": "V",
        "confidence": 0.87,
        "infer_ms": 12.4,
        "rr_prev_ms": 520,
        "rr_next_ms": 980,
        "ectopic_beats": 3,
        "window_beats": 30,
    }
    message = _compose(kind="arrhythmia", severity="warn", meta=ai_meta, hr_trigger=88)
    assert message["title"] == "【01床】频发室性早搏（AI 判定，88 bpm）"
    assert "端侧 AI 判定频发室性早搏（近 30 拍中 3 拍，置信度 87%）" in message["message"]
    assert message["summary"].startswith("室性早搏（AI）")
    assert len(message["summary"]) <= 20
    assert message["context"]["event_title"] == "频发室性早搏（AI）"
    assert message["context"]["event_phrase"] == "室性早搏"
    assert message["context"]["kind_label"] == "室性早搏（AI）"
    assert message["context"]["#KIND#"] == "室性早搏（AI）"
    _assert_clean(message["message"])
    _assert_clean(message["summary"])

    recover = _compose(
        kind="arrhythmia",
        state="recover",
        meta=ai_meta,
        hr_trigger=88,
        vitals={"hr": 88},
        t_end_ms=EVENT_MS + 60_000,
    )
    assert recover["title"] == "【01床】室性早搏（AI）已恢复"
    assert "室性早搏报警已解除" in recover["message"]
    assert recover["summary"] == "室性早搏（AI）已恢复"

    generic = _compose(
        kind="arrhythmia",
        meta={"rr_prev_ms": 800, "rr_curr_ms": 560, "delta_pct": 30.0},
        hr_trigger=88,
    )
    assert generic["title"] == "【01床】心律不齐（88 bpm）"
    assert generic["context"]["event_title"] == "心律不齐"
    assert generic["context"]["event_phrase"] == "心律不齐"
    _assert_clean(generic["message"])


def test_lead_off_message_stays_focused_on_electrodes():
    message = _compose(kind="lead_off", severity="warn", hr_trigger=None, vitals={})
    assert message["title"] == "【01床】导联脱落"
    assert "电极接触中断" in message["message"]
    assert "请检查贴片" in message["message"]
    assert "室温" not in message["message"]
    assert "湿度" not in message["message"]
    assert message["summary"] == "电极信号中断 · 请检查贴片"
    _assert_clean(message["message"])


def test_symptom_message_uses_recorded_note():
    message = _compose(
        kind="symptom",
        severity="info",
        meta={"note": "胸闷/心悸"},
        hr_trigger=76,
    )
    assert message["title"] == "【01床】患者症状打标"
    assert "患者记录：胸闷/心悸" in message["message"]
    assert "心率 76 bpm" in message["message"]
    assert message["summary"] == "胸闷/心悸 · 心率76bpm"
    assert len(message["summary"]) <= 20

    fallback = _compose(
        kind="symptom",
        meta={},
        hr_trigger=None,
        vitals={},
        imu={},
        patient_note="",
    )
    assert fallback["summary"] == "患者标记不适 · 请关注"


def test_env_messages_only_include_available_readings_and_chinese_level():
    hot = _compose(
        kind="env_temp",
        severity="warn",
        hr_trigger=None,
        env={"temp_c": 34.2, "humi_pct": 62, "press_hpa": None, "env_level": "warn"},
    )
    assert hot["title"] == "【01床】环境温度异常（34.2°C）"
    assert "室温 34.2°C" in hot["message"]
    assert "湿度 62%" in hot["message"]
    assert "气压" not in hot["message"]
    assert "环境评级：预警" in hot["message"]
    assert hot["summary"] == "室温34.2℃ · 湿度62%"
    _assert_clean(hot["message"])

    pressure = _compose(
        kind="env_pressure",
        severity="info",
        hr_trigger=None,
        env={"temp_c": None, "humi_pct": None, "press_hpa": 1002.4, "env_level": "danger"},
        meta={"delta_1h_hpa": -8.2},
    )
    assert pressure["title"] == "【01床】气压骤变预警（1002.4 hPa）"
    assert "气压 1002.4 hPa" in pressure["message"]
    assert "1 小时变化 -8.2 hPa" in pressure["message"]
    assert "环境评级：异常" in pressure["message"]
    assert "室温" not in pressure["message"]
    _assert_clean(pressure["message"])


def test_offline_message_and_recovery_have_independent_wording():
    trigger = _compose(
        kind="offline",
        severity="warn",
        t_start_ms=EVENT_MS,
        offline_s=135,
        hr_trigger=None,
        vitals={},
        imu={},
        env={},
    )
    assert trigger["title"] == "【01床】设备离线"
    assert "设备已离线超过 2 分 15 秒" in trigger["message"]
    assert "请检查供电与 4G 信号" in trigger["message"]
    assert trigger["summary"] == "设备断连超2分15秒 · 检查供电"
    assert len(trigger["summary"]) <= 20
    _assert_clean(trigger["message"])

    recovery = _compose(
        kind="offline",
        state="recover",
        severity="warn",
        t_start_ms=EVENT_MS,
        t_end_ms=EVENT_MS + 135_000,
        offline_s=135,
        hr_trigger=None,
        vitals={},
        imu={},
        env={},
    )
    assert recovery["title"] == "【01床】设备已恢复在线"
    assert "已重新上线（本次离线约 2 分 15 秒）" in recovery["message"]
    assert "请检查供电" not in recovery["message"]
    assert recovery["summary"] == "设备已恢复在线"
    assert recovery["feishu_card"]["header"]["template"] == "green"


def test_other_recovery_messages_report_current_state_only():
    tachy = _compose(
        kind="tachy",
        state="recover",
        t_end_ms=EVENT_MS + 60_000,
        hr_trigger=88,
        vitals={"hr": 88},
    )
    assert tachy["title"] == "【01床】心动过速已恢复"
    assert "心率已回落至 88 bpm" in tachy["message"]
    assert tachy["summary"] == "心动过速已恢复"

    lead = _compose(
        kind="lead_off",
        state="recover",
        t_end_ms=EVENT_MS + 60_000,
        hr_trigger=None,
        vitals={},
    )
    assert "电极信号已恢复" in lead["message"]


def test_test_message_is_fixed_and_green():
    message = _compose(kind="test", state="test", severity="info")
    assert message["title"] == "【01床】通知测试"
    assert message["message"] == (
        "这是一条来自心迹心电监护系统的测试通知，"
        "收到即表示当前推送方式已连通。"
    )
    assert message["summary"] == "推送通道连接正常"
    assert message["feishu_card"]["header"]["template"] == "green"
    assert "comment" in message["wecom_markdown"]


def test_summary_is_dynamically_clipped_and_duration_formatting():
    long_note = "患者" * 20
    message = _compose(kind="sos", patient_note=long_note, hr_trigger=95)
    assert len(message["summary"]) <= 20
    assert message["summary"].endswith("立即查看")
    assert format_duration(45) == "45 秒"
    assert format_duration(60) == "1 分钟"
    assert format_duration(135) == "2 分 15 秒"
    assert format_duration(None) == "0 秒"


def test_serverchan_target_resolution():
    assert _serverchan_url("SCT123456Tabcdef") == (
        "https://sctapi.ftqq.com/SCT123456Tabcdef.send"
    )
    assert _serverchan_url("sctp99tABCDEFG") == (
        "https://99.push.ft07.com/send/sctp99tABCDEFG.send"
    )
    assert _serverchan_url("https://example.com/custom/send") == (
        "https://example.com/custom/send"
    )


# ---------------------------------------------------------------------------
# loopback push server
# ---------------------------------------------------------------------------
class PushServer:
    """Loopback HTTP receiver with a per-test response handler."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.handler: Callable[
            [str, str, dict[str, str], dict[str, Any]], Any
        ] = lambda method, path, headers, body: (200, {"code": 0, "errcode": 0})
        self._server: asyncio.base_events.Server | None = None
        self.port = 0

    async def start(self) -> "PushServer":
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

    async def _handle(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            request_line = await reader.readline()
            if not request_line:
                return
            parts = request_line.decode("latin-1").strip().split(" ")
            method, target = parts[0], parts[1]
            headers: dict[str, str] = {}
            while True:
                line = await reader.readline()
                if line in (b"\r\n", b"\n", b""):
                    break
                key, _, value = line.decode("latin-1").partition(":")
                headers[key.strip().lower()] = value.strip()
            length = int(headers.get("content-length") or 0)
            raw = await reader.readexactly(length) if length else b""
            try:
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except (ValueError, UnicodeDecodeError):
                body = {}
            self.requests.append(
                {
                    "method": method,
                    "path": target,
                    "headers": headers,
                    "body": body,
                }
            )
            response = self.handler(method, target, headers, body)
            status = 200
            if isinstance(response, tuple):
                status, response = response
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


async def _channel(app, provider: str, target: str, *, secret: str = "", scope: str = "all"):
    return app.state.store.create_channel(
        1,
        {
            "provider": provider,
            "name": f"{provider} 通道",
            "target": target,
            "secret": secret,
            "scope": scope,
            "enabled": True,
        },
    )


async def _send(app, channel, message):
    return await app.state.notifier.send_notification(
        channel, message, device_id="ecg-01"
    )


async def test_four_providers_real_loopback_requests(empty_app):
    server = await PushServer().start()
    try:
        message = _compose(kind="tachy", severity="high")
        notifier: Notifier = empty_app.state.notifier

        # Server酱
        channel = await _channel(empty_app, "serverchan", server.url)
        result = await _send(empty_app, channel, message)
        assert result["ok"] is True, result
        request = server.requests[-1]
        assert request["method"] == "POST"
        assert request["body"]["title"] == message["title"]
        assert message["message"] in request["body"]["desp"]

        # WeCom
        channel = await _channel(empty_app, "wecom", server.url)
        result = await _send(empty_app, channel, message)
        assert result["ok"] is True, result
        request = server.requests[-1]
        assert request["body"]["msgtype"] == "markdown"
        assert request["body"]["markdown"]["content"].startswith(
            '<font color="warning">'
        )
        assert message["message"] in request["body"]["markdown"]["content"]

        # DingTalk (signed)
        channel = await _channel(
            empty_app, "dingtalk", server.url + "/robot/send?access_token=x",
            secret="ding-secret",
        )
        result = await _send(empty_app, channel, message)
        assert result["ok"] is True, result
        request = server.requests[-1]
        query = parse_qs(urlsplit(request["path"]).query)
        timestamp = query["timestamp"][0]
        expected = base64.b64encode(
            hmac.new(
                b"ding-secret",
                f"{timestamp}\nding-secret".encode(),
                hashlib.sha256,
            ).digest()
        ).decode()
        assert query["sign"][0] == expected
        assert query["access_token"] == ["x"]
        assert request["body"]["markdown"]["title"] == f"心迹监护 · {message['title']}"

        # Feishu (signed interactive card)
        channel = await _channel(
            empty_app, "feishu", server.url + "/open-apis/bot/v2/hook/t",
            secret="feishu-secret",
        )
        result = await _send(empty_app, channel, message)
        assert result["ok"] is True, result
        request = server.requests[-1]
        assert request["body"]["msg_type"] == "interactive"
        assert request["body"]["card"]["header"]["template"] == "red"
        timestamp = request["body"]["timestamp"]
        expected = base64.b64encode(
            hmac.new(
                f"{timestamp}\nfeishu-secret".encode(),
                b"",
                hashlib.sha256,
            ).digest()
        ).decode()
        assert request["body"]["sign"] == expected

        # One long-lived client was reused for every provider.
        assert notifier._http is not None

        logs = empty_app.state.store.list_notify_logs(1, limit=10)
        assert len(logs) == 4
        assert {row["provider"] for row in logs} == {
            "serverchan",
            "wecom",
            "dingtalk",
            "feishu",
        }
        for row in logs:
            assert row["event_kind"] == "tachy"
            assert row["state"] == "trigger"
            assert row["message_preview"] == message["summary"]
            assert "ding-secret" not in (row["response_preview"] or "")
    finally:
        await server.stop()


async def test_http_200_business_failure_is_detected(empty_app):
    server = await PushServer().start()
    try:
        message = _compose(kind="sos", severity="critical")
        cases = {
            "serverchan": {"code": 40001, "message": "bad key"},
            "wecom": {"errcode": 93000, "errmsg": "invalid webhook"},
            "dingtalk": {"errcode": 310000, "errmsg": "sign not match"},
            "feishu": {"code": 19021, "msg": "sign match fail"},
        }
        for provider, response in cases.items():
            server.handler = (
                lambda method, path, headers, body, response=response: (200, response)
            )
            channel = await _channel(empty_app, provider, server.url)
            result = await _send(empty_app, channel, message)
            assert result["ok"] is False, (provider, result)
            assert result["status_code"] == 200
            assert result["error"], provider
            assert str(next(iter(response.values()))) in result["error"]
    finally:
        await server.stop()


async def test_5xx_is_retried_once_and_network_error_is_reported(empty_app):
    server = await PushServer().start()
    try:
        message = _compose(kind="tachy")
        state = {"calls": 0}

        def handler(method, path, headers, body):
            state["calls"] += 1
            if state["calls"] == 1:
                return 500, {"code": 500}
            return 200, {"code": 0, "errmsg": "ok"}

        server.handler = handler
        channel = await _channel(empty_app, "serverchan", server.url)
        result = await _send(empty_app, channel, message)
        assert result["ok"] is True, result
        assert state["calls"] == 2
        assert result["status_code"] == 200

        dead = await _channel(empty_app, "wecom", "http://127.0.0.1:1/hook")
        failed = await _send(empty_app, dead, message)
        assert failed["ok"] is False
        assert failed["error"]
        assert failed["status_code"] is None
    finally:
        await server.stop()


async def test_private_target_blocked_when_allow_private_disabled(tmp_path):
    settings = build_settings(tmp_path, devices={}, webhook_allow_private=False)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        server = await PushServer().start()
        try:
            channel = await _channel(app, "wecom", server.url)
            result = await app.state.notifier.send_notification(
                channel, _compose(kind="lead_off")
            )
            assert result["ok"] is False
            assert result["status_code"] is None
            assert "私网" in (result["error"] or "")
            assert server.requests == []
        finally:
            await server.stop()


# ---------------------------------------------------------------------------
# REST channel CRUD / test / logs
# ---------------------------------------------------------------------------
async def test_channel_crud_permissions_and_test_endpoint(empty_client, empty_app):
    client = empty_client
    alice = await register_user(client, "alice", "secret123", "爱丽丝")
    bob = await register_user(client, "bob")
    server = await PushServer().start()
    try:
        invalid = await client.post(
            "/api/notify-channels",
            json={
                "provider": "wecom",
                "name": "bad",
                "target": "ftp://example.com/hook",
            },
            headers=alice["headers"],
        )
        assert invalid.status_code == 422

        created = await client.post(
            "/api/notify-channels",
            json={
                "provider": "serverchan",
                "name": "Server酱",
                "target": "SCT123456Tabcdef",
                "secret": "",
                "scope": "urgent",
                "enabled": True,
            },
            headers=alice["headers"],
        )
        assert created.status_code == 201, created.text
        channel = created.json()
        assert channel["provider"] == "serverchan"
        assert channel["scope"] == "urgent"
        assert channel["has_secret"] is False
        channel_id = channel["id"]

        listing = await client.get("/api/notify-channels", headers=alice["headers"])
        assert listing.status_code == 200
        body = listing.json()
        assert body["channels"][0]["id"] == channel_id
        assert body["wechat"]["bound"] is False
        assert body["wechat"]["scope"] == "urgent"
        assert body["wechat"]["quota_exhausted"] is False

        assert (
            await client.get("/api/notify-channels", headers=bob["headers"])
        ).json()["channels"] == []

        for method, path, body in (
            (
                "put",
                f"/api/notify-channels/{channel_id}",
                {
                    "provider": "wecom",
                    "name": "hijack",
                    "target": "http://127.0.0.1:1/hook",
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
                "provider": "wecom",
                "name": "企微通道",
                "target": f"{server.url}/hook",
                "secret": "topsecret",
                "scope": "all",
                "enabled": True,
            },
            headers=alice["headers"],
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["provider"] == "wecom"
        assert updated.json()["has_secret"] is True
        assert updated.json()["secret"] == "topsecret"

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
        assert payload["message_preview"] == "推送通道连接正常"
        assert "topsecret" not in json.dumps(payload, ensure_ascii=False)

        logs = (
            await client.get(
                "/api/notify-logs",
                params={"channel_id": channel_id},
                headers=alice["headers"],
            )
        ).json()["logs"]
        assert len(logs) == 1
        assert logs[0]["provider"] == "wecom"
        assert logs[0]["event_kind"] == "test"
        assert logs[0]["state"] == "test"
        assert logs[0]["message_preview"] == "推送通道连接正常"
        assert "topsecret" not in json.dumps(logs, ensure_ascii=False)

        deleted = await client.delete(
            f"/api/notify-channels/{channel_id}", headers=alice["headers"]
        )
        assert deleted.status_code == 200
        assert deleted.json() == {"ok": True}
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
    server = await PushServer().start()
    try:
        created = await client.post(
            "/api/notify-channels",
            json={
                "provider": "serverchan",
                "name": "真实设备测试",
                "target": server.url,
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
        request = server.requests[-1]
        assert "【主卧监护】通知测试" == request["body"]["title"]
        assert "通知测试" in request["body"]["title"]

        forbidden = await client.post(
            f"/api/notify-channels/{created.json()['id']}/test",
            json={"device_id": "ecg-real-name"},
            headers=bob["headers"],
        )
        assert forbidden.status_code == 403
    finally:
        await server.stop()
