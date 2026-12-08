"""Generic outbound HTTP notifier inspired by Nezha's webhook templates.

Channel URLs / bodies / headers may contain ``#TAG#`` placeholders.  The
renderer applies *context-aware* escaping:

* URL  -> ``urllib.parse.quote(value, safe="")``
* JSON body (``request_type == "json"``) -> JSON string escaping without the
  surrounding quotes (``json.dumps(value, ensure_ascii=False)[1:-1]``) so
  quotes / newlines can never corrupt the payload
* form / text / custom headers -> direct replacement

Every real push (rule trigger, recovery and ``/test``) is recorded in
``notify_logs``.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import socket
import time
from datetime import datetime
from typing import Any, Iterable
from urllib.parse import quote, urlsplit

import httpx

from .config import Settings
from .models import posture_label
from .store import Store

logger = logging.getLogger(__name__)

#: Complete ``#TAG#`` reserved-word list exposed by ``GET /api/notify-presets``.
NOTIFY_TOKENS: list[dict[str, str]] = [
    {"tag": "#TITLE#", "label": "规则渲染后的标题"},
    {"tag": "#MESSAGE#", "label": "规则渲染后的正文"},
    {"tag": "#BED_NAME#", "label": "床位名称"},
    {"tag": "#DEVICE_ID#", "label": "设备 ID"},
    {"tag": "#PATIENT_NOTE#", "label": "患者备注"},
    {"tag": "#RULE_NAME#", "label": "规则名称"},
    {"tag": "#SEVERITY#", "label": "严重级别"},
    {"tag": "#KIND#", "label": "事件类型"},
    {"tag": "#STATE#", "label": "触发 或 恢复"},
    {"tag": "#TIME#", "label": "本地时间 YYYY-MM-DD HH:mm:ss"},
    {"tag": "#TIMESTAMP#", "label": "Unix 毫秒时间戳"},
    {"tag": "#HR#", "label": "当前心率 bpm"},
    {"tag": "#RR#", "label": "R-R 间期 ms"},
    {"tag": "#SQI#", "label": "信号质量 0~100"},
    {"tag": "#POSTURE#", "label": "当前体位中文标签"},
    {"tag": "#MOTION#", "label": "体动强度 0~100"},
    {"tag": "#TEMP#", "label": "环境温度 °C"},
    {"tag": "#HUMI#", "label": "环境湿度 %"},
    {"tag": "#PRESSURE#", "label": "气压 hPa"},
    {"tag": "#LUX#", "label": "光照强度 lx"},
    {"tag": "#ENV_LEVEL#", "label": "端侧环境评级"},
    {"tag": "#LIGHT_STATE#", "label": "端侧光照状态"},
    {"tag": "#RHYTHM_CODE#", "label": "心律代码 0~5"},
    {"tag": "#OFFLINE_S#", "label": "设备离线秒数"},
]

#: 7 channel presets returned by ``GET /api/notify-presets``.
NOTIFY_PRESETS: list[dict[str, Any]] = [
    {
        "preset_key": "bark",
        "name": "Bark（iOS 推送）",
        "description": "GET 请求，标题与正文直接拼接在 URL 路径中。",
        "url": "https://api.day.app/YOUR_KEY/#TITLE#/#MESSAGE#?group=ECG监护",
        "request_method": "GET",
        "request_type": "json",
        "request_headers": {},
        "request_body": "",
        "verify_tls": True,
    },
    {
        "preset_key": "wecom",
        "name": "企业微信群机器人",
        "description": "POST JSON 到群机器人 webhook。",
        "url": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=YOUR_KEY",
        "request_method": "POST",
        "request_type": "json",
        "request_headers": {},
        "request_body": '{"msgtype":"text","text":{"content":"#TITLE#\\n#MESSAGE#"}}',
        "verify_tls": True,
    },
    {
        "preset_key": "feishu",
        "name": "飞书自定义机器人",
        "description": "POST JSON 到飞书群机器人 webhook。",
        "url": "https://open.feishu.cn/open-apis/bot/v2/hook/YOUR_TOKEN",
        "request_method": "POST",
        "request_type": "json",
        "request_headers": {},
        "request_body": '{"msg_type":"text","content":{"text":"#TITLE#\\n#MESSAGE#"}}',
        "verify_tls": True,
    },
    {
        "preset_key": "dingtalk",
        "name": "钉钉群机器人",
        "description": "POST JSON 到钉钉群机器人 webhook。",
        "url": "https://oapi.dingtalk.com/robot/send?access_token=YOUR_TOKEN",
        "request_method": "POST",
        "request_type": "json",
        "request_headers": {},
        "request_body": '{"msgtype":"text","text":{"content":"#TITLE#\\n#MESSAGE#"}}',
        "verify_tls": True,
    },
    {
        "preset_key": "telegram",
        "name": "Telegram Bot",
        "description": "POST JSON 到 Telegram Bot API sendMessage。",
        "url": "https://api.telegram.org/botYOUR_BOT_TOKEN/sendMessage",
        "request_method": "POST",
        "request_type": "json",
        "request_headers": {},
        "request_body": '{"chat_id":"YOUR_CHAT_ID","text":"#TITLE#\\n#MESSAGE#"}',
        "verify_tls": True,
    },
    {
        "preset_key": "pushplus",
        "name": "PushPlus 微信推送",
        "description": "GET 请求，标题与正文作为查询参数。",
        "url": (
            "https://www.pushplus.plus/send?token=YOUR_TOKEN"
            "&title=#TITLE#&content=#MESSAGE#&template=html"
        ),
        "request_method": "GET",
        "request_type": "json",
        "request_headers": {},
        "request_body": "",
        "verify_tls": True,
    },
    {
        "preset_key": "webhook",
        "name": "通用 Webhook",
        "description": "POST 结构化 JSON 到任意自建服务。",
        "url": "https://example.com/ecg-webhook",
        "request_method": "POST",
        "request_type": "json",
        "request_headers": {"X-Source": "ECG-IoT"},
        "request_body": (
            '{"title":"#TITLE#","message":"#MESSAGE#","device_id":"#DEVICE_ID#",'
            '"bed_name":"#BED_NAME#","rule_name":"#RULE_NAME#",'
            '"severity":"#SEVERITY#","kind":"#KIND#","state":"#STATE#",'
            '"hr":#HR#,"time":"#TIME#"}'  # noqa: E501
        ),
        "verify_tls": True,
    },
]


# ---------------------------------------------------------------------------
# rendering
# ---------------------------------------------------------------------------
def render_template(template: str, values: dict[str, Any]) -> str:
    """Replace every known ``#TAG#`` with its raw textual value."""
    if not template:
        return ""
    text = str(template)
    for tag, value in values.items():
        key = tag if str(tag).startswith("#") else f"#{tag}#"
        text = text.replace(key, "" if value is None else str(value))
    return text


def _quote_value(value: Any) -> str:
    return quote("" if value is None else str(value), safe="")


def _json_value(value: Any) -> str:
    return json.dumps("" if value is None else str(value), ensure_ascii=False)[1:-1]


def _header_value(value: Any) -> str:
    return str("" if value is None else value).replace("\r", " ").replace("\n", " ")


def render_url(template: str, values: dict[str, Any]) -> str:
    return render_template(
        template, {tag: _quote_value(value) for tag, value in values.items()}
    )


def render_body(template: str, values: dict[str, Any], request_type: str) -> str:
    if str(request_type).lower() == "json":
        return render_template(
            template, {tag: _json_value(value) for tag, value in values.items()}
        )
    return render_template(template, values)


def render_headers(
    headers: dict[str, Any] | None, values: dict[str, Any]
) -> dict[str, str]:
    if not isinstance(headers, dict):
        return {}
    return {
        str(key): render_template(
            str(value), {tag: _header_value(item) for tag, item in values.items()}
        )
        for key, value in headers.items()
    }


# ---------------------------------------------------------------------------
# test / rule notification context
# ---------------------------------------------------------------------------
def build_test_context(
    *,
    device_id: str = "test-device",
    bed_name: str = "测试床位",
    patient_note: str = "测试患者",
    now_ms: int | None = None,
) -> dict[str, str]:
    now_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
    title = "【ECG 监护】测试通知"
    message = "这是一条来自 ECG-IoT 监护系统的测试消息，收到即表示通道配置成功。"
    values = {
        "#TITLE#": title,
        "#MESSAGE#": message,
        "#BED_NAME#": bed_name,
        "#DEVICE_ID#": device_id,
        "#PATIENT_NOTE#": patient_note,
        "#RULE_NAME#": "通道测试",
        "#SEVERITY#": "info",
        "#KIND#": "test",
        "#STATE#": "触发",
        "#TIME#": datetime.fromtimestamp(now_ms / 1000.0).strftime(
            "%Y-%m-%d %H:%M:%S"
        ),
        "#TIMESTAMP#": str(now_ms),
        "#HR#": "72",
        "#RR#": "830",
        "#SQI#": "96",
        "#POSTURE#": posture_label("sitting"),
        "#MOTION#": "6",
        "#TEMP#": "24.6",
        "#HUMI#": "52.0",
        "#PRESSURE#": "1013.2",
        "#LUX#": "320",
        "#ENV_LEVEL#": "comfort",
        "#LIGHT_STATE#": "day",
        "#RHYTHM_CODE#": "1",
        "#OFFLINE_S#": "0",
    }
    return values


# ---------------------------------------------------------------------------
# notifier
# ---------------------------------------------------------------------------
class Notifier:
    def __init__(self, settings: Settings, store: Store) -> None:
        self.settings = settings
        self.store = store

    # ------------------------------------------------------------------ #
    async def send_rule(
        self,
        *,
        channel_ids: Iterable[int],
        context: dict[str, Any],
        device_id: str,
        rule_name: str,
    ) -> list[dict[str, Any]]:
        ids = [int(value) for value in channel_ids]
        if not ids:
            return []
        channels = await asyncio.to_thread(self.store.get_channels_by_ids, ids)
        enabled = [channel for channel in channels if channel.get("enabled")]
        if not enabled:
            return []
        results = await asyncio.gather(
            *(
                self._send(
                    channel,
                    context,
                    device_id=device_id,
                    rule_name=rule_name,
                )
                for channel in enabled
            ),
            return_exceptions=True,
        )
        output: list[dict[str, Any]] = []
        for result in results:
            if isinstance(result, Exception):  # pragma: no cover - defensive
                logger.exception("notification dispatch failed", exc_info=result)
            else:
                output.append(result)
        return output

    async def test_channel(
        self,
        channel: dict[str, Any],
        context: dict[str, Any],
        *,
        device_id: str | None = None,
        rule_name: str = "通道测试",
    ) -> dict[str, Any]:
        return await self._send(
            channel, context, device_id=device_id, rule_name=rule_name
        )

    # ------------------------------------------------------------------ #
    async def _send(
        self,
        channel: dict[str, Any],
        context: dict[str, Any],
        *,
        device_id: str | None,
        rule_name: str,
    ) -> dict[str, Any]:
        channel_id = int(channel.get("id") or 0)
        channel_name = str(channel.get("name") or "")
        title = str(context.get("#TITLE#") or "")
        method = str(channel.get("request_method") or "POST").upper()
        request_type = str(channel.get("request_type") or "json").lower()
        status_code: int | None = None
        preview: str | None = None
        error: str | None = None
        started = time.perf_counter()
        ok = False
        try:
            url = render_url(str(channel.get("url") or ""), context)
            await self._check_url(url)
            headers = render_headers(_load_headers(channel), context)
            content: bytes | None = None
            if method in ("POST", "PUT"):
                body = render_body(
                    str(channel.get("request_body") or ""), context, request_type
                )
                if request_type == "json":
                    headers.setdefault("Content-Type", "application/json")
                    content = (body or "{}").encode("utf-8")
                elif request_type == "form":
                    headers.setdefault(
                        "Content-Type", "application/x-www-form-urlencoded"
                    )
                    content = body.encode("utf-8")
                else:
                    headers.setdefault("Content-Type", "text/plain; charset=utf-8")
                    content = body.encode("utf-8")
            verify_tls = bool(channel.get("verify_tls", 1))
            async with httpx.AsyncClient(
                timeout=self.settings.webhook_timeout_s,
                verify=verify_tls,
                follow_redirects=False,
            ) as client:
                response = await client.request(
                    method, url, headers=headers, content=content
                )
            status_code = int(response.status_code)
            ok = 200 <= status_code < 300
            preview = (response.text or "")[:500]
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"[:500]
        latency_ms = max(0, int((time.perf_counter() - started) * 1000))
        result = {
            "ok": bool(ok),
            "status_code": status_code,
            "latency_ms": latency_ms,
            "response_preview": preview,
            "error": error,
        }
        try:
            await asyncio.to_thread(
                self.store.insert_notify_log,
                channel_id=channel_id,
                channel_name=channel_name,
                owner_user_id=int(channel.get("owner_user_id") or 0),
                device_id=device_id,
                rule_name=rule_name,
                title=title,
                ok=bool(ok),
                status_code=status_code,
                latency_ms=latency_ms,
                response_preview=preview,
                error=error,
            )
        except Exception:  # pragma: no cover - logging must not break pushes
            logger.exception("failed to persist notify log for channel %s", channel_id)
        return result

    async def _check_url(self, url: str) -> None:
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise ValueError("通知 URL 必须是 http(s) 地址")
        if self.settings.webhook_allow_private:
            return
        host = parts.hostname
        try:
            literal = ipaddress.ip_address(host)
            addresses = [literal]
        except ValueError:
            infos = await asyncio.to_thread(socket.getaddrinfo, host, None)
            addresses = []
            for info in infos:
                try:
                    addresses.append(ipaddress.ip_address(info[4][0]))
                except ValueError:
                    continue
        if not addresses:
            raise ValueError("无法解析通知目标主机")
        for address in addresses:
            if not address.is_global:
                raise ValueError("目标地址属于私网/保留地址，已被 ECG_WEBHOOK_ALLOW_PRIVATE 拦截")


def _load_headers(channel: dict[str, Any]) -> dict[str, Any]:
    raw = channel.get("request_headers_json")
    if raw is None:
        raw = channel.get("request_headers")
    if isinstance(raw, dict):
        return raw
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


__all__ = [
    "NOTIFY_PRESETS",
    "NOTIFY_TOKENS",
    "Notifier",
    "build_test_context",
    "render_body",
    "render_headers",
    "render_template",
    "render_url",
]
