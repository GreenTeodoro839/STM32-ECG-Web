"""FastAPI application: REST endpoints, WebSocket streams and lifespan wiring.

Implements ``API_CONTRACT.md`` v2:

* account registration / login / stateless bearer tokens (7 days)
* dynamic device creation & claiming, per-device RBAC (viewer/manager/owner)
* family sharing and public read-only share links
* per-member notification subscriptions (11 event kinds) + built-in 60 s
  device-offline guard
* four built-in push providers (Server酱 / WeCom / DingTalk / Feishu)
* ward / single-bed / share WebSocket streams with permission filtering
"""

from __future__ import annotations

import asyncio
import contextlib
import csv
import io
import json
import logging
import re
import secrets
import struct
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import (
    Depends,
    FastAPI,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field

from . import protocol
from .auth import (
    create_token,
    ensure_device_role,
    get_current_user,
    hash_password,
    require_device_role,
    verify_password,
    verify_ws_token,
)
from .config import Settings, default_bed_name
from .gateway import GatewayServer
from .models import (
    ALLOWED_COOLDOWN_S,
    NOTIFY_EVENT_KINDS,
    cmd_to_item,
    default_config,
    event_label,
    event_to_item,
    link_to_item,
    member_to_item,
    notify_channel_to_item,
    notify_log_to_item,
    notify_subscription_to_item,
    share_to_item,
    user_to_item,
    vitals_to_item,
)
from .notifier import Notifier, compose_notification
from .session import DeviceSession, PairingError, SessionManager
from .store import DuplicateError, Store, iotda_configured
from .wechat import WeChatClient, WeChatError, binding_to_status

logger = logging.getLogger(__name__)

SECONDS_MS_THRESHOLD = 100_000_000_000  # values below this are Unix seconds
USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,32}$")
DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")

SHARE_WS_TYPES = frozenset(
    {"snapshot", "ecg", "telemetry", "event", "backfill_progress"}
)


# ---------------------------------------------------------------------------
# request models
# ---------------------------------------------------------------------------
class RegisterBody(BaseModel):
    username: str = Field(min_length=3, max_length=32)
    password: str = Field(min_length=6, max_length=128)
    display_name: str | None = Field(default=None, max_length=64)


class LoginBody(BaseModel):
    username: str = Field(min_length=1, max_length=32)
    password: str = Field(min_length=1, max_length=128)


class ChangePasswordBody(BaseModel):
    old_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=6, max_length=128)


class DeviceCreateBody(BaseModel):
    device_id: str | None = Field(default=None, max_length=64)
    bed_name: str | None = Field(default=None, max_length=128)
    patient_note: str | None = Field(default=None, max_length=512)
    pair_code: str | None = Field(default=None, max_length=8)
    iotda_host: str | None = Field(default=None, max_length=128)
    iotda_port: int | None = Field(default=None, ge=0, le=65535)
    iotda_device_id: str | None = Field(default=None, max_length=128)
    iotda_secret: str | None = Field(default=None, max_length=128)


class DevicePatchBody(BaseModel):
    bed_name: str | None = Field(default=None, max_length=128)
    patient_note: str | None = Field(default=None, max_length=512)
    iotda_host: str | None = Field(default=None, max_length=128)
    iotda_port: int | None = Field(default=None, ge=0, le=65535)
    iotda_device_id: str | None = Field(default=None, max_length=128)
    iotda_secret: str | None = Field(default=None, max_length=128)


class DevicePairBody(BaseModel):
    pair_code: str = Field(min_length=1, max_length=8)
    iotda_host: str | None = Field(default=None, max_length=128)
    iotda_port: int | None = Field(default=None, ge=0, le=65535)
    iotda_device_id: str | None = Field(default=None, max_length=128)
    iotda_secret: str | None = Field(default=None, max_length=128)
    rotate_token: bool = False


class MemberCreateBody(BaseModel):
    username: str = Field(min_length=1, max_length=32)
    role: Literal["viewer", "manager"]


class MemberPatchBody(BaseModel):
    role: Literal["viewer", "manager"]


class ShareCreateBody(BaseModel):
    label: str = Field(default="", max_length=128)
    ttl_hours: Literal[1, 24, 168, 720] | None = None


class NotifySettingsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool = True
    event_kinds: list[str] = Field(
        default_factory=lambda: list(NOTIFY_EVENT_KINDS)
    )
    cooldown_s: int = 300
    notify_on_recover: bool = False


class NotifyChannelBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: Literal["serverchan", "wecom", "dingtalk", "feishu"]
    name: str = Field(min_length=1, max_length=128)
    target: str = Field(min_length=1, max_length=1024)
    secret: str = Field(default="", max_length=255)
    scope: Literal["urgent", "all"] = "all"
    enabled: bool = True


class ChannelTestBody(BaseModel):
    device_id: str | None = Field(default=None, max_length=64)


class ConfigUpdateBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    thr_low: int | None = Field(default=None, ge=20, le=220)
    thr_high: int | None = Field(default=None, ge=30, le=250)
    notch_50hz: bool | None = None
    fs: int | None = Field(default=None, ge=100, le=1000)
    fall_sens: Literal["low", "medium", "high"] | None = None
    temp_high: float | None = Field(default=None, ge=-20, le=60)
    temp_low: float | None = Field(default=None, ge=-20, le=60)
    humi_high: float | None = Field(default=None, ge=0, le=100)


class AckBody(BaseModel):
    ack_by: str | None = Field(default=None, max_length=64)
    note: str | None = Field(default=None, max_length=512)


class CmdBody(BaseModel):
    op: Literal["beep", "mute", "unmute", "sos_ack", "set_dac"]
    params: dict[str, Any] = Field(default_factory=dict)


class WeChatBindBody(BaseModel):
    code: str = Field(min_length=1, max_length=128)
    #: Binding alone no longer enables pushes: the user must explicitly grant
    #: (and re-grant) subscribe-message authorisation.
    push_enabled: bool = False
    force: bool = False


class WeChatPushToggleBody(BaseModel):
    push_enabled: bool
    code: str | None = Field(default=None, min_length=1, max_length=128)


class WeChatPreferencesBody(BaseModel):
    scope: Literal["urgent", "all"] | None = None
    push_enabled: bool | None = None
    code: str | None = Field(default=None, min_length=1, max_length=128)


class WeChatLoginBody(BaseModel):
    code: str = Field(min_length=1, max_length=128)


class WeChatTestBody(BaseModel):
    device_id: str | None = Field(default=None, max_length=64)


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def parse_time_ms(value: int | None, default_ms: int) -> int:
    if value is None:
        return default_ms
    value = int(value)
    if abs(value) < SECONDS_MS_THRESHOLD:
        return value * 1000
    return value


def _json_loads(raw: Any, fallback: Any) -> Any:
    if raw is None:
        return fallback
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return fallback


def _manager(request: Request) -> SessionManager:
    return request.app.state.manager


def _store(request: Request) -> Store:
    return request.app.state.store


def _session_or_404(manager: SessionManager, device_id: str) -> DeviceSession:
    session = manager.get(device_id)
    if session is None:
        raise HTTPException(status_code=404, detail="设备不存在")
    return session


def _tcp_port(request: Request) -> int:
    gateway = getattr(request.app.state, "gateway", None)
    if gateway is not None and getattr(gateway, "port", None):
        return int(gateway.port)
    return int(request.app.state.settings.tcp_port)


def _token_response(user: dict[str, Any], settings: Settings) -> dict[str, Any]:
    token, expires_at_ms = create_token(
        settings.jwt_secret,
        uid=int(user["id"]),
        username=str(user["username"]),
        is_admin=bool(user.get("is_admin")),
        ttl_s=settings.token_ttl_s,
    )
    return {
        "token": token,
        "user": user_to_item(user),
        "expires_at_ms": expires_at_ms,
    }


def _validate_username(username: str) -> str:
    username = username.strip()
    if not USERNAME_RE.match(username):
        raise HTTPException(
            status_code=422, detail="用户名需为 3~32 位字母、数字或下划线"
        )
    return username


def _compose_test_message(
    manager: SessionManager,
    store: Store,
    user: dict[str, Any],
    device_id: str | None,
) -> dict[str, Any]:
    """Build the composed test notification (optionally from a real device)."""
    device: dict[str, Any] = {}
    session: DeviceSession | None = None
    if device_id:
        ensure_device_role(store, user, device_id, "viewer")
        device = store.get_device(device_id) or {}
        session = manager.get(device_id)
    return compose_notification(
        device_id=device_id or "",
        bed_name=str(device.get("bed_name") or device_id or "测试床位"),
        patient_note=str(device.get("patient_note") or ""),
        kind="test",
        severity="info",
        state="test",
        vitals=dict(session.vitals) if session is not None else {},
        imu=dict(session.imu) if session is not None else {},
        env=dict(session.env) if session is not None else {},
        now_ms=manager.now_ms(),
    )


def _validate_channel_target(provider: str, target: str) -> str:
    target = str(target or "").strip()
    if provider == "serverchan":
        if target.startswith(("http://", "https://")):
            _validate_url(target)
        elif not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", target):
            raise HTTPException(
                status_code=422, detail="Server酱 SendKey 格式不正确"
            )
        return target
    _validate_url(target)
    return target


def _notify_settings_fields(body: NotifySettingsBody) -> dict[str, Any]:
    kinds: list[str] = []
    for raw in body.event_kinds:
        kind = str(raw or "").strip()
        if kind not in NOTIFY_EVENT_KINDS:
            raise HTTPException(
                status_code=422, detail=f"不支持的事件类型: {kind or '(空)'}"
            )
        if kind not in kinds:
            kinds.append(kind)
    if body.cooldown_s not in ALLOWED_COOLDOWN_S:
        raise HTTPException(
            status_code=422,
            detail=f"cooldown_s 必须是 {', '.join(str(v) for v in ALLOWED_COOLDOWN_S)} 之一",
        )
    return {
        "enabled": bool(body.enabled),
        "event_kinds": kinds,
        "cooldown_s": int(body.cooldown_s),
        "notify_on_recover": bool(body.notify_on_recover),
    }


def _validate_url(url: str) -> str:
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise HTTPException(status_code=422, detail="通知 URL 必须是 http(s) 地址")
    return url


IOTDA_FIELDS = ("iotda_host", "iotda_port", "iotda_device_id", "iotda_secret")


def _pair_code_or_422(value: str | None) -> str:
    try:
        return protocol.validate_pair_code(value or "")
    except protocol.ProtocolError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _iotda_or_422(fields: dict[str, Any]) -> dict[str, Any]:
    try:
        return protocol.normalize_iotda_config(
            host=fields.get("host", ""),
            port=fields.get("port", 0),
            device_id=fields.get("device_id", ""),
            secret=fields.get("secret", ""),
        )
    except protocol.ProtocolError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _iotda_storage(fields: dict[str, Any]) -> dict[str, Any]:
    """Map a normalised IoTDA block to the four database columns."""
    return {
        "iotda_host": fields.get("iotda_host") or "",
        "iotda_port": int(fields.get("iotda_port") or 1883),
        "iotda_device_id": fields.get("iotda_device_id") or "",
        "iotda_secret": fields.get("iotda_secret") or "",
    }


def _body_iotda(body: DeviceCreateBody | DevicePairBody) -> dict[str, Any]:
    return _iotda_or_422(
        {
            "host": (body.iotda_host or "").strip(),
            "port": body.iotda_port if body.iotda_port is not None else 0,
            "device_id": (body.iotda_device_id or "").strip(),
            "secret": (body.iotda_secret or "").strip(),
        }
    )


def _merge_iotda(
    body: DevicePatchBody | DevicePairBody, current: dict[str, Any]
) -> dict[str, Any]:
    """Apply only explicitly provided IoTDA fields on top of stored values."""
    merged = {
        "host": str(current.get("iotda_host") or ""),
        "port": int(current.get("iotda_port") or 0),
        "device_id": str(current.get("iotda_device_id") or ""),
        "secret": str(current.get("iotda_secret") or ""),
    }
    provided = getattr(body, "model_fields_set", set())
    for key, target in (
        ("iotda_host", "host"),
        ("iotda_port", "port"),
        ("iotda_device_id", "device_id"),
        ("iotda_secret", "secret"),
    ):
        if key not in provided:
            continue
        value = getattr(body, key)
        if key == "iotda_port":
            merged[target] = int(value) if value is not None else 0
        else:
            merged[target] = (value or "").strip()
    return _iotda_or_422(merged)


def _share_lookup(store: Store, token: str, now_ms: int) -> tuple[dict[str, Any], str | None]:
    share = store.get_share_by_token(token)
    if share is None:
        return {}, "missing"
    if bool(share.get("revoked")):
        return share, "revoked"
    expires = share.get("expires_at_ms")
    if expires is not None and int(expires) <= int(now_ms):
        return share, "expired"
    return share, None


def _share_or_http_error(store: Store, token: str, now_ms: int) -> dict[str, Any]:
    share, reason = _share_lookup(store, token, now_ms)
    if reason == "missing":
        raise HTTPException(status_code=404, detail="分享链接不存在")
    if reason in ("revoked", "expired"):
        raise HTTPException(status_code=410, detail="分享链接已失效")
    return share


def _sanitize_share_snapshot(snapshot: dict[str, Any]) -> dict[str, Any]:
    clean = dict(snapshot)
    clean.pop("config_shadow", None)
    clean.pop("device_token", None)
    clean["my_role"] = "share"
    return clean


def _share_snapshot(
    manager: SessionManager, share: dict[str, Any]
) -> dict[str, Any]:
    device_id = str(share.get("device_id"))
    session = manager.get(device_id)
    if session is None:
        raise HTTPException(status_code=404, detail="设备不存在")
    return _sanitize_share_snapshot(manager.build_snapshot(session, None))


def _replay_payload(
    store: Store, manager: SessionManager, row: dict[str, Any]
) -> dict[str, Any]:
    event_id = int(row["id"])
    wave = store.get_event_wave(event_id)
    samples: list[int] = []
    if wave:
        count = len(wave) // 2
        samples = list(struct.unpack(f"<{count}H", wave[: count * 2]))
    acc_mag = _json_loads(row.get("acc_json"), [])
    if not isinstance(acc_mag, list):
        acc_mag = []
    meta = _json_loads(row.get("meta_json"), {})
    if not isinstance(meta, dict):
        meta = {}
    kind = row.get("kind")
    label = event_label(kind, meta)
    session = manager.get(str(row.get("device_id")))
    fs = row.get("fs") or (session.fs if session is not None else 250)
    acc_fs = row.get("acc_fs")
    if acc_fs is None and acc_mag:
        acc_fs = 25
    return {
        "id": event_id,
        "device_id": row.get("device_id"),
        "kind": kind,
        "label": label,
        "title": row.get("title") or label,
        "t_start_ms": row.get("t_start_ms"),
        "fs": int(fs or 250),
        "samples": samples,
        "acc_fs": acc_fs,
        "acc_mag_g": acc_mag,
        "meta": meta,
    }


async def _send_json(websocket: WebSocket, obj: dict[str, Any]) -> None:
    await websocket.send_text(
        json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    )


async def _ws_pump(
    websocket: WebSocket,
    queue: asyncio.Queue,
    predicate: Any | None = None,
) -> None:
    while True:
        message = await queue.get()
        if predicate is not None:
            message = predicate(message)
            if message is None:
                continue
        await _send_json(websocket, message)


async def _ws_receiver(websocket: WebSocket) -> None:
    while True:
        message = await websocket.receive()
        if message.get("type") == "websocket.disconnect":
            return


async def _run_ws_session(
    websocket: WebSocket, queue: asyncio.Queue, predicate: Any | None = None
) -> None:
    sender = asyncio.create_task(_ws_pump(websocket, queue, predicate))
    receiver = asyncio.create_task(_ws_receiver(websocket))
    try:
        done, pending = await asyncio.wait(
            {sender, receiver}, return_when=asyncio.FIRST_COMPLETED
        )
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            with contextlib.suppress(
                asyncio.CancelledError, WebSocketDisconnect, RuntimeError
            ):
                task.result()
    finally:
        for task in (sender, receiver):
            if not task.done():
                task.cancel()
        await asyncio.gather(sender, receiver, return_exceptions=True)


async def _heartbeat_loop(manager: SessionManager) -> None:
    while True:
        try:
            await manager.heartbeat_tick()
        except asyncio.CancelledError:
            raise
        except Exception:  # pragma: no cover - heartbeat must survive hiccups
            logger.exception("heartbeat tick failed")
        await asyncio.sleep(max(0.2, manager.settings.heartbeat_interval_s))


def _ward_filter(manager: SessionManager, user: dict[str, Any]) -> Any:
    def predicate(message: dict[str, Any]) -> dict[str, Any] | None:
        # Re-check membership on every message so a removed family member
        # stops receiving the bed immediately.
        allowed = manager.allowed_device_ids(user)
        message_type = message.get("type")
        if message_type == "ward_ecg":
            return message if message.get("device_id") in allowed else None
        if message_type == "ward_event":
            event = message.get("event") or {}
            return message if event.get("device_id") in allowed else None
        if message_type == "ward_telemetry":
            return {
                **message,
                "devices": manager.snapshots(user, allowed=allowed),
            }
        if message_type == "ward_snapshot":
            events = [
                event
                for event in message.get("active_events") or []
                if event.get("device_id") in allowed
            ]
            return {
                **message,
                "devices": manager.snapshots(user, allowed=allowed),
                "active_events": events,
            }
        return message

    return predicate


def _device_filter(
    manager: SessionManager, user: dict[str, Any], device_id: str
) -> Any:
    def predicate(message: dict[str, Any]) -> dict[str, Any] | None:
        session = manager.get(device_id)
        if session is None or manager.role_for_session(session, user) is None:
            return None
        if message.get("type") == "telemetry":
            return {**message, "device": manager.build_snapshot(session, user)}
        return message

    return predicate


def _share_filter(device_id: str) -> Any:
    def predicate(message: dict[str, Any]) -> dict[str, Any] | None:
        if message.get("type") not in SHARE_WS_TYPES:
            return None
        if message.get("type") == "telemetry":
            device = message.get("device") or {}
            if device.get("device_id") != device_id:
                return None
            message = {**message, "device": _sanitize_share_snapshot(device)}
        elif message.get("type") == "event":
            event = message.get("event") or {}
            if event.get("device_id") != device_id:
                return None
        elif message.get("type") in ("ecg", "backfill_progress"):
            if message.get("device_id") != device_id:
                return None
        return message

    return predicate


def _device_ids_for_store(
    store: Store, manager: SessionManager, user: dict[str, Any]
) -> list[str]:
    return sorted(manager.allowed_device_ids(user))


# ---------------------------------------------------------------------------
# application factory
# ---------------------------------------------------------------------------
def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.load()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        store = Store(settings.db_url, base_dir=settings.base_dir)
        manager: SessionManager | None = None
        gateway: GatewayServer | None = None
        notifier: Notifier | None = None
        wechat: WeChatClient | None = None
        heartbeat: asyncio.Task | None = None
        try:
            store.init_schema()
            if settings.notify_bypass_cooldown:
                logger.warning(
                    "ECG_NOTIFY_BYPASS_COOLDOWN is enabled: notification "
                    "cooldowns are bypassed (test/demo only)"
                )
            if (
                settings.admin_user
                and settings.admin_pass
                and store.get_user_by_username(settings.admin_user) is None
            ):
                with contextlib.suppress(DuplicateError):
                    store.create_user(
                        settings.admin_user,
                        hash_password(settings.admin_pass),
                        settings.admin_user,
                        is_admin=True,
                    )
            notifier = Notifier(settings, store)
            wechat = WeChatClient(settings, store)
            await notifier.start()
            await wechat.start()
            manager = SessionManager(settings, store, notifier, wechat)
            await manager.initialize()
            gateway = GatewayServer(settings, manager)
            await gateway.start()
            app.state.store = store
            app.state.manager = manager
            app.state.notifier = notifier
            app.state.wechat = wechat
            app.state.gateway = gateway
            heartbeat = asyncio.create_task(_heartbeat_loop(manager))
            yield
        finally:
            if heartbeat is not None:
                heartbeat.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await heartbeat
            if gateway is not None:
                await gateway.stop()
            if manager is not None:
                await manager.shutdown()
            if notifier is not None:
                await notifier.close()
            if wechat is not None:
                await wechat.close()
            store.close()

    app = FastAPI(
        title="ECG-IoT Backend",
        version="2.0.0",
        description="STM32F429 ECG telemetry gateway, account RBAC, notification subscriptions and providers",
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.store = None
    app.state.manager = None
    app.state.notifier = None
    app.state.wechat = None
    app.state.gateway = None

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins or ["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Disposition"],
    )

    # -- auth ---------------------------------------------------------- #
    @app.get("/api/auth/config")
    async def auth_config(request: Request) -> dict[str, Any]:
        settings_ = request.app.state.settings
        return {
            "allow_register": bool(settings_.allow_register),
            "wechat_configured": settings_.wechat_bind_configured,
        }

    @app.post("/api/auth/register")
    async def register(body: RegisterBody, request: Request) -> dict[str, Any]:
        settings_ = request.app.state.settings
        store = _store(request)
        if not settings_.allow_register:
            raise HTTPException(status_code=403, detail="注册已关闭")
        username = _validate_username(body.username)
        if store.get_user_by_username(username) is not None:
            raise HTTPException(status_code=409, detail="用户名已存在")
        display_name = (body.display_name or "").strip() or username
        try:
            user = store.create_user(
                username, hash_password(body.password), display_name
            )
        except DuplicateError as exc:
            raise HTTPException(status_code=409, detail="用户名已存在") from exc
        return _token_response(user, settings_)

    @app.post("/api/auth/login")
    async def login(body: LoginBody, request: Request) -> dict[str, Any]:
        store = _store(request)
        user = store.get_user_by_username(body.username.strip())
        if user is None or not verify_password(body.password, user.get("password_hash")):
            raise HTTPException(status_code=401, detail="用户名或密码错误")
        return _token_response(user, request.app.state.settings)

    @app.get("/api/auth/me")
    async def auth_me(
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        return {"authenticated": True, "user": user_to_item(user)}

    @app.post("/api/auth/change-password")
    async def change_password(
        body: ChangePasswordBody,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        if not verify_password(body.old_password, user.get("password_hash")):
            raise HTTPException(status_code=400, detail="原密码错误")
        _store(request).update_user_password(
            int(user["id"]), hash_password(body.new_password)
        )
        return {"ok": True}

    # -- WeChat Mini Program binding / quick login ---------------------- #
    @app.get("/api/auth/wechat/status")
    async def wechat_status(
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        row = _store(request).get_wechat_binding_by_user(int(user["id"]))
        return binding_to_status(request.app.state.settings, row)

    @app.post("/api/auth/wechat/bind")
    async def wechat_bind(
        body: WeChatBindBody,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        settings_ = request.app.state.settings
        store = _store(request)
        try:
            session_data = await request.app.state.wechat.jscode2session(body.code)
        except WeChatError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail=exc.detail
            ) from exc
        try:
            row = store.upsert_wechat_binding(
                int(user["id"]),
                session_data["openid"],
                unionid=session_data.get("unionid"),
                push_enabled=body.push_enabled,
                force=body.force,
            )
        except DuplicateError as exc:
            raise HTTPException(
                status_code=409,
                detail="该微信已绑定其他账号；如需转移请确认后使用强制绑定",
            ) from exc
        return binding_to_status(settings_, row)

    @app.put("/api/auth/wechat/push")
    @app.patch("/api/auth/wechat/bind")
    async def wechat_bind_toggle(
        body: WeChatPushToggleBody,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        uid = int(user["id"])
        binding = store.get_wechat_binding_by_user(uid)
        if binding is None:
            raise HTTPException(status_code=404, detail="尚未绑定微信账号")
        if body.push_enabled:
            # Enabling (or re-authorising) always needs proof of the WeChat
            # identity.  Disabling is always allowed without a code.
            if not body.code:
                raise HTTPException(
                    status_code=422, detail="请提供微信登录凭证"
                )
            try:
                identity = await request.app.state.wechat.jscode2session(body.code)
            except WeChatError as exc:
                raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
            if binding["openid"] != identity["openid"]:
                raise HTTPException(status_code=409, detail="当前微信与已绑定的微信不一致")
        row = store.update_wechat_preferences(uid, push_enabled=body.push_enabled)
        if row is None:
            raise HTTPException(status_code=404, detail="尚未绑定微信账号")
        return binding_to_status(request.app.state.settings, row)

    @app.patch("/api/auth/wechat/preferences")
    async def wechat_preferences(
        body: WeChatPreferencesBody,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        """Update the WeChat push scope / pause pushes.

        Enabling ``push_enabled`` here needs a fresh ``code`` (the Mini Program
        normally uses ``PUT /api/auth/wechat/push`` after the user grants the
        one-time subscription); plain PATCH may only pause or change scope.
        """
        if body.scope is None and body.push_enabled is None:
            raise HTTPException(status_code=422, detail="至少需要修改一个字段")
        store = _store(request)
        uid = int(user["id"])
        binding = store.get_wechat_binding_by_user(uid)
        if binding is None:
            raise HTTPException(status_code=404, detail="尚未绑定微信账号")
        if body.push_enabled:
            if not body.code:
                raise HTTPException(
                    status_code=422,
                    detail="开启微信推送需要提供 wx.login 凭证 code",
                )
            try:
                identity = await request.app.state.wechat.jscode2session(body.code)
            except WeChatError as exc:
                raise HTTPException(
                    status_code=exc.status_code, detail=exc.detail
                ) from exc
            if binding["openid"] != identity["openid"]:
                raise HTTPException(
                    status_code=409, detail="当前微信与已绑定的微信不一致"
                )
        row = store.update_wechat_preferences(
            uid, scope=body.scope, push_enabled=body.push_enabled
        )
        if row is None:
            raise HTTPException(status_code=404, detail="尚未绑定微信账号")
        return binding_to_status(request.app.state.settings, row)

    @app.delete("/api/auth/wechat/bind")
    async def wechat_unbind(
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        _store(request).delete_wechat_binding(int(user["id"]))
        return {"ok": True, "bound": False}

    @app.post("/api/auth/wechat/login")
    async def wechat_login(
        body: WeChatLoginBody, request: Request
    ) -> dict[str, Any]:
        settings_ = request.app.state.settings
        store = _store(request)
        try:
            session_data = await request.app.state.wechat.jscode2session(body.code)
        except WeChatError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail=exc.detail
            ) from exc
        binding = store.get_wechat_binding_by_openid(session_data["openid"])
        if binding is None:
            raise HTTPException(status_code=404, detail="该微信尚未绑定账号")
        user_row = store.get_user(int(binding["user_id"]))
        if user_row is None:
            raise HTTPException(status_code=404, detail="绑定的账号不存在或已被删除")
        return {
            **_token_response(user_row, settings_),
            "wechat": binding_to_status(settings_, binding),
        }

    @app.post("/api/auth/wechat/test")
    async def wechat_test(
        request: Request,
        body: WeChatTestBody | None = None,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        manager = _manager(request)
        wechat = request.app.state.wechat
        if wechat is None or not wechat.push_configured:
            raise HTTPException(status_code=503, detail="服务端未配置微信订阅消息")
        row = store.get_wechat_binding_by_user(int(user["id"]))
        if row is None:
            raise HTTPException(status_code=404, detail="尚未绑定微信账号")
        device_id = body.device_id if body is not None else None
        message = _compose_test_message(manager, store, user, device_id)
        return await wechat.send_subscribe_message(
            openid=str(row["openid"]),
            user_id=int(user["id"]),
            context=message["context"],
            device_id=device_id,
            event_kind="test",
            state="test",
            event_id=None,
        )

    # -- health / overview --------------------------------------------- #
    @app.get("/api/health")
    async def health(request: Request) -> dict[str, Any]:
        manager = _manager(request)
        return {
            "ok": True,
            "ts_ms": manager.now_ms(),
            "devices_online": manager.online_count(),
            "devices_total": len(manager.sessions),
        }

    @app.get("/api/status")
    async def status(
        request: Request,
        device: str | None = Query(default=None),
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        manager = _manager(request)
        if device:
            ensure_device_role(_store(request), user, device, "viewer")
            session = _session_or_404(manager, device)
            return manager.build_snapshot(session, user)
        return {"devices": manager.snapshots(user)}

    # -- devices ------------------------------------------------------- #
    @app.get("/api/devices")
    async def list_devices(
        request: Request,
        compact: bool = False,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        manager = _manager(request)
        if not compact:
            return {"devices": manager.snapshots(user)}
        devices = []
        for session in manager.sessions.values():
            role = manager.role_for_session(session, user)
            if role is not None:
                devices.append({
                    "device_id": session.device_id,
                    "bed_name": session.bed_name,
                    "my_role": role,
                    "online": bool(session.online),
                })
        return {"devices": devices}

    @app.post("/api/devices", status_code=201)
    async def add_device(
        request: Request,
        body: DeviceCreateBody | None = None,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        settings_ = request.app.state.settings
        store = _store(request)
        manager = _manager(request)
        body = body or DeviceCreateBody()
        device_id = (body.device_id or "").strip()
        if device_id:
            if not DEVICE_ID_RE.match(device_id):
                raise HTTPException(status_code=422, detail="设备 ID 格式不合法")
            if store.get_device(device_id) is not None:
                raise HTTPException(status_code=409, detail="设备 ID 已存在")
        else:
            device_id = _generate_device_id(store)
        bed_name = (body.bed_name or "").strip() or default_bed_name(device_id)
        patient_note = (body.patient_note or "").strip()
        iotda = _body_iotda(body)
        device_token = secrets.token_hex(16)
        if body.pair_code is not None:
            # Pair first: a device that times out or fails its EEPROM write must
            # never leave a zombie row behind.
            pair_code = _pair_code_or_422(body.pair_code)
            try:
                payload = protocol.validate_pair_config(
                    device_id=device_id,
                    token=device_token,
                    **iotda,
                )
            except protocol.ProtocolError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            try:
                await manager.push_pair_config(
                    pair_code,
                    device_id=payload["device_id"],
                    token=payload["token"],
                    iotda_host=payload["iotda_host"],
                    iotda_port=payload["iotda_port"],
                    iotda_device_id=payload["iotda_device_id"],
                    iotda_secret=payload["iotda_secret"],
                    timeout_s=settings_.pair_timeout_s,
                )
            except PairingError as exc:
                raise HTTPException(
                    status_code=exc.status_code, detail=exc.detail
                ) from exc
        try:
            store.create_device(
                device_id,
                bed_name,
                patient_note,
                default_config=default_config(),
                device_token=device_token,
                owner_user_id=int(user["id"]),
                **_iotda_storage(iotda),
            )
        except Exception as exc:
            raise HTTPException(status_code=409, detail="设备 ID 已存在") from exc
        with contextlib.suppress(DuplicateError):
            store.add_member(device_id, int(user["id"]), "owner")
        session = await manager.register_device(device_id, device_token)
        return {
            "device": manager.build_snapshot(session, user),
            "device_token": device_token,
        }

    @app.get("/api/devices/{device_id}")
    async def get_device(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> dict[str, Any]:
        manager = _manager(request)
        session = _session_or_404(manager, device_id)
        snapshot = manager.build_snapshot(session, ctx["user"])
        snapshot["active_events"] = manager.active_event_items(device_id)
        return snapshot

    @app.patch("/api/devices/{device_id}")
    async def patch_device(
        device_id: str,
        body: DevicePatchBody,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("manager")),
    ) -> dict[str, Any]:
        iotda_provided = [
            key for key in IOTDA_FIELDS if key in body.model_fields_set
        ]
        if iotda_provided and ctx["role"] != "owner":
            raise HTTPException(
                status_code=403, detail="只有设备拥有者可以修改华为云配置"
            )
        if body.bed_name is None and body.patient_note is None and not iotda_provided:
            raise HTTPException(status_code=422, detail="至少需要修改一个字段")
        manager = _manager(request)
        if body.bed_name is not None or body.patient_note is not None:
            await manager.update_device_names(
                device_id, body.bed_name, body.patient_note
            )
        if iotda_provided:
            iotda = _merge_iotda(body, ctx["device"])
            await manager.update_device_iotda(device_id, _iotda_storage(iotda))
        session = _session_or_404(manager, device_id)
        return manager.build_snapshot(session, ctx["user"])

    @app.delete("/api/devices/{device_id}")
    async def delete_device(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("owner")),
    ) -> dict[str, Any]:
        await _manager(request).unregister_device(device_id)
        _store(request).delete_device(device_id)
        return {"ok": True}

    @app.post("/api/devices/{device_id}/pair")
    async def pair_device(
        device_id: str,
        body: DevicePairBody,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("owner")),
    ) -> dict[str, Any]:
        settings_ = request.app.state.settings
        manager = _manager(request)
        device = ctx["device"]
        pair_code = _pair_code_or_422(body.pair_code)
        iotda = _merge_iotda(body, device)
        device_token = str(device.get("device_token") or "")
        if body.rotate_token or not device_token:
            device_token = secrets.token_hex(16)
        try:
            payload = protocol.validate_pair_config(
                device_id=device_id,
                token=device_token,
                **iotda,
            )
        except protocol.ProtocolError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        try:
            pairing = await manager.push_pair_config(
                pair_code,
                device_id=payload["device_id"],
                token=payload["token"],
                iotda_host=payload["iotda_host"],
                iotda_port=payload["iotda_port"],
                iotda_device_id=payload["iotda_device_id"],
                iotda_secret=payload["iotda_secret"],
                timeout_s=settings_.pair_timeout_s,
            )
        except PairingError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail=exc.detail
            ) from exc
        if device_token != str(device.get("device_token") or ""):
            await manager.rotate_token(device_id, device_token)
        await manager.update_device_iotda(device_id, _iotda_storage(iotda))
        session = manager.get(device_id)
        if session is None:
            session = await manager.register_device(device_id)
        return {
            "device": manager.build_snapshot(session, ctx["user"]),
            "pairing": pairing,
        }

    @app.get("/api/devices/{device_id}/credentials")
    async def device_credentials(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("owner")),
    ) -> dict[str, Any]:
        device = _store(request).get_device(device_id) or {}
        return {
            "device_id": device_id,
            "device_token": device.get("device_token"),
            "tcp_port": _tcp_port(request),
            "iotda_host": device.get("iotda_host") or "",
            "iotda_port": int(device.get("iotda_port") or 1883),
            "iotda_device_id": device.get("iotda_device_id") or "",
            "iotda_secret": device.get("iotda_secret") or "",
            "iotda_configured": iotda_configured(device),
        }

    @app.post("/api/devices/{device_id}/rotate-token")
    async def rotate_token(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("owner")),
    ) -> dict[str, Any]:
        new_token = secrets.token_hex(16)
        await _manager(request).rotate_token(device_id, new_token)
        return {"device_id": device_id, "device_token": new_token}

    # -- family sharing (members) -------------------------------------- #
    @app.get("/api/devices/{device_id}/members")
    async def list_members(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("manager")),
    ) -> dict[str, Any]:
        rows = _store(request).list_members(device_id)
        return {"members": [member_to_item(row) for row in rows]}

    @app.post("/api/devices/{device_id}/members", status_code=201)
    async def add_member(
        device_id: str,
        body: MemberCreateBody,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("owner")),
    ) -> dict[str, Any]:
        store = _store(request)
        target = store.get_user_by_username(body.username.strip())
        if target is None:
            raise HTTPException(status_code=404, detail="账号不存在")
        if store.get_member(device_id, int(target["id"])) is not None:
            raise HTTPException(status_code=409, detail="该账号已是设备成员")
        try:
            store.add_member(device_id, int(target["id"]), body.role)
        except DuplicateError as exc:
            raise HTTPException(status_code=409, detail="该账号已是设备成员") from exc
        await _manager(request).refresh_members(device_id)
        member = store.get_member(device_id, int(target["id"])) or {}
        member.update(
            username=target.get("username"), display_name=target.get("display_name")
        )
        return member_to_item(member)

    @app.patch("/api/devices/{device_id}/members/{target_user_id}")
    async def patch_member(
        device_id: str,
        target_user_id: int,
        body: MemberPatchBody,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("owner")),
    ) -> dict[str, Any]:
        store = _store(request)
        member = store.get_member(device_id, int(target_user_id))
        if member is None:
            raise HTTPException(status_code=404, detail="成员不存在")
        if member.get("role") == "owner":
            raise HTTPException(status_code=403, detail="不可修改拥有者角色")
        store.update_member_role(device_id, int(target_user_id), body.role)
        await _manager(request).refresh_members(device_id)
        updated = store.get_member(device_id, int(target_user_id)) or {}
        user = store.get_user(int(target_user_id)) or {}
        updated.update(
            username=user.get("username"), display_name=user.get("display_name")
        )
        return member_to_item(updated)

    @app.delete("/api/devices/{device_id}/members/{target_user_id}")
    async def remove_member(
        device_id: str,
        target_user_id: int,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        _device, role = ensure_device_role(store, user, device_id, "viewer")
        member = store.get_member(device_id, int(target_user_id))
        if member is None:
            raise HTTPException(status_code=404, detail="成员不存在")
        if member.get("role") == "owner":
            raise HTTPException(status_code=403, detail="不可移除设备拥有者")
        if role != "owner" and int(target_user_id) != int(user["id"]):
            raise HTTPException(status_code=403, detail="只有拥有者可以移除其他成员")
        store.remove_member(device_id, int(target_user_id))
        await _manager(request).refresh_members(device_id)
        return {"ok": True}

    # -- temporary read-only share links ------------------------------- #
    @app.get("/api/devices/{device_id}/shares")
    async def list_shares(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("manager")),
    ) -> dict[str, Any]:
        rows = _store(request).list_shares(device_id)
        return {"shares": [share_to_item(row) for row in rows]}

    @app.post("/api/devices/{device_id}/shares", status_code=201)
    async def create_share(
        device_id: str,
        request: Request,
        body: ShareCreateBody | None = None,
        ctx: dict[str, Any] = Depends(require_device_role("manager")),
    ) -> dict[str, Any]:
        store = _store(request)
        body = body or ShareCreateBody()
        now = _manager(request).now_ms()
        expires_at_ms = (
            now + int(body.ttl_hours) * 3600 * 1000 if body.ttl_hours else None
        )
        token = _generate_share_token(store)
        row = store.create_share(
            device_id,
            token,
            body.label.strip(),
            str(ctx["user"]["username"]),
            expires_at_ms=expires_at_ms,
        )
        return share_to_item(row)

    @app.delete("/api/devices/{device_id}/shares/{share_id}")
    async def revoke_share(
        device_id: str,
        share_id: int,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("manager")),
    ) -> dict[str, Any]:
        store = _store(request)
        existing = store.get_share(int(share_id))
        if existing is None or existing.get("device_id") != device_id:
            raise HTTPException(status_code=404, detail="分享链接不存在")
        store.revoke_share(device_id, int(share_id))
        return {"ok": True}

    # -- public share endpoints (no login) ----------------------------- #
    @app.get("/api/share/{share_token}")
    async def public_share(share_token: str, request: Request) -> dict[str, Any]:
        store = _store(request)
        manager = _manager(request)
        now = manager.now_ms()
        share = _share_or_http_error(store, share_token, now)
        store.increment_share_view(int(share["id"]), now)
        device_id = str(share["device_id"])
        session = _session_or_404(manager, device_id)
        snapshot = _sanitize_share_snapshot(manager.build_snapshot(session, None))
        active = manager.active_event_items(device_id)
        return {
            "share": {
                "label": share.get("label") or "",
                "expires_at_ms": share.get("expires_at_ms"),
                "device_id": device_id,
            },
            "device": snapshot,
            "active_events": active,
        }

    @app.get("/api/share/{share_token}/vitals")
    async def public_share_vitals(
        share_token: str,
        request: Request,
        from_: int | None = Query(default=None, alias="from"),
        to: int | None = Query(default=None),
        limit: int = Query(default=3600, ge=1, le=100_000),
    ) -> list[dict[str, Any]]:
        store = _store(request)
        manager = _manager(request)
        share = _share_or_http_error(store, share_token, manager.now_ms())
        device_id = str(share["device_id"])
        if manager.get(device_id) is None:
            raise HTTPException(status_code=404, detail="设备不存在")
        now = manager.now_ms()
        from_ms = parse_time_ms(from_, now - 3600 * 1000)
        to_ms = parse_time_ms(to, now)
        if from_ms > to_ms:
            raise HTTPException(status_code=422, detail="from 不能晚于 to")
        rows = await asyncio.to_thread(
            store.query_vitals, device_id, from_ms, to_ms, limit
        )
        return [vitals_to_item(row) for row in rows]

    @app.get("/api/share/{share_token}/events")
    async def public_share_events(
        share_token: str,
        request: Request,
        from_: int | None = Query(default=None, alias="from"),
        to: int | None = Query(default=None),
        kind: str | None = Query(default=None),
        severity: str | None = Query(default=None),
        state: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=1000),
    ) -> list[dict[str, Any]]:
        store = _store(request)
        manager = _manager(request)
        share = _share_or_http_error(store, share_token, manager.now_ms())
        device_id = str(share["device_id"])
        if manager.get(device_id) is None:
            raise HTTPException(status_code=404, detail="设备不存在")
        now = manager.now_ms()
        rows = await asyncio.to_thread(
            store.list_events,
            device_id,
            from_ms=parse_time_ms(from_, now - 24 * 3600 * 1000),
            to_ms=parse_time_ms(to, now),
            kind=kind,
            severity=severity,
            state=state,
            limit=limit,
        )
        return [event_to_item(row, now) for row in rows]

    @app.get("/api/share/{share_token}/events/{event_id}/replay")
    async def public_share_replay(
        share_token: str, event_id: int, request: Request
    ) -> dict[str, Any]:
        store = _store(request)
        manager = _manager(request)
        share = _share_or_http_error(store, share_token, manager.now_ms())
        row = await asyncio.to_thread(store.get_event, int(event_id))
        if row is None or row.get("device_id") != share.get("device_id"):
            raise HTTPException(status_code=404, detail="事件不存在")
        await manager.ensure_event_wave_by_id(str(row["device_id"]), int(event_id))
        row = await asyncio.to_thread(store.get_event, int(event_id)) or row
        return _replay_payload(store, manager, row)
    # -- personal notification settings -------------------------------- #
    @app.get("/api/devices/{device_id}/notify-settings")
    async def get_notify_settings(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> dict[str, Any]:
        store = _store(request)
        row = store.get_notify_subscription(
            int(ctx["user"]["id"]), device_id
        )
        return notify_subscription_to_item(
            row,
            device_id=device_id,
            offline_threshold_s=request.app.state.settings.offline_guard_s,
        )

    @app.put("/api/devices/{device_id}/notify-settings")
    async def put_notify_settings(
        device_id: str,
        body: NotifySettingsBody,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> dict[str, Any]:
        store = _store(request)
        fields = _notify_settings_fields(body)
        row = store.upsert_notify_subscription(
            int(ctx["user"]["id"]), device_id, fields
        )
        return notify_subscription_to_item(
            row,
            device_id=device_id,
            offline_threshold_s=request.app.state.settings.offline_guard_s,
        )

    # -- notification channels ----------------------------------------- #
    @app.get("/api/notify-channels")
    async def list_channels(
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        rows = store.list_channels(int(user["id"]))
        binding = store.get_wechat_binding_by_user(int(user["id"]))
        return {
            "wechat": binding_to_status(request.app.state.settings, binding),
            "channels": [notify_channel_to_item(row) for row in rows],
        }

    @app.post("/api/notify-channels", status_code=201)
    async def create_channel(
        body: NotifyChannelBody,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        fields = body.model_dump()
        fields["target"] = _validate_channel_target(
            fields["provider"], fields["target"]
        )
        row = _store(request).create_channel(int(user["id"]), fields)
        return notify_channel_to_item(row)

    @app.put("/api/notify-channels/{channel_id}")
    async def update_channel(
        channel_id: int,
        body: NotifyChannelBody,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        _owned_channel(store, int(channel_id), int(user["id"]))
        fields = body.model_dump()
        fields["target"] = _validate_channel_target(
            fields["provider"], fields["target"]
        )
        row = store.update_channel(int(channel_id), fields)
        return notify_channel_to_item(row)

    @app.delete("/api/notify-channels/{channel_id}")
    async def delete_channel(
        channel_id: int,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        _owned_channel(store, int(channel_id), int(user["id"]))
        store.delete_channel(int(channel_id))
        return {"ok": True}

    @app.post("/api/notify-channels/{channel_id}/test")
    async def test_channel(
        channel_id: int,
        request: Request,
        body: ChannelTestBody | None = None,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        manager = _manager(request)
        channel = _owned_channel(store, int(channel_id), int(user["id"]))
        device_id = body.device_id if body is not None else None
        message = _compose_test_message(manager, store, user, device_id)
        result = await request.app.state.notifier.test_channel(
            channel, message, device_id=device_id
        )
        return {
            "ok": result["ok"],
            "status_code": result["status_code"],
            "latency_ms": result["latency_ms"],
            "response_preview": result["response_preview"],
            "message_preview": result["message_preview"],
            "error": result["error"],
        }


    @app.get("/api/notify-logs")
    async def notify_logs(
        request: Request,
        channel_id: int | None = Query(default=None),
        device_id: str | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=500),
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        rows = _store(request).list_notify_logs(
            int(user["id"]), channel_id=channel_id, device_id=device_id, limit=limit
        )
        return {"logs": [notify_log_to_item(row) for row in rows]}

    # -- vitals / events ----------------------------------------------- #
    @app.get("/api/devices/{device_id}/history")
    async def get_history(
        device_id: str,
        request: Request,
        hours: int = Query(default=1, ge=1, le=24),
        include_events: bool = True,
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> dict[str, Any]:
        manager = _manager(request)
        _session_or_404(manager, device_id)
        store = _store(request)
        now = manager.now_ms()
        step = hours * 30_000
        start = now + 1 - 120 * step
        buckets = await asyncio.to_thread(
            store.heart_rate_buckets, device_id, start, now + 1, step
        )
        points: list[float | None] = [None] * 120
        count = total = 0
        for row in buckets:
            n, value = int(row["n"]), int(row["total"])
            points[int(row["bucket_no"])] = round(value / n, 1)
            count += n
            total += value
        result = {
            "from_ms": start,
            "to_ms": now,
            "step_ms": step,
            "points": points,
            "mean": round(total / count, 1) if count else None,
            "min": min((row["low_hr"] for row in buckets), default=None),
            "max": max((row["high_hr"] for row in buckets), default=None),
        }
        if include_events:
            events = await asyncio.to_thread(
                store.list_events, device_id, from_ms=start, to_ms=now, limit=51
            )
            result["events"] = [event_to_item(row, now) for row in events[:50]]
            result["more_events"] = len(events) > 50
        return result

    @app.get("/api/devices/{device_id}/vitals")
    async def get_vitals(
        device_id: str,
        request: Request,
        from_: int | None = Query(default=None, alias="from"),
        to: int | None = Query(default=None),
        limit: int = Query(default=3600, ge=1, le=100_000),
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> list[dict[str, Any]]:
        manager = _manager(request)
        _session_or_404(manager, device_id)
        now = manager.now_ms()
        from_ms = parse_time_ms(from_, now - 3600 * 1000)
        to_ms = parse_time_ms(to, now)
        if from_ms > to_ms:
            raise HTTPException(status_code=422, detail="from 不能晚于 to")
        rows = await asyncio.to_thread(
            _store(request).query_vitals, device_id, from_ms, to_ms, limit
        )
        return [vitals_to_item(row) for row in rows]

    @app.get("/api/devices/{device_id}/events")
    async def get_device_events(
        device_id: str,
        request: Request,
        from_: int | None = Query(default=None, alias="from"),
        to: int | None = Query(default=None),
        kind: str | None = Query(default=None),
        severity: str | None = Query(default=None),
        state: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=1000),
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> list[dict[str, Any]]:
        manager = _manager(request)
        _session_or_404(manager, device_id)
        now = manager.now_ms()
        rows = await asyncio.to_thread(
            _store(request).list_events,
            device_id,
            from_ms=parse_time_ms(from_, now - 24 * 3600 * 1000),
            to_ms=parse_time_ms(to, now),
            kind=kind,
            severity=severity,
            state=state,
            limit=limit,
        )
        return [event_to_item(row, now) for row in rows]

    @app.get("/api/events")
    async def get_events(
        request: Request,
        device: str | None = Query(default=None),
        from_: int | None = Query(default=None, alias="from"),
        to: int | None = Query(default=None),
        kind: str | None = Query(default=None),
        severity: str | None = Query(default=None),
        state: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=1000),
        user: dict[str, Any] = Depends(get_current_user),
    ) -> list[dict[str, Any]]:
        store = _store(request)
        manager = _manager(request)
        now = manager.now_ms()
        allowed: list[str] | None = None
        if device is not None:
            ensure_device_role(store, user, device, "viewer")
            allowed = [device]
        else:
            allowed = _device_ids_for_store(store, manager, user)
            if not allowed:
                return []
        rows = await asyncio.to_thread(
            store.list_events,
            None,
            device_ids=allowed,
            from_ms=parse_time_ms(from_, now - 24 * 3600 * 1000),
            to_ms=parse_time_ms(to, now),
            kind=kind,
            severity=severity,
            state=state,
            limit=limit,
        )
        return [event_to_item(row, now) for row in rows]

    @app.get("/api/events/{event_id}/replay")
    async def replay_event(
        event_id: int,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        row = await asyncio.to_thread(store.get_event, int(event_id))
        if row is None:
            raise HTTPException(status_code=404, detail="事件不存在")
        device, role = ensure_device_role(store, user, str(row.get("device_id")), "viewer")
        manager = _manager(request)
        await manager.ensure_event_wave_by_id(str(row["device_id"]), int(event_id))
        refreshed = await asyncio.to_thread(store.get_event, int(event_id))
        item = refreshed or row
        return {
            **_replay_payload(store, manager, item),
            "event": event_to_item(item, manager.now_ms()),
            "my_role": role,
            "bed_name": device.get("bed_name"),
        }

    @app.post("/api/events/{event_id}/ack")
    async def ack_event(
        event_id: int,
        request: Request,
        body: AckBody | None = None,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store = _store(request)
        body = body or AckBody()
        row = await asyncio.to_thread(store.get_event, int(event_id))
        if row is None:
            raise HTTPException(status_code=404, detail="事件不存在")
        ensure_device_role(store, user, str(row.get("device_id")), "manager")
        ack_by = (body.ack_by or "").strip() or str(
            user.get("display_name") or user.get("username")
        )
        updated, cmd = await _manager(request).ack_event(event_id, ack_by, body.note)
        if updated is None:
            raise HTTPException(status_code=404, detail="事件不存在")
        return {
            "event": event_to_item(updated, _manager(request).now_ms()),
            "cmd": cmd,
        }

    # -- configuration shadow ------------------------------------------ #
    @app.get("/api/devices/{device_id}/config")
    async def get_config(
        device_id: str,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> dict[str, Any]:
        session = _session_or_404(_manager(request), device_id)
        return session.config_shadow()

    @app.put("/api/devices/{device_id}/config")
    async def put_config(
        device_id: str,
        body: ConfigUpdateBody,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("manager")),
    ) -> dict[str, Any]:
        manager = _manager(request)
        session = _session_or_404(manager, device_id)
        patch = body.model_dump(exclude_unset=True, exclude_none=True)
        merged = dict(session.desired_config or default_config())
        merged.update(patch)
        if int(merged.get("thr_low", 0)) >= int(merged.get("thr_high", 0)):
            raise HTTPException(status_code=422, detail="thr_low 必须小于 thr_high")
        if float(merged.get("temp_low", 0)) >= float(merged.get("temp_high", 0)):
            raise HTTPException(status_code=422, detail="temp_low 必须小于 temp_high")
        shadow, cmd = await manager.update_config(
            device_id,
            patch,
            str(ctx["user"].get("display_name") or ctx["user"].get("username")),
        )
        return {"config_shadow": shadow, "cmd": cmd}

    # -- commands / audit ---------------------------------------------- #
    @app.post("/api/devices/{device_id}/cmd")
    async def post_cmd(
        device_id: str,
        body: CmdBody,
        request: Request,
        ctx: dict[str, Any] = Depends(require_device_role("manager")),
    ) -> dict[str, Any]:
        manager = _manager(request)
        _session_or_404(manager, device_id)
        operator = str(
            ctx["user"].get("display_name") or ctx["user"].get("username")
        )
        params = dict(body.params or {})
        if body.op == "sos_ack":
            params.setdefault("ack_by", operator)
            params.setdefault("note", "医护已响应")
        return await manager.send_command(
            device_id, body.op, params, operator=operator
        )

    @app.get("/api/devices/{device_id}/cmds")
    async def get_cmds(
        device_id: str,
        request: Request,
        limit: int = Query(default=50, ge=1, le=500),
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> list[dict[str, Any]]:
        _session_or_404(_manager(request), device_id)
        rows = await asyncio.to_thread(
            _store(request).list_cmds, device_id, limit
        )
        return [cmd_to_item(row) for row in rows]

    @app.get("/api/devices/{device_id}/links")
    async def get_links(
        device_id: str,
        request: Request,
        limit: int = Query(default=50, ge=1, le=500),
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> list[dict[str, Any]]:
        _session_or_404(_manager(request), device_id)
        rows = await asyncio.to_thread(
            _store(request).list_link_logs, device_id, limit
        )
        return [link_to_item(row) for row in rows]

    # -- CSV export ---------------------------------------------------- #
    @app.get("/api/devices/{device_id}/export.csv")
    async def export_csv(
        device_id: str,
        request: Request,
        from_: int | None = Query(default=None, alias="from"),
        to: int | None = Query(default=None),
        ctx: dict[str, Any] = Depends(require_device_role("viewer")),
    ) -> Any:
        from fastapi import Response

        manager = _manager(request)
        _session_or_404(manager, device_id)
        now = manager.now_ms()
        from_ms = parse_time_ms(from_, now - 3600 * 1000)
        to_ms = parse_time_ms(to, now)
        if from_ms > to_ms:
            raise HTTPException(status_code=422, detail="from 不能晚于 to")
        rows = await asyncio.to_thread(
            _store(request).query_vitals, device_id, from_ms, to_ms, 100_000
        )
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(
            [
                "timestamp_ms",
                "iso_time",
                "device",
                "hr_bpm",
                "rr_ms",
                "sqi",
                "posture",
                "motion_score",
                "temp_c",
                "humi_pct",
                "press_hpa",
                "lux",
                "env_level",
                "net",
                "source",
            ]
        )
        for row in rows:
            t_ms = int(row.get("t_ms") or 0)
            dt = datetime.fromtimestamp(t_ms / 1000.0, tz=timezone.utc)
            iso = dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t_ms % 1000:03d}Z"
            writer.writerow(
                [
                    t_ms,
                    iso,
                    device_id,
                    row.get("hr"),
                    row.get("rr_ms"),
                    row.get("sqi"),
                    row.get("posture"),
                    row.get("motion_score"),
                    row.get("temp_c"),
                    row.get("humi_pct"),
                    row.get("press_hpa"),
                    row.get("lux"),
                    row.get("env_level"),
                    row.get("net"),
                    row.get("source"),
                ]
            )
        payload = b"\xef\xbb\xbf" + output.getvalue().encode("utf-8")
        return Response(
            content=payload,
            media_type="text/csv; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="ecg-{device_id}-vitals.csv"'
            },
        )

    # -- WebSocket: single bed ----------------------------------------- #
    @app.websocket("/ws/devices/{device_id}")
    async def ws_device(
        websocket: WebSocket,
        device_id: str,
        token: str | None = Query(default=None),
    ) -> None:
        manager: SessionManager = websocket.app.state.manager
        store: Store = websocket.app.state.store
        settings_ = websocket.app.state.settings
        await websocket.accept()
        user = await asyncio.to_thread(
            verify_ws_token, token, settings_.jwt_secret, store
        )
        if user is None:
            await websocket.close(code=4401, reason="unauthorized")
            return
        session = manager.get(device_id)
        if session is None or manager.role_for_session(session, user) is None:
            await websocket.close(code=4403, reason="forbidden")
            return
        queue = manager.broadcaster.subscribe_device(device_id)
        try:
            await _send_json(
                websocket,
                {
                    "type": "snapshot",
                    "device": manager.build_snapshot(session, user),
                    "active_events": manager.active_event_items(device_id),
                    "backlog": session.backlog(10.0),
                },
            )
            await _run_ws_session(
                websocket, queue, _device_filter(manager, user, device_id)
            )
        except WebSocketDisconnect:
            pass
        finally:
            manager.broadcaster.unsubscribe_device(device_id, queue)

    # -- WebSocket: ward overview -------------------------------------- #
    @app.websocket("/ws/ward")
    async def ws_ward(
        websocket: WebSocket, token: str | None = Query(default=None)
    ) -> None:
        manager: SessionManager = websocket.app.state.manager
        store: Store = websocket.app.state.store
        settings_ = websocket.app.state.settings
        await websocket.accept()
        user = await asyncio.to_thread(
            verify_ws_token, token, settings_.jwt_secret, store
        )
        if user is None:
            await websocket.close(code=4401, reason="unauthorized")
            return
        queue = manager.broadcaster.subscribe_ward()
        try:
            await _send_json(websocket, manager.ward_snapshot_message(user))
            await _run_ws_session(websocket, queue, _ward_filter(manager, user))
        except WebSocketDisconnect:
            pass
        finally:
            manager.broadcaster.unsubscribe_ward(queue)

    # -- WebSocket: public read-only share ----------------------------- #
    @app.websocket("/ws/share/{share_token}")
    async def ws_share(websocket: WebSocket, share_token: str) -> None:
        manager: SessionManager = websocket.app.state.manager
        store: Store = websocket.app.state.store
        await websocket.accept()
        now = manager.now_ms()
        share, reason = _share_lookup(store, share_token, now)
        if reason in ("missing",):
            await websocket.close(code=4404, reason="share not found")
            return
        if reason in ("revoked", "expired"):
            await websocket.close(code=4410, reason="share expired or revoked")
            return
        device_id = str(share.get("device_id"))
        session = manager.get(device_id)
        if session is None:
            await websocket.close(code=4404, reason="device not found")
            return
        store.increment_share_view(int(share["id"]), now)
        queue = manager.broadcaster.subscribe_device(device_id)
        try:
            await _send_json(
                websocket,
                {
                    "type": "snapshot",
                    "device": _sanitize_share_snapshot(
                        manager.build_snapshot(session, None)
                    ),
                    "active_events": manager.active_event_items(device_id),
                    "backlog": session.backlog(10.0),
                },
            )
            await _run_ws_session(websocket, queue, _share_filter(device_id))
        except WebSocketDisconnect:
            pass
        finally:
            manager.broadcaster.unsubscribe_device(device_id, queue)

    return app


# ---------------------------------------------------------------------------
# small app-level helpers
# ---------------------------------------------------------------------------
def _generate_device_id(store: Store) -> str:
    for _ in range(50):
        candidate = f"ecg-{secrets.token_hex(4)}"
        if store.get_device(candidate) is None:
            return candidate
    raise HTTPException(status_code=500, detail="无法生成唯一设备 ID")


def _generate_share_token(store: Store) -> str:
    for _ in range(50):
        candidate = f"shr_{secrets.token_hex(10)}"
        if store.get_share_by_token(candidate) is None:
            return candidate
    raise HTTPException(status_code=500, detail="无法生成唯一分享链接")


def _owned_channel(
    store: Store, channel_id: int, owner_user_id: int
) -> dict[str, Any]:
    channel = store.get_channel(int(channel_id))
    if channel is None:
        raise HTTPException(status_code=404, detail="通知通道不存在")
    if int(channel.get("owner_user_id") or 0) != int(owner_user_id):
        raise HTTPException(status_code=403, detail="只有通道拥有者可以操作")
    return channel
