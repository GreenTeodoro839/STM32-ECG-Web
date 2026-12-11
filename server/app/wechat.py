"""WeChat Mini Program binding, quick login and subscribe-message push.

The cloud talks to three WeChat endpoints through :class:`httpx.AsyncClient`:

* ``/sns/jscode2session`` — exchange ``wx.login()`` code -> ``openid``
* ``/cgi-bin/stable_token`` — fetch (and cache) the ``access_token``
* ``/cgi-bin/message/subscribe/send`` — send one subscribe message

Credentials never leave the process: ``appsecret`` is only sent to WeChat,
never returned by the API, and OpenIDs are masked in every response.  Each
real push is recorded in ``notify_logs`` with the synthetic channel id
:data:`WECHAT_CHANNEL_ID` so the Web UI can show WeChat alongside the generic
HTTP channels.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any

import httpx

from . import notifier
from .config import Settings
from .store import Store

logger = logging.getLogger(__name__)

#: Synthetic notification-channel id/name used in ``notify_logs``.
WECHAT_CHANNEL_ID = 0
WECHAT_CHANNEL_NAME = "微信订阅消息"

#: ``access_token`` is invalid / expired: refresh once and retry the send.
TOKEN_RETRY_ERRCODES = frozenset({40001, 40014, 42001})

#: 43101 means the user never subscribed (or used up the one-time quota).
SUBSCRIBE_NOT_GRANTED_ERRCODE = 43101


class WeChatError(RuntimeError):
    """A WeChat API failure that maps onto an HTTP status for the API layer."""

    def __init__(
        self,
        status_code: int,
        errcode: int | None = None,
        errmsg: str = "",
        detail: str = "",
    ) -> None:
        super().__init__(detail or errmsg or f"WeChat error {status_code}")
        self.status_code = int(status_code)
        self.errcode = errcode
        self.errmsg = str(errmsg or "")
        self.detail = str(detail or errmsg or f"WeChat error {status_code}")


def mask_openid(openid: str | None) -> str | None:
    """Return a log-safe OpenID (never the raw value)."""
    if not openid:
        return None
    text = str(openid)
    if len(text) <= 8:
        return text[:2] + "***"
    return f"{text[:4]}***{text[-4:]}"


def _normalize_text(raw_value: Any) -> str:
    text = "" if raw_value is None else str(raw_value)
    text = re.sub(r"[\r\n\t]", " ", text)
    text = re.sub(r" {2,}", " ", text)
    return text.strip()


def sanitize_subscribe_value(field_key: str, raw_value: Any) -> str:
    """Clamp a rendered value to the length/charset WeChat accepts per field.

    WeChat validates template fields by their key prefix (``thing1``,
    ``time2`` ...) and silently rejects the whole message when a value is too
    long or contains control characters.  Normalising here keeps a long bed
    name or a multi-line message from breaking the push.
    """
    value = _normalize_text(raw_value)
    key = str(field_key).strip().lower()
    base = re.sub(r"\d+$", "", key)

    if base.startswith("thing"):
        if not value:
            return "无"
        return value[:19] + "…" if len(value) > 20 else value
    if base.startswith("phrase"):
        value = re.sub(r"[^一-鿿]", "", value)
        return value[:5] if value else "异常"
    if base.startswith("character_string"):
        value = re.sub(r"[^\x21-\x7e]", "", value)
        return value[:32] if value else "none"
    if base.startswith("number"):
        value = re.sub(r"[^0-9.+-]", "", value)
        return value[:32] if value else "0"
    if base.startswith("name"):
        limit = 20 if value.isascii() else 10
        return value[:limit] if value else "未知"
    if base.startswith(("time", "date")):
        return value[:32]
    return value[:64]


def build_subscribe_data(
    template_map: dict[str, str], context: dict[str, Any]
) -> dict[str, dict[str, str]]:
    """Render ``field_key -> #TAG# template`` into WeChat's data structure."""
    data: dict[str, dict[str, str]] = {}
    for key, template in template_map.items():
        rendered = notifier.render_template(str(template), context)
        field = str(key)
        data[field] = {"value": sanitize_subscribe_value(field, rendered)}
    return data


def binding_to_status(
    settings: Settings, row: dict[str, Any] | None
) -> dict[str, Any]:
    """Public ``WeChatStatus`` payload — never contains the AppSecret/OpenID."""
    return {
        "configured": settings.wechat_bind_configured,
        "push_configured": settings.wechat_push_configured,
        "bound": row is not None,
        "openid_masked": mask_openid(row.get("openid")) if row else None,
        "push_enabled": bool(row.get("push_enabled")) if row else False,
        "template_id": settings.wechat_subscribe_template_id or "",
        "miniprogram_state": settings.wechat_miniprogram_state,
        "last_push_at_ms": (
            int(row["last_push_at_ms"])
            if row and row.get("last_push_at_ms") is not None
            else None
        ),
        "last_push_ok": (
            bool(row["last_push_ok"])
            if row and row.get("last_push_ok") is not None
            else None
        ),
        "last_push_errcode": (
            int(row["last_push_errcode"])
            if row and row.get("last_push_errcode") is not None
            else None
        ),
        "last_push_error": row.get("last_push_error") if row else None,
        "created_at_ms": (
            int(row["created_at_ms"])
            if row and row.get("created_at_ms") is not None
            else None
        ),
        "updated_at_ms": (
            int(row["updated_at_ms"])
            if row and row.get("updated_at_ms") is not None
            else None
        ),
    }


class WeChatClient:
    """Async WeChat API client with an in-memory ``access_token`` cache."""

    def __init__(self, settings: Settings, store: Store) -> None:
        self.settings = settings
        self.store = store
        self._access_token: str | None = None
        self._token_expires_mono: float = 0.0
        self._token_lock = asyncio.Lock()

    # ------------------------------------------------------------------ #
    @property
    def bind_configured(self) -> bool:
        return self.settings.wechat_bind_configured

    @property
    def push_configured(self) -> bool:
        return self.settings.wechat_push_configured

    # ------------------------------------------------------------------ #
    async def _request_json(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any], str]:
        async with httpx.AsyncClient(
            timeout=self.settings.wechat_timeout_s
        ) as client:
            response = await client.request(
                method, url, params=params, json=json_body
            )
        status_code = int(response.status_code)
        preview = (response.text or "")[:500]
        try:
            data = response.json()
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}
        return status_code, data, preview

    # ------------------------------------------------------------------ #
    async def jscode2session(self, code: str) -> dict[str, Any]:
        """Exchange a Mini Program ``wx.login()`` code for the user's OpenID."""
        if not self.bind_configured:
            raise WeChatError(
                503, None, "", "服务端未配置微信小程序 AppID / AppSecret"
            )
        url = f"{self.settings.wechat_api_base}/sns/jscode2session"
        try:
            status_code, data, _preview = await self._request_json(
                "GET",
                url,
                params={
                    "appid": self.settings.wechat_appid,
                    "secret": self.settings.wechat_secret,
                    "js_code": str(code),
                    "grant_type": "authorization_code",
                },
            )
        except Exception as exc:
            raise WeChatError(
                502, None, "", f"微信登录服务不可用（{type(exc).__name__}）"
            ) from exc
        if not 200 <= status_code < 300:
            raise WeChatError(
                502, None, "", f"微信登录服务返回 HTTP {status_code}"
            )
        raw_errcode = data.get("errcode")
        try:
            errcode = (
                int(raw_errcode) if raw_errcode not in (None, "") else None
            )
        except (TypeError, ValueError):
            errcode = None
        errmsg = str(data.get("errmsg") or "")
        openid = str(data.get("openid") or "")
        if errcode not in (None, 0) or not openid:
            code_text = errcode if errcode is not None else "unknown"
            raise WeChatError(
                400,
                errcode,
                errmsg,
                f"微信登录凭证无效（{code_text}）: {errmsg}",
            )
        unionid = data.get("unionid")
        return {
            "openid": openid,
            "unionid": str(unionid) if unionid else None,
        }

    # ------------------------------------------------------------------ #
    async def get_access_token(self, *, force_refresh: bool = False) -> str:
        """Return a cached ``access_token``, refreshing it before expiry."""
        now = time.monotonic()
        if (
            not force_refresh
            and self._access_token
            and now < self._token_expires_mono
        ):
            return self._access_token
        async with self._token_lock:
            now = time.monotonic()
            if (
                not force_refresh
                and self._access_token
                and now < self._token_expires_mono
            ):
                return self._access_token
            if not self.bind_configured:
                raise WeChatError(
                    503, None, "", "服务端未配置微信小程序 AppID / AppSecret"
                )
            url = f"{self.settings.wechat_api_base}/cgi-bin/stable_token"
            try:
                status_code, data, _preview = await self._request_json(
                    "POST",
                    url,
                    json_body={
                        "grant_type": "client_credential",
                        "appid": self.settings.wechat_appid,
                        "secret": self.settings.wechat_secret,
                        "force_refresh": bool(force_refresh),
                    },
                )
            except Exception as exc:
                raise WeChatError(
                    502,
                    None,
                    "",
                    f"微信 access_token 服务不可用（{type(exc).__name__}）",
                ) from exc
            if not 200 <= status_code < 300:
                raise WeChatError(
                    502, None, "", f"微信 access_token 服务返回 HTTP {status_code}"
                )
            token = str(data.get("access_token") or "")
            raw_errcode = data.get("errcode")
            try:
                errcode = (
                    int(raw_errcode) if raw_errcode not in (None, "") else None
                )
            except (TypeError, ValueError):
                errcode = None
            errmsg = str(data.get("errmsg") or "")
            if not token:
                if errcode:
                    detail = f"微信 access_token 获取失败（{errcode}）: {errmsg}"
                else:
                    detail = "微信 access_token 获取失败：响应缺少 access_token"
                raise WeChatError(502, errcode, errmsg, detail)
            try:
                expires_in = int(data.get("expires_in") or 7200)
            except (TypeError, ValueError):
                expires_in = 7200
            margin = 300 if expires_in > 360 else max(1, expires_in // 5)
            self._access_token = token
            self._token_expires_mono = time.monotonic() + max(
                1, expires_in - margin
            )
            return token

    def invalidate_access_token(self, token: str | None = None) -> None:
        """Drop the cached token (only when it is still the failed one)."""
        if token is None or self._access_token == token:
            self._access_token = None
            self._token_expires_mono = 0.0

    # ------------------------------------------------------------------ #
    async def send_subscribe_message(
        self,
        *,
        openid: str,
        user_id: int,
        context: dict[str, Any],
        device_id: str | None,
        rule_name: str,
        page: str | None = None,
    ) -> dict[str, Any]:
        """Send one subscribe message and persist the outcome."""
        started = time.perf_counter()
        status_code: int | None = None
        errcode: int | None = None
        errmsg = ""
        preview: str | None = None
        error: str | None = None
        ok = False

        raw_page = page if page is not None else self.settings.wechat_subscribe_page
        payload: dict[str, Any] = {
            "touser": openid,
            "template_id": self.settings.wechat_subscribe_template_id,
            "miniprogram_state": self.settings.wechat_miniprogram_state,
            "lang": "zh_CN",
            "data": build_subscribe_data(
                self.settings.wechat_subscribe_data_map(), context
            ),
        }
        if raw_page:
            payload["page"] = notifier.render_template(str(raw_page), context)

        try:
            token = await self.get_access_token()
            for attempt in range(2):
                try:
                    status_code, data, preview = await self._request_json(
                        "POST",
                        f"{self.settings.wechat_api_base}"
                        "/cgi-bin/message/subscribe/send",
                        params={"access_token": token},
                        json_body=payload,
                    )
                except Exception as exc:
                    status_code = None
                    error = f"{type(exc).__name__}: {exc}"[:500]
                    break
                raw_errcode = data.get("errcode")
                try:
                    errcode = (
                        int(raw_errcode)
                        if raw_errcode not in (None, "")
                        else None
                    )
                except (TypeError, ValueError):
                    errcode = None
                errmsg = str(data.get("errmsg") or "")
                if attempt == 0 and errcode in TOKEN_RETRY_ERRCODES:
                    failed_token = token
                    self.invalidate_access_token(failed_token)
                    token = await self.get_access_token(force_refresh=False)
                    if token == failed_token:
                        token = await self.get_access_token(force_refresh=True)
                    continue
                break
        except WeChatError as exc:
            errcode = exc.errcode
            errmsg = exc.errmsg
            error = exc.detail
            if status_code is None:
                status_code = exc.status_code
        except Exception as exc:  # pragma: no cover - defensive
            error = f"{type(exc).__name__}: {exc}"[:500]

        ok = (
            status_code is not None
            and 200 <= status_code < 300
            and errcode == 0
        )
        if not ok and error is None:
            if errcode is None:
                error = f"微信订阅消息接口返回异常响应（HTTP {status_code}）"
            elif errcode == SUBSCRIBE_NOT_GRANTED_ERRCODE:
                error = (
                    "WeChat errcode=43101: 用户未订阅该消息或一次性订阅次数已用完"
                    f"（{errmsg or '43101'}）"
                )
            else:
                error = f"WeChat errcode={errcode}: {errmsg}"
        latency_ms = max(0, int((time.perf_counter() - started) * 1000))

        title = str(context.get("#TITLE#") or "")
        try:
            await asyncio.to_thread(
                self.store.insert_notify_log,
                channel_id=WECHAT_CHANNEL_ID,
                channel_name=WECHAT_CHANNEL_NAME,
                owner_user_id=int(user_id),
                device_id=device_id,
                rule_name=rule_name,
                title=title,
                ok=ok,
                status_code=status_code,
                latency_ms=latency_ms,
                response_preview=preview,
                error=error,
            )
        except Exception:  # pragma: no cover - logging must not break pushes
            logger.exception("failed to persist WeChat notify log")
        try:
            await asyncio.to_thread(
                self.store.record_wechat_push_result,
                int(user_id),
                ok=ok,
                errcode=errcode,
                error=error,
            )
        except Exception:  # pragma: no cover - status must not break pushes
            logger.exception("failed to record WeChat push result")

        return {
            "ok": ok,
            "errcode": errcode,
            "errmsg": errmsg,
            "status_code": status_code,
            "latency_ms": latency_ms,
            "error": error,
        }

    # ------------------------------------------------------------------ #
    async def send_rule_to_device_members(
        self,
        *,
        device_id: str,
        context: dict[str, Any],
        rule_name: str,
    ) -> list[dict[str, Any]]:
        """Fan a rule notification out to every bound device member."""
        if not self.push_configured:
            return []
        recipients = await asyncio.to_thread(
            self.store.list_device_wechat_recipients, device_id
        )
        if not recipients:
            return []
        results = await asyncio.gather(
            *(
                self.send_subscribe_message(
                    openid=str(row.get("openid") or ""),
                    user_id=int(row["user_id"]),
                    context=dict(context),
                    device_id=device_id,
                    rule_name=rule_name,
                )
                for row in recipients
                if row.get("openid")
            ),
            return_exceptions=True,
        )
        output: list[dict[str, Any]] = []
        for result in results:
            if isinstance(result, Exception):  # pragma: no cover - defensive
                logger.exception("WeChat push dispatch failed", exc_info=result)
            else:
                output.append(result)
        return output


__all__ = [
    "SUBSCRIBE_NOT_GRANTED_ERRCODE",
    "TOKEN_RETRY_ERRCODES",
    "WECHAT_CHANNEL_ID",
    "WECHAT_CHANNEL_NAME",
    "WeChatClient",
    "WeChatError",
    "binding_to_status",
    "build_subscribe_data",
    "mask_openid",
    "sanitize_subscribe_value",
]
