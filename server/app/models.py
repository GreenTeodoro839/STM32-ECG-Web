"""Shared enums, labels and JSON serialisers for API / WebSocket payloads."""

from __future__ import annotations

import json
from typing import Any, Iterable

SEVERITY_RANK: dict[str, int] = {
    "none": 0,
    "info": 1,
    "warn": 2,
    "high": 3,
    "critical": 4,
}

#: Life-safety events that bypass per-user cooldowns entirely.
URGENT_EVENT_KINDS: tuple[str, ...] = ("sos", "fall", "tachy", "brady", "arrhythmia")
#: Everyday / connectivity / environmental events.
ROUTINE_EVENT_KINDS: tuple[str, ...] = (
    "lead_off",
    "offline",
    "symptom",
    "env_temp",
    "env_humi",
    "env_pressure",
)
#: The 11 event kinds a personal notification subscription can toggle.
NOTIFY_EVENT_KINDS: tuple[str, ...] = URGENT_EVENT_KINDS + ROUTINE_EVENT_KINDS
#: ``sos`` / ``fall`` are never throttled.
NO_COOLDOWN_KINDS: frozenset[str] = frozenset({"sos", "fall"})
#: Supported third-party push providers.
NOTIFY_PROVIDERS: tuple[str, ...] = ("serverchan", "wecom", "dingtalk", "feishu")
#: ``urgent`` only pushes life-safety events; ``all`` pushes every event.
NOTIFY_SCOPES: tuple[str, ...] = ("urgent", "all")
#: Cooldown choices exposed by the API (seconds).
ALLOWED_COOLDOWN_S: tuple[int, ...] = (60, 300, 900)

SEVERITY_LABELS: dict[str, str] = {
    "none": "无",
    "info": "提示",
    "warn": "预警",
    "high": "重要",
    "critical": "紧急",
}

LIGHT_LABELS: dict[str, str] = {
    "day": "明亮",
    "dim": "昏暗",
    "night": "夜间",
}

#: Short plain-Chinese phrases for WeChat ``phrase`` template fields (≤5 chars).
KIND_PHRASE_LABELS: dict[str, str] = {
    "sos": "紧急呼叫",
    "fall": "跌倒告警",
    "tachy": "心动过速",
    "brady": "心动过缓",
    "arrhythmia": "心律不齐",
    "lead_off": "导联脱落",
    "symptom": "症状记录",
    "env_temp": "温度异常",
    "env_humi": "湿度异常",
    "env_pressure": "气压异常",
    "offline": "设备离线",
    "test": "通知测试",
}


def severity_label(value: Any) -> str:
    return SEVERITY_LABELS.get(str(value or "none"), "提示")


def light_label(value: Any) -> str:
    return LIGHT_LABELS.get(str(value or "day"), "明亮")


def kind_phrase_label(kind: Any) -> str:
    return KIND_PHRASE_LABELS.get(str(kind or ""), "异常提醒")


#: On-device AI screens every beat and reports frequent PVC episodes as
#: ``kind="arrhythmia"`` with ``meta.source="ai"``.  The generic kind label
#: ("心律不齐") would hide that distinction, so clients get a dedicated label.
AI_PVC_LABEL = "室性早搏（AI）"
AI_PVC_PHRASE = "室性早搏"


def is_ai_pvc(kind: Any, meta: Any = None) -> bool:
    """True when the event is an on-device AI PVC episode."""
    return (
        str(kind or "") == "arrhythmia"
        and isinstance(meta, dict)
        and str(meta.get("source") or "") == "ai"
    )


def event_label(kind: str | None, meta: Any = None) -> str:
    if is_ai_pvc(kind, meta):
        return AI_PVC_LABEL
    return kind_label(kind)


def event_phrase_label(kind: Any, meta: Any = None) -> str:
    if is_ai_pvc(kind, meta):
        return AI_PVC_PHRASE
    return kind_phrase_label(kind)

RHYTHM_LABELS: dict[int, str] = {
    0: "未知",
    1: "窦性心律正常",
    2: "心动过速",
    3: "心动过缓",
    4: "心律不齐 / 疑似早搏",
    5: "导联脱落 / 无信号",
}

POSTURE_LABELS: dict[str, str] = {
    "unknown": "未知",
    "supine": "平躺",
    "sitting": "静坐",
    "standing": "站立",
    "walking": "活动行走",
    "fallen": "疑似跌倒",
}

ENV_LABELS: dict[str, str] = {
    "comfort": "舒适",
    "warn": "预警",
    "danger": "异常",
}

KIND_LABELS: dict[str, str] = {
    "sos": "SOS 紧急呼叫",
    "fall": "跌倒告警",
    "tachy": "心动过速",
    "brady": "心动过缓",
    "arrhythmia": "心律不齐",
    "lead_off": "导联脱落",
    "symptom": "患者症状打标",
    "env_temp": "环境温度异常",
    "env_humi": "环境湿度异常",
    "env_pressure": "气压骤变预警",
    "offline": "设备离线",
    "test": "通知测试",
}

KIND_DEFAULT_SEVERITY: dict[str, str] = {
    "sos": "critical",
    "fall": "critical",
    "tachy": "high",
    "brady": "high",
    "arrhythmia": "warn",
    "lead_off": "warn",
    "symptom": "info",
    "env_temp": "warn",
    "env_humi": "warn",
    "env_pressure": "info",
    "offline": "warn",
}

#: Device mute reports describe a state, not a clinical event.  The session
#: tracks the latest report and never persists these frames as event history.
MUTE_STATE_KINDS = frozenset({"mute"})

#: Clinical / environmental events the device evaluates locally and reports.
#: The cloud only forwards these; it never infers them from ECG_LIVE frames.
EDGE_EVENT_KINDS = frozenset(
    {
        "sos",
        "fall",
        "tachy",
        "brady",
        "arrhythmia",
        "lead_off",
        "symptom",
        "env_temp",
        "env_humi",
        "env_pressure",
    }
)

#: Events that represent a moment in time; stored as completed immediately.
INSTANT_KINDS = frozenset({"symptom"})

#: Events for which the cloud cuts ±5 s of ECG (and the 25 Hz fall envelope).
WAVE_KINDS = frozenset(
    {"sos", "fall", "tachy", "brady", "arrhythmia", "lead_off", "symptom"}
)

CONFIG_KEYS: tuple[str, ...] = (
    "cfg_ver",
    "thr_low",
    "thr_high",
    "notch_50hz",
    "fs",
    "fall_sens",
    "temp_high",
    "temp_low",
    "humi_high",
)

DEFAULT_CONFIG: dict[str, Any] = {
    "cfg_ver": 1,
    "thr_low": 50,
    "thr_high": 120,
    "notch_50hz": True,
    "fs": 250,
    "fall_sens": "medium",
    "temp_high": 32.0,
    "temp_low": 14.0,
    "humi_high": 80.0,
}


def default_config() -> dict[str, Any]:
    return dict(DEFAULT_CONFIG)


def normalize_config(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Return a clean DeviceConfig keeping only the documented fields."""
    config = default_config()
    if isinstance(raw, dict):
        for key in CONFIG_KEYS:
            if key in raw and raw[key] is not None:
                config[key] = raw[key]
    return config


def kind_label(kind: str | None) -> str:
    if not kind:
        return "未知事件"
    return KIND_LABELS.get(kind, str(kind))


def default_severity(kind: str | None) -> str:
    if not kind:
        return "info"
    return KIND_DEFAULT_SEVERITY.get(str(kind), "info")


def rhythm_label(code: Any) -> str:
    try:
        return RHYTHM_LABELS.get(int(code), "未知")
    except (TypeError, ValueError):
        return "未知"


def posture_label(posture: Any) -> str:
    return POSTURE_LABELS.get(str(posture or "unknown"), "未知")


def env_label(level: Any) -> str:
    return ENV_LABELS.get(str(level or "comfort"), "舒适")


def highest_severity(severities: Iterable[str | None]) -> str:
    highest = "none"
    for sev in severities:
        key = str(sev or "none")
        if SEVERITY_RANK.get(key, 0) > SEVERITY_RANK.get(highest, 0):
            highest = key
    return highest


def _json_loads(raw: Any, fallback: Any) -> Any:
    if raw is None or raw == "":
        return fallback
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return fallback


def event_to_item(row: dict[str, Any], now_ms: int) -> dict[str, Any]:
    """Convert a DB event row to the public ``EventItem`` structure."""
    t_start = int(row.get("t_start_ms") or 0)
    t_end = row.get("t_end_ms")
    t_end_int = int(t_end) if t_end is not None else None
    end_for_duration = t_end_int if t_end_int is not None else now_ms
    duration = round(max(0.0, (end_for_duration - t_start) / 1000.0), 1)
    ack_at = row.get("ack_at_ms")
    ack_latency = (
        round((int(ack_at) - t_start) / 1000.0, 1) if ack_at is not None else None
    )
    kind = row.get("kind") or "unknown"
    meta = _json_loads(row.get("meta_json"), {})
    if not isinstance(meta, dict):
        meta = {}
    label = event_label(kind, meta)
    has_wave = bool(row.get("has_wave"))
    if not has_wave and isinstance(row.get("wave"), (bytes, bytearray, memoryview)):
        has_wave = len(row["wave"]) > 0
    return {
        "id": int(row.get("id") or 0),
        "event_uid": row.get("event_uid"),
        "device_id": row.get("device_id"),
        "kind": kind,
        "severity": row.get("severity") or default_severity(kind),
        "label": label,
        "title": row.get("title") or label,
        "state": row.get("state") or "on",
        "source": row.get("source") or "edge",
        "t_start_ms": t_start,
        "t_end_ms": t_end_int,
        "duration_s": duration,
        "hr_trigger": row.get("hr_trigger"),
        "hr_min": row.get("hr_min"),
        "hr_max": row.get("hr_max"),
        "meta": meta if isinstance(meta, dict) else {},
        "has_wave": has_wave,
        "has_acc": bool(row.get("acc_json")),
        "ack_by": row.get("ack_by"),
        "ack_at_ms": int(ack_at) if ack_at is not None else None,
        "ack_note": row.get("ack_note"),
        "ack_latency_s": ack_latency,
    }


def cmd_to_item(row: dict[str, Any]) -> dict[str, Any]:
    params = _json_loads(row.get("params_json"), {})
    item = {
        "cmd_id": int(row.get("cmd_id") or 0),
        "device_id": row.get("device_id"),
        "op": row.get("op"),
        "params": params if isinstance(params, dict) else {},
        "operator": row.get("operator"),
        "status": row.get("status") or "pending",
        "rtt_ms": row.get("rtt_ms"),
        "sent_at_ms": row.get("sent_at_ms"),
        "acked_at_ms": row.get("acked_at_ms"),
        "message": row.get("message"),
    }
    if row.get("cfg_ver") is not None:
        item["cfg_ver"] = int(row["cfg_ver"])
    if row.get("saved_eeprom") is not None:
        item["saved_eeprom"] = bool(row["saved_eeprom"])
    return item


VITAL_FIELDS: tuple[str, ...] = (
    "hr",
    "rr_ms",
    "sqi",
    "rhythm_code",
    "posture",
    "motion_score",
    "temp_c",
    "humi_pct",
    "press_hpa",
    "lux",
    "env_level",
    "net",
    "source",
)


def vitals_to_item(row: dict[str, Any]) -> dict[str, Any]:
    item: dict[str, Any] = {"t_ms": int(row.get("t_ms") or 0)}
    for key in VITAL_FIELDS:
        item[key] = row.get(key)
    return item


def link_to_item(row: dict[str, Any]) -> dict[str, Any]:
    detail = _json_loads(row.get("detail_json"), {})
    return {
        "id": int(row.get("id") or 0),
        "device_id": row.get("device_id"),
        "ts_ms": int(row.get("ts_ms") or 0),
        "event": row.get("event"),
        "batch_id": row.get("batch_id"),
        "blocks": row.get("blocks"),
        "pending_blocks": row.get("pending_blocks"),
        "detail": detail if isinstance(detail, dict) else {},
    }


# ---------------------------------------------------------------------------
# account / RBAC / notification serialisers (API_CONTRACT v2)
# ---------------------------------------------------------------------------
def user_to_item(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row.get("id") or 0),
        "username": row.get("username"),
        "display_name": row.get("display_name") or row.get("username") or "",
        "is_admin": bool(row.get("is_admin")),
        "created_at_ms": int(row.get("created_at_ms") or 0),
    }


def member_to_item(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "user_id": int(row.get("user_id") or 0),
        "username": row.get("username"),
        "display_name": row.get("display_name") or row.get("username") or "",
        "role": row.get("role") or "viewer",
        "created_at_ms": int(row.get("created_at_ms") or 0),
    }


def share_to_item(row: dict[str, Any]) -> dict[str, Any]:
    expires = row.get("expires_at_ms")
    last_viewed = row.get("last_viewed_at_ms")
    return {
        "id": int(row.get("id") or 0),
        "device_id": row.get("device_id"),
        "token": row.get("token"),
        "label": row.get("label") or "",
        "created_by": row.get("created_by"),
        "created_at_ms": int(row.get("created_at_ms") or 0),
        "expires_at_ms": int(expires) if expires is not None else None,
        "revoked": bool(row.get("revoked")),
        "view_count": int(row.get("view_count") or 0),
        "last_viewed_at_ms": int(last_viewed) if last_viewed is not None else None,
    }


def _notify_kinds(row: dict[str, Any]) -> list[str]:
    raw = row.get("event_kinds")
    if raw is None:
        raw = _json_loads(row.get("event_kinds_json"), [])
    if not isinstance(raw, list):
        raw = []
    return [str(kind) for kind in raw if str(kind)]


def notify_subscription_to_item(
    row: dict[str, Any] | None,
    *,
    device_id: str,
    offline_threshold_s: float = 60,
) -> dict[str, Any]:
    """Serialise one user's notification subscription (defaults when absent)."""
    row = row or {}
    has_kinds = "event_kinds" in row or "event_kinds_json" in row
    kinds = _notify_kinds(row)
    if not kinds and not has_kinds:
        kinds = list(NOTIFY_EVENT_KINDS)
    enabled = row.get("enabled")
    if enabled is None and "event_kinds_json" in row:
        enabled = True
    return {
        "device_id": str(row.get("device_id") or device_id),
        "enabled": True if enabled is None else bool(enabled),
        "event_kinds": kinds,
        "cooldown_s": int(row.get("cooldown_s") or 300),
        "notify_on_recover": bool(row.get("notify_on_recover")),
        "offline_threshold_s": int(offline_threshold_s),
        "updated_at_ms": int(row.get("updated_at_ms") or 0),
    }


def notify_channel_to_item(row: dict[str, Any]) -> dict[str, Any]:
    secret = str(row.get("secret") or "")
    provider = str(row.get("provider") or "")
    if provider not in NOTIFY_PROVIDERS:
        provider = NOTIFY_PROVIDERS[0]
    scope = str(row.get("scope") or "all")
    if scope not in NOTIFY_SCOPES:
        scope = "all"
    return {
        "id": int(row.get("id") or 0),
        "owner_user_id": int(row.get("owner_user_id") or 0),
        "provider": provider,
        "name": row.get("name") or "",
        "target": row.get("target") or "",
        "secret": secret,
        "has_secret": bool(secret),
        "scope": scope,
        "enabled": bool(row.get("enabled")),
        "created_at_ms": int(row.get("created_at_ms") or 0),
        "updated_at_ms": int(row.get("updated_at_ms") or 0),
    }


def notify_log_to_item(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row.get("id") or 0),
        "channel_id": int(row.get("channel_id") or 0),
        "channel_name": row.get("channel_name") or "",
        "provider": row.get("provider") or "",
        "device_id": row.get("device_id"),
        "event_kind": row.get("event_kind") or "",
        "state": row.get("state") or "",
        "title": row.get("title") or "",
        "message_preview": row.get("message_preview") or "",
        "ok": bool(row.get("ok")),
        "status_code": row.get("status_code"),
        "latency_ms": row.get("latency_ms"),
        "response_preview": row.get("response_preview"),
        "error": row.get("error"),
        "created_at_ms": int(row.get("created_at_ms") or 0),
    }
