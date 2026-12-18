"""Runtime configuration for the ECG-IoT backend.

Values are read from ``server/.env`` first and then overridden by real
environment variables (environment always wins).  The well-known names are the
ones documented in ``API_CONTRACT.md``:

    ECG_TCP_HOST, ECG_TCP_PORT, ECG_HTTP_HOST, ECG_HTTP_PORT, ECG_DB_URL,
    ECG_JWT_SECRET, ECG_ALLOW_REGISTER, ECG_ADMIN_USER, ECG_ADMIN_PASS,
    ECG_DEVICES, ECG_WEBHOOK_ALLOW_PRIVATE, ECG_WEBHOOK_TIMEOUT,
    ECG_OFFLINE_GUARD_S, ECG_NOTIFY_BYPASS_COOLDOWN,
    ECG_WECHAT_APPID, ECG_WECHAT_SECRET, ECG_WECHAT_SUBSCRIBE_TEMPLATE_ID,
    ECG_WECHAT_SUBSCRIBE_PAGE, ECG_WECHAT_MINIPROGRAM_STATE,
    ECG_WECHAT_SUBSCRIBE_DATA_JSON, ECG_WECHAT_API_BASE, ECG_WECHAT_TIMEOUT

No devices are provisioned by default: ``ECG_DEVICES`` is an optional
*unclaimed* whitelist only.  Devices are normally created through
``POST /api/devices`` and provisioned over the 6-digit pairing-code flow.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent.parent

DEFAULT_DEVICES = ""
#: Default WeChat subscribe-message slots.  Values are *semantic slot names*
#: resolved by ``build_subscribe_data``; legacy ``#TAG#`` strings keep working.
DEFAULT_WECHAT_SUBSCRIBE_DATA: dict[str, str] = {
    "thing1": "bed_name",
    "thing2": "event_title",
    "thing3": "summary",
    "time4": "time",
}
DEFAULT_WECHAT_SUBSCRIBE_PAGE = "pages/index/index?device_id=#DEVICE_ID#"
WECHAT_MINIPROGRAM_STATES = frozenset({"developer", "trial", "formal"})

_TRUTHY = {"1", "true", "yes", "on", "y", "t"}
_FALSY = {"0", "false", "no", "off", "n", "f", ""}


def _parse_env_file(path: Path) -> dict[str, str]:
    """Parse a tiny ``KEY=VALUE`` dotenv file without external dependencies."""
    values: dict[str, str] = {}
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (FileNotFoundError, OSError):
        return values
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        key, sep, value = line.partition("=")
        if not sep:
            continue
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key] = value
    return values


def _parse_bool(raw: str, default: bool = True) -> bool:
    text = str(raw).strip().lower()
    if text in _TRUTHY:
        return True
    if text in _FALSY:
        return False
    return default


def _parse_devices(raw: str) -> dict[str, str]:
    """Parse the optional ``device-id:token`` whitelist (may be empty)."""
    devices: dict[str, str] = {}
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        device_id, sep, token = item.partition(":")
        device_id = device_id.strip()
        token = token.strip()
        if not sep or not device_id or not token:
            raise ValueError(
                f"ECG_DEVICES entry {item!r} must use the 'device-id:token' form"
            )
        if device_id in devices:
            raise ValueError(f"duplicate device id in ECG_DEVICES: {device_id}")
        devices[device_id] = token
    return devices


def default_bed_name(device_id: str) -> str:
    match = re.search(r"(\d+)$", device_id)
    if match:
        return f"{int(match.group(1)):02d}床"
    return f"{device_id} 床"


@dataclass
class Settings:
    """Fully resolved application settings."""

    base_dir: Path = field(default_factory=lambda: SERVER_DIR)
    tcp_host: str = "0.0.0.0"
    tcp_port: int = 9000
    http_host: str = "127.0.0.1"
    http_port: int = 8010
    #: Optional unclaimed device whitelist (``device_id -> device_token``).
    #: Never populated by default; devices are added/claimed through the API.
    devices: dict[str, str] = field(default_factory=dict)
    db_url: str = "sqlite:///data/ecg.db"

    # account / auth
    jwt_secret: str = "CHANGE_ME_RANDOM_SECRET"
    token_ttl_s: int = 7 * 24 * 3600  # 7 days
    allow_register: bool = True
    admin_user: str | None = None
    admin_pass: str | None = None

    # outbound notification webhooks
    webhook_allow_private: bool = True
    webhook_timeout_s: float = 8.0
    #: Built-in device-offline guard threshold (seconds since last frame).
    offline_guard_s: float = 60.0
    #: Demo/test switch: bypass per-user notification cooldowns entirely.
    notify_bypass_cooldown: bool = False

    # WeChat Mini Program (all optional; blank disables binding / push)
    wechat_appid: str = ""
    wechat_secret: str = ""
    wechat_subscribe_template_id: str = ""
    wechat_subscribe_page: str = DEFAULT_WECHAT_SUBSCRIBE_PAGE
    wechat_miniprogram_state: str = "formal"
    #: Optional JSON object mapping template field keys to ``#TAG#`` strings.
    wechat_subscribe_data_json: str = ""
    wechat_api_base: str = "https://api.weixin.qq.com"
    wechat_timeout_s: float = 8.0

    # protocol tuning
    hello_timeout_s: float = 5.0
    offline_after_s: float = 10.0
    cmd_timeout_s: float = 8.0
    pair_timeout_s: float = 10.0
    wave_half_window_s: float = 5.0
    wave_finalize_grace_ms: int = 800
    #: Live blocks are kept briefly so events straddling the disconnect seam
    #: can still see their pre-outage half; backfill blocks are retained long
    #: enough to repair late events (defaults: 15 min / 72 h).
    wave_live_retention_s: float = 15 * 60.0
    wave_block_retention_s: float = 72 * 3600.0
    wave_prune_interval_s: float = 60.0
    heartbeat_interval_s: float = 1.0
    touch_interval_s: float = 10.0
    cors_origins: list[str] = field(default_factory=lambda: ["*"])

    # ------------------------------------------------------------------ #
    @classmethod
    def load(cls, env_path: str | Path | None = None) -> "Settings":
        base = SERVER_DIR
        path = Path(env_path) if env_path is not None else base / ".env"
        file_values = _parse_env_file(path)

        def get(key: str, default: str) -> str:
            if key in os.environ:
                return os.environ[key]
            return file_values.get(key, default)

        def get_int(key: str, default: int) -> int:
            raw = get(key, str(default)).strip()
            try:
                return int(raw)
            except ValueError as exc:
                raise ValueError(f"{key} must be an integer, got {raw!r}") from exc

        def get_float(key: str, default: float) -> float:
            raw = get(key, str(default)).strip()
            try:
                return float(raw)
            except ValueError as exc:
                raise ValueError(f"{key} must be a number, got {raw!r}") from exc

        origins_raw = get("ECG_CORS_ORIGINS", "*").strip()
        origins = [item.strip() for item in origins_raw.split(",") if item.strip()]

        admin_user = get("ECG_ADMIN_USER", "").strip() or None
        admin_pass = get("ECG_ADMIN_PASS", "").strip() or None
        if not admin_user or not admin_pass:
            # Both must be configured for the bootstrap admin to be created.
            admin_user = None
            admin_pass = None

        miniprogram_state = (
            get("ECG_WECHAT_MINIPROGRAM_STATE", "formal").strip().lower() or "formal"
        )
        if miniprogram_state not in WECHAT_MINIPROGRAM_STATES:
            raise ValueError(
                "ECG_WECHAT_MINIPROGRAM_STATE must be one of "
                f"developer / trial / formal, got {miniprogram_state!r}"
            )
        subscribe_data_json = get("ECG_WECHAT_SUBSCRIBE_DATA_JSON", "").strip()
        if subscribe_data_json:
            try:
                subscribe_map = json.loads(subscribe_data_json)
            except (TypeError, ValueError) as exc:
                raise ValueError(
                    "ECG_WECHAT_SUBSCRIBE_DATA_JSON must be a JSON object"
                ) from exc
            if not isinstance(subscribe_map, dict) or not all(
                isinstance(key, str) and isinstance(value, str)
                for key, value in subscribe_map.items()
            ):
                raise ValueError(
                    "ECG_WECHAT_SUBSCRIBE_DATA_JSON must be a JSON object "
                    "with string keys and string values"
                )
        api_base = (
            get("ECG_WECHAT_API_BASE", "https://api.weixin.qq.com").strip().rstrip("/")
            or "https://api.weixin.qq.com"
        )

        return cls(
            base_dir=base,
            tcp_host=get("ECG_TCP_HOST", "0.0.0.0").strip(),
            tcp_port=get_int("ECG_TCP_PORT", 9000),
            http_host=get("ECG_HTTP_HOST", "127.0.0.1").strip(),
            http_port=get_int("ECG_HTTP_PORT", 8010),
            devices=_parse_devices(get("ECG_DEVICES", DEFAULT_DEVICES)),
            db_url=get("ECG_DB_URL", "sqlite:///data/ecg.db").strip(),
            jwt_secret=get("ECG_JWT_SECRET", "CHANGE_ME_RANDOM_SECRET"),
            token_ttl_s=int(get_float("ECG_TOKEN_TTL_HOURS", 7 * 24.0) * 3600),
            allow_register=_parse_bool(get("ECG_ALLOW_REGISTER", "true"), True),
            admin_user=admin_user,
            admin_pass=admin_pass,
            webhook_allow_private=_parse_bool(
                get("ECG_WEBHOOK_ALLOW_PRIVATE", "true"), True
            ),
            webhook_timeout_s=get_float("ECG_WEBHOOK_TIMEOUT", 8.0),
            offline_guard_s=get_float("ECG_OFFLINE_GUARD_S", 60.0),
            notify_bypass_cooldown=_parse_bool(
                get("ECG_NOTIFY_BYPASS_COOLDOWN", "false"), False
            ),
            wechat_appid=get("ECG_WECHAT_APPID", "").strip(),
            wechat_secret=get("ECG_WECHAT_SECRET", "").strip(),
            wechat_subscribe_template_id=get(
                "ECG_WECHAT_SUBSCRIBE_TEMPLATE_ID", ""
            ).strip(),
            wechat_subscribe_page=get(
                "ECG_WECHAT_SUBSCRIBE_PAGE", DEFAULT_WECHAT_SUBSCRIBE_PAGE
            ).strip(),
            wechat_miniprogram_state=miniprogram_state,
            wechat_subscribe_data_json=subscribe_data_json,
            wechat_api_base=api_base,
            wechat_timeout_s=get_float("ECG_WECHAT_TIMEOUT", 8.0),
            hello_timeout_s=get_float("ECG_HELLO_TIMEOUT_S", 5.0),
            offline_after_s=get_float("ECG_OFFLINE_AFTER_S", 10.0),
            cmd_timeout_s=get_float("ECG_CMD_TIMEOUT_S", 8.0),
            pair_timeout_s=get_float("ECG_PAIR_TIMEOUT_S", 10.0),
            wave_half_window_s=get_float("ECG_WAVE_HALF_WINDOW_S", 5.0),
            wave_finalize_grace_ms=get_int("ECG_WAVE_FINALIZE_GRACE_MS", 800),
            wave_live_retention_s=get_float(
                "ECG_WAVE_LIVE_RETENTION_S", 15 * 60.0
            ),
            wave_block_retention_s=get_float(
                "ECG_WAVE_BLOCK_RETENTION_S", 72 * 3600.0
            ),
            wave_prune_interval_s=get_float("ECG_WAVE_PRUNE_INTERVAL_S", 60.0),
            heartbeat_interval_s=get_float("ECG_HEARTBEAT_INTERVAL_S", 1.0),
            touch_interval_s=get_float("ECG_TOUCH_INTERVAL_S", 10.0),
            cors_origins=origins or ["*"],
        )

    # ------------------------------------------------------------------ #
    def device_token(self, device_id: str) -> str | None:
        return self.devices.get(device_id)

    @property
    def wechat_bind_configured(self) -> bool:
        """Binding / quick login need at least an AppID and AppSecret."""
        return bool(self.wechat_appid and self.wechat_secret)

    @property
    def wechat_push_configured(self) -> bool:
        """Subscribe-message push additionally needs the template id."""
        return bool(
            self.wechat_appid
            and self.wechat_secret
            and self.wechat_subscribe_template_id
        )

    def wechat_subscribe_data_map(self) -> dict[str, str]:
        """Template field -> ``#TAG#`` string mapping (validated at load time)."""
        raw = (self.wechat_subscribe_data_json or "").strip()
        if not raw:
            return dict(DEFAULT_WECHAT_SUBSCRIBE_DATA)
        try:
            parsed = json.loads(raw)
        except (TypeError, ValueError):
            return dict(DEFAULT_WECHAT_SUBSCRIBE_DATA)
        if not isinstance(parsed, dict):
            return dict(DEFAULT_WECHAT_SUBSCRIBE_DATA)
        cleaned: dict[str, str] = {}
        for key, value in parsed.items():
            if isinstance(key, str) and isinstance(value, str):
                cleaned[key] = value
        return cleaned

    def sqlite_path(self) -> Path | None:
        """Absolute filesystem path for a relative sqlite URL."""
        if not self.db_url.startswith("sqlite"):
            return None
        raw = self.db_url
        if raw.startswith("sqlite:///"):
            path = raw[len("sqlite:///") :]
        elif raw.startswith("sqlite://"):
            path = raw[len("sqlite://") :]
        else:
            return None
        if path in ("", ":memory:"):
            return None
        candidate = Path(path)
        if not candidate.is_absolute():
            candidate = self.base_dir / candidate
        return candidate
