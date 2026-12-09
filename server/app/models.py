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
    "emergency_phone_1",
    "emergency_phone_2",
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
    "emergency_phone_1": "",
    "emergency_phone_2": "",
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
    has_wave = bool(row.get("has_wave"))
    if not has_wave and isinstance(row.get("wave"), (bytes, bytearray, memoryview)):
        has_wave = len(row["wave"]) > 0
    return {
        "id": int(row.get("id") or 0),
        "event_uid": row.get("event_uid"),
        "device_id": row.get("device_id"),
        "kind": kind,
        "severity": row.get("severity") or default_severity(kind),
        "label": kind_label(kind),
        "title": row.get("title") or kind_label(kind),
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


def rule_to_item(row: dict[str, Any]) -> dict[str, Any]:
    event_kinds = _json_loads(row.get("event_kinds_json"), [])
    if not isinstance(event_kinds, list):
        event_kinds = []
    channel_ids = _json_loads(row.get("channel_ids_json"), [])
    if not isinstance(channel_ids, list):
        channel_ids = []
    offline_s = row.get("offline_s")
    try:
        offline_s = int(offline_s) if offline_s is not None else None
    except (TypeError, ValueError):
        offline_s = None
    trigger_type = row.get("trigger_type") or "event"
    return {
        "id": int(row.get("id") or 0),
        "device_id": row.get("device_id"),
        "name": row.get("name") or "",
        "preset_key": row.get("preset_key"),
        "enabled": bool(row.get("enabled")),
        "severity": row.get("severity") or "warn",
        "trigger_type": trigger_type if trigger_type in ("event", "offline") else "event",
        "event_kinds": [str(kind) for kind in event_kinds],
        "offline_s": offline_s,
        "cooldown_s": int(row.get("cooldown_s") or 0),
        "notify_on_recover": bool(row.get("notify_on_recover")),
        "title_template": row.get("title_template") or "",
        "message_template": row.get("message_template") or "",
        "channel_ids": [int(value) for value in channel_ids],
        "created_at_ms": int(row.get("created_at_ms") or 0),
        "updated_at_ms": int(row.get("updated_at_ms") or 0),
    }


def notify_channel_to_item(row: dict[str, Any]) -> dict[str, Any]:
    headers = _json_loads(row.get("request_headers_json"), {})
    if not isinstance(headers, dict):
        headers = {}
    return {
        "id": int(row.get("id") or 0),
        "owner_user_id": int(row.get("owner_user_id") or 0),
        "name": row.get("name") or "",
        "preset_key": row.get("preset_key"),
        "enabled": bool(row.get("enabled")),
        "url": row.get("url") or "",
        "request_method": row.get("request_method") or "POST",
        "request_type": row.get("request_type") or "json",
        "request_headers": {str(k): str(v) for k, v in headers.items()},
        "request_body": row.get("request_body") or "",
        "verify_tls": bool(row.get("verify_tls")),
        "created_at_ms": int(row.get("created_at_ms") or 0),
        "updated_at_ms": int(row.get("updated_at_ms") or 0),
    }


def notify_log_to_item(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row.get("id") or 0),
        "channel_id": int(row.get("channel_id") or 0),
        "channel_name": row.get("channel_name") or "",
        "device_id": row.get("device_id"),
        "rule_name": row.get("rule_name") or "",
        "title": row.get("title") or "",
        "ok": bool(row.get("ok")),
        "status_code": row.get("status_code"),
        "latency_ms": row.get("latency_ms"),
        "response_preview": row.get("response_preview"),
        "error": row.get("error"),
        "created_at_ms": int(row.get("created_at_ms") or 0),
    }
