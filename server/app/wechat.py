"""WeChat Mini Program binding, quick login and subscribe-message push.

The cloud talks to three WeChat endpoints through one long-lived
:class:`httpx.AsyncClient`:

* ``/sns/jscode2session`` — exchange ``wx.login()`` code -> ``openid``
* ``/cgi-bin/stable_token`` — fetch (and cache) the ``access_token``
* ``/cgi-bin/message/subscribe/send`` — send one subscribe message

Credentials never leave the process: ``appsecret`` is only sent to WeChat,
never returned by the API, and OpenIDs are masked in every response.  Each
real push is recorded in ``notify_logs`` with the synthetic channel id
:data:`WECHAT_CHANNEL_ID` (``provider="wechat"``).
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

from . import notifier
from .config import DEFAULT_WECHAT_SUBSCRIBE_PAGE, Settings
from .store import Store

logger = logging.getLogger(__name__)

#: Synthetic notification-channel id/name used in ``notify_logs``.
WECHAT_CHANNEL_ID = 0
WECHAT_CHANNEL_NAME = "微信订阅消息"

#: Default landing page when no device context exists (e.g. channel tests).
DEFAULT_SUBSCRIBE_PAGE = "pages/index/index"

#: ``access_token`` is invalid / expired: refresh once and retry the send.
TOKEN_RETRY_ERRCODES = frozenset({40001, 40014, 42001})

#: 43101 means the user never subscribed (or used up the one-time quota).
SUBSCRIBE_NOT_GRANTED_ERRCODE = 43101

#: Semantic slot names accepted in ``ECG_WECHAT_SUBSCRIBE_DATA_JSON``.
SEMANTIC_SLOTS = frozenset(
    {
        "bed_name",
        "event_title",
        "event_phrase",
        "summary",
        "time",
        "severity",
        "state",
        "device_id",
        "kind",
        "title",
        "message",
        "hr",
        "posture",
        "sqi",
        "temp",
        "humi",
        "pressure",
        "env_level",
        "light_state",
        "offline_s",
    }
)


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
    template_map: dict[str, str], payload: dict[str, Any]
) -> dict[str, dict[str, str]]:
    """Resolve ``field_key -> semantic slot / #TAG# template`` for WeChat.

    Both layouts are supported so an existing production
    ``ECG_WECHAT_SUBSCRIBE_DATA_JSON`` full of ``#TAG#`` strings keeps working
    while a fresh deployment uses the cleaner semantic slot names.
    """
    data: dict[str, dict[str, str]] = {}
    for key, template in template_map.items():
        field = str(key)
        raw_template = str(template or "")
        if raw_template in SEMANTIC_SLOTS:
            rendered = payload.get(raw_template)
            if rendered is None and raw_template == "summary":
                rendered = payload.get("message_preview")
            rendered = "" if rendered is None else rendered
        else:
            rendered = notifier.render_template(raw_template, payload)
        data[field] = {"value": sanitize_subscribe_value(field, rendered)}
    return data


def _set_query_param(page: str, key: str, value: str) -> str:
    parts = urlsplit(page)
    pairs = [
        (name, item)
        for name, item in parse_qsl(parts.query, keep_blank_values=True)
        if name != key
    ]
    pairs.append((key, value))
    return urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urlencode(pairs), parts.fragment)
    )


def build_subscribe_page(
    settings: Settings,
    *,
    device_id: str | None = None,
    event_id: int | None = None,
) -> str:
    """Compose the Mini Program landing page for one push.

    * Real event: the configured page (default
      ``pages/index/index?device_id=#DEVICE_ID#``) plus ``event_id=...``.
    * Test with a real device: the configured page for that device.
    * Test without a device: plain ``pages/index/index`` — never a fake
      ``test-device`` id that the Mini Program would report as removed.
    """
    base = str(getattr(settings, "wechat_subscribe_page", "") or "").strip()
    if event_id is not None:
        template = base or DEFAULT_WECHAT_SUBSCRIBE_PAGE
        page = notifier.render_template(
            template, {"#DEVICE_ID#": device_id or ""}
        )
        if device_id:
            page = _set_query_param(page, "device_id", str(device_id))
        page = _set_query_param(page, "event_id", str(int(event_id)))
        return page or DEFAULT_SUBSCRIBE_PAGE
    # Test / channel-check pushes always use the stable home page: a custom
    # event page may expect an ``event_id`` that does not exist here.
    if device_id:
        return _set_query_param(DEFAULT_SUBSCRIBE_PAGE, "device_id", str(device_id))
    return DEFAULT_SUBSCRIBE_PAGE


def binding_to_status(
    settings: Settings, row: dict[str, Any] | None
) -> dict[str, Any]:
    """Public ``WeChatStatus`` payload — never contains the AppSecret/OpenID."""
    scope = str(row.get("scope") or "urgent") if row else "urgent"
    if scope not in ("urgent", "all"):
        scope = "urgent"
    return {
        "configured": settings.wechat_bind_configured,
        "push_configured": settings.wechat_push_configured,
        "bound": row is not None,
        "openid_masked": mask_openid(row.get("openid")) if row else None,
        "push_enabled": bool(row.get("push_enabled")) if row else False,
        "scope": scope,
        "quota_exhausted": bool(row.get("quota_exhausted")) if row else False,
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
        self._http: httpx.AsyncClient | None = None

    # ------------------------------------------------------------------ #
    @property
    def bind_configured(self) -> bool:
        return self.settings.wechat_bind_configured

    @property
    def push_configured(self) -> bool:
        return self.settings.wechat_push_configured

    def _client(self) -> httpx.AsyncClient:
        if self._http is None or self._http.is_closed:
            self._http = httpx.AsyncClient(timeout=self.settings.wechat_timeout_s)
        return self._http

    async def start(self) -> None:
        self._client()

    async def close(self) -> None:
        if self._http is not None:
            try:
                await self._http.aclose()
            finally:
                self._http = None

    # ------------------------------------------------------------------ #
    async def _request_json(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any], str]:
        response = await self._client().request(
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
        event_kind: str = "",
        state: str = "trigger",
        event_id: int | None = None,
        page: str | None = None,
        rule_name: str | None = None,
    ) -> dict[str, Any]:
        """Send one subscribe message and persist the outcome."""
        started = time.perf_counter()
        status_code: int | None = None
        errcode: int | None = None
        errmsg = ""
        preview: str | None = None
        error: str | None = None
        ok = False

        if page is None:
            page = build_subscribe_page(
                self.settings,
                device_id=device_id,
                event_id=event_id if state != "test" else None,
            )
        payload: dict[str, Any] = {
            "touser": openid,
            "template_id": self.settings.wechat_subscribe_template_id,
            "miniprogram_state": self.settings.wechat_miniprogram_state,
            "lang": "zh_CN",
            "data": build_subscribe_data(
                self.settings.wechat_subscribe_data_map(), context
            ),
        }
        if page:
            payload["page"] = page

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

        title = str(context.get("title") or context.get("#TITLE#") or "")
        message_preview = str(
            context.get("summary")
            or context.get("#SUMMARY#")
            or context.get("#MESSAGE#")
            or ""
        )[:500]
        log_kind = event_kind or str(context.get("kind") or "") or None
        log_state = state or None
        try:
            await asyncio.to_thread(
                self.store.insert_notify_log,
                channel_id=WECHAT_CHANNEL_ID,
                channel_name=WECHAT_CHANNEL_NAME,
                owner_user_id=int(user_id),
                device_id=device_id,
                rule_name=str(rule_name or log_kind or ""),
                title=title,
                ok=ok,
                status_code=status_code,
                latency_ms=latency_ms,
                response_preview=preview,
                error=error,
                provider="wechat",
                event_kind=log_kind,
                state=log_state,
                message_preview=message_preview,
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
            "message_preview": message_preview,
            "error": error,
        }


__all__ = [
    "DEFAULT_SUBSCRIBE_PAGE",
    "SEMANTIC_SLOTS",
    "SUBSCRIBE_NOT_GRANTED_ERRCODE",
    "TOKEN_RETRY_ERRCODES",
    "WECHAT_CHANNEL_ID",
    "WECHAT_CHANNEL_NAME",
    "WeChatClient",
    "WeChatError",
    "binding_to_status",
    "build_subscribe_data",
    "build_subscribe_page",
    "mask_openid",
    "sanitize_subscribe_value",
]
