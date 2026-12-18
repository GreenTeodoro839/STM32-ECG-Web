"""Notification message composition and the four built-in push providers.

All clinical/environmental decisions happen on the STM32; the cloud only turns
an already-persisted event into clean Chinese text and delivers it through one
of four providers:

``serverchan``
    Server 酱 (SendKey or a full custom URL)
``wecom``
    WeCom group robot webhook
``dingtalk``
    DingTalk group robot webhook (optional HMAC-SHA256 signature)
``feishu``
    Feishu custom-bot interactive card (optional HMAC-SHA256 signature)

Messages are composed as plain Python strings -- there is no sequential
``str.replace`` chain, so a patient note containing ``#TITLE#`` can never be
expanded twice and no empty placeholder can leak into a push.  Every delivery
is recorded in ``notify_logs``; secrets are never written to the log.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import re
import socket
import time
from datetime import datetime
from typing import Any, Iterable
from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx

from .config import Settings
from .models import (
    AI_PVC_LABEL,
    URGENT_EVENT_KINDS,
    env_label,
    event_phrase_label,
    kind_label,
    light_label,
    posture_label,
    severity_label,
)
from .store import Store

logger = logging.getLogger(__name__)

_TAG_RE = re.compile(r"#([A-Za-z_][A-Za-z0-9_]*)#")

#: Kept for the Mini Program template compatibility layer.
NOTIFY_TOKENS: list[dict[str, str]] = [
    {"tag": "#TITLE#", "label": "渲染后的标题"},
    {"tag": "#BED_NAME#", "label": "床位名称"},
    {"tag": "#DEVICE_ID#", "label": "设备 ID"},
    {"tag": "#PATIENT_NOTE#", "label": "患者备注"},
    {"tag": "#KIND#", "label": "事件类型（中文）"},
    {"tag": "#STATE#", "label": "触发 / 恢复 / 测试"},
    {"tag": "#TIME#", "label": "本地时间 YYYY-MM-DD HH:mm:ss"},
    {"tag": "#SEVERITY#", "label": "严重级别的中文标签"},
    {"tag": "#RULE_NAME#", "label": "简洁摘要（兼容旧模板）"},
    {"tag": "#MESSAGE#", "label": "简洁摘要（兼容旧模板）"},
    {"tag": "#SUMMARY#", "label": "简洁摘要"},
    {"tag": "#HR#", "label": "有效心率，无有效值时为空"},
    {"tag": "#POSTURE#", "label": "体位中文标签"},
    {"tag": "#SQI#", "label": "信号质量 0~100"},
    {"tag": "#TEMP#", "label": "环境温度 °C"},
    {"tag": "#HUMI#", "label": "环境湿度 %"},
    {"tag": "#PRESSURE#", "label": "气压 hPa"},
    {"tag": "#ENV_LEVEL#", "label": "环境评级中文"},
    {"tag": "#LIGHT_STATE#", "label": "光照状态中文"},
    {"tag": "#OFFLINE_S#", "label": "离线秒数"},
    {"tag": "#EVENT_PHRASE#", "label": "短事件短语（微信 phrase）"},
]


# ---------------------------------------------------------------------------
# text helpers
# ---------------------------------------------------------------------------
def render_template(template: str, values: dict[str, Any]) -> str:
    """Single-pass ``#TAG#`` substitution (never re-expands inserted text)."""
    if not template:
        return ""
    tag_values: dict[str, str] = {}
    for key, value in values.items():
        tag = str(key)
        if not (tag.startswith("#") and tag.endswith("#")):
            tag = f"#{tag}#"
        tag_values[tag] = "" if value is None else str(value)
    return _TAG_RE.sub(lambda match: tag_values.get(match.group(0), ""), str(template))


def _text(value: Any) -> str:
    return "" if value is None else str(value)


def _number(value: Any, *, positive: bool = False) -> int | float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    if positive and number <= 0:
        return None
    return int(number) if number.is_integer() else number


def _num(value: Any, *, positive: bool = False) -> str | None:
    number = _number(value, positive=positive)
    if number is None:
        return None
    return f"{number:g}"


def _fmt_time(ms: int) -> str:
    return datetime.fromtimestamp(int(ms) / 1000.0).strftime("%Y-%m-%d %H:%M:%S")


def _fmt_hms(ms: int) -> str:
    return datetime.fromtimestamp(int(ms) / 1000.0).strftime("%H:%M:%S")


def format_duration(seconds: float | int | None) -> str:
    """``2 分 15 秒`` / ``1 分钟`` / ``45 秒``."""
    total = max(0, int(round(float(seconds or 0))))
    if total < 60:
        return f"{total} 秒"
    minutes, rest = divmod(total, 60)
    if rest == 0:
        return f"{minutes} 分钟"
    return f"{minutes} 分 {rest} 秒"


def _compact_duration(seconds: float | int | None) -> str:
    total = max(0, int(round(float(seconds or 0))))
    if total < 60:
        return f"{total}秒"
    minutes, rest = divmod(total, 60)
    if rest == 0:
        return f"{minutes}分钟"
    return f"{minutes}分{rest}秒"


def _clip_summary(
    parts: Iterable[str], limit: int = 20, *, required_tail: int = 0
) -> str:
    """Join `` · `` segments, reserving room for mandatory trailing segments."""
    cleaned = [str(raw or "").strip() for raw in parts]
    cleaned = [part for part in cleaned if part]
    if not cleaned:
        return ""
    tail = cleaned[-required_tail:] if required_tail else []
    head = cleaned[: -required_tail] if required_tail else cleaned
    reserved = (len(" · ".join(tail)) + 3) if tail else 0
    kept: list[str] = []
    for part in head:
        candidate = " · ".join([*kept, part])
        if len(candidate) + reserved <= limit:
            kept.append(part)
            continue
        if not kept:
            allowed = limit - reserved - 1
            if allowed > 0:
                kept.append(part[:allowed] + "…")
        break
    return " · ".join([*kept, *tail])


# ---------------------------------------------------------------------------
# message composition
# ---------------------------------------------------------------------------
def _snapshot_fields(
    vitals: dict[str, Any] | None,
    imu: dict[str, Any] | None,
    env: dict[str, Any] | None,
    meta: dict[str, Any] | None,
    hr_trigger: Any,
    *,
    kind: str = "",
) -> dict[str, Any]:
    vitals = vitals or {}
    imu = imu or {}
    env = env or {}
    meta = meta or {}
    ai_pvc = kind == "arrhythmia" and str(meta.get("source") or "") == "ai"
    hr = _number(hr_trigger, positive=True)
    if hr is None:
        hr = _number(vitals.get("hr"), positive=True)
    posture_raw = imu.get("posture") or vitals.get("posture")
    posture = None
    if posture_raw not in (None, "", "unknown"):
        posture = posture_label(posture_raw)
    sqi = _number(vitals.get("sqi"), positive=True)
    if sqi is not None:
        sqi = max(1, min(100, int(sqi)))
    return {
        "hr": hr,
        "hr_text": f"{hr:g}" if hr is not None else None,
        "posture": posture,
        "sqi": sqi,
        "temp": _number(env.get("temp_c")),
        "humi": _number(env.get("humi_pct")),
        "press": _number(env.get("press_hpa")),
        "lux": _number(env.get("lux")),
        "env_level": env_label(env.get("env_level")),
        "light_state": light_label(env.get("light_state")),
        "impact_g": _number(meta.get("impact_g")),
        "thr_high": _number(meta.get("thr_high")),
        "thr_low": _number(meta.get("thr_low")),
        "delta_1h_hpa": _number(meta.get("delta_1h_hpa")),
        "ai_pvc": ai_pvc,
        "ai_class": str(meta.get("ai_class") or "").strip(),
        "ai_confidence": _number(meta.get("confidence")),
        "ai_ectopic": _number(meta.get("ectopic_beats")),
        "ai_window": _number(meta.get("window_beats")),
        "ai_infer_ms": _number(meta.get("infer_ms")),
        "ai_model": str(meta.get("ai_model") or "").strip(),
        "rr_prev_ms": _number(meta.get("rr_prev_ms")),
        "rr_curr_ms": _number(meta.get("rr_curr_ms")),
        "rr_next_ms": _number(meta.get("rr_next_ms")),
        "rr_delta_pct": _number(meta.get("delta_pct")),
        "note": str(meta.get("note") or "").strip(),
    }


def _ai_pvc_detail(fields: dict[str, Any]) -> str:
    text = "端侧 AI 判定频发室性早搏"
    extras: list[str] = []
    ectopic, window = fields.get("ai_ectopic"), fields.get("ai_window")
    if ectopic is not None and window is not None:
        extras.append(f"近 {window:g} 拍中 {ectopic:g} 拍")
    confidence = fields.get("ai_confidence")
    if confidence is not None:
        extras.append(f"置信度 {round(float(confidence) * 100)}%")
    if extras:
        text += "（" + "，".join(extras) + "）"
    return text


def _event_kind_label(kind: str, fields: dict[str, Any]) -> str:
    if kind == "arrhythmia" and fields.get("ai_pvc"):
        return AI_PVC_LABEL
    return kind_label(kind)


def _trigger_title(bed: str, kind: str, fields: dict[str, Any]) -> str:
    if kind == "sos":
        return f"【{bed}】SOS 紧急呼叫"
    if kind == "fall":
        return f"【{bed}】跌倒告警"
    if kind in ("tachy", "brady", "arrhythmia"):
        if kind == "arrhythmia" and fields.get("ai_pvc"):
            detail = f"AI 判定，{fields['hr_text']} bpm" if fields["hr_text"] else "AI 判定"
            return f"【{bed}】频发室性早搏（{detail}）"
        suffix = f"（{fields['hr_text']} bpm）" if fields["hr_text"] else ""
        return f"【{bed}】{kind_label(kind)}{suffix}"
    if kind == "lead_off":
        return f"【{bed}】导联脱落"
    if kind == "symptom":
        return f"【{bed}】患者症状打标"
    if kind == "env_temp":
        suffix = f"（{fields['temp']:g}°C）" if fields["temp"] is not None else ""
        return f"【{bed}】环境温度异常{suffix}"
    if kind == "env_humi":
        suffix = f"（{fields['humi']:g}%）" if fields["humi"] is not None else ""
        return f"【{bed}】环境湿度异常{suffix}"
    if kind == "env_pressure":
        suffix = (
            f"（{fields['press']:g} hPa）" if fields["press"] is not None else ""
        )
        return f"【{bed}】气压骤变预警{suffix}"
    if kind == "offline":
        return f"【{bed}】设备离线"
    return f"【{bed}】{kind_label(kind)}"


def _trigger_message(
    kind: str,
    fields: dict[str, Any],
    *,
    time_str: str,
    hms: str,
    patient_note: str,
    offline_s: float | None,
) -> str:
    parts: list[str] = [time_str]
    if kind == "sos":
        if patient_note:
            parts.append(f"患者备注：{patient_note}")
        if fields["hr_text"]:
            parts.append(f"心率 {fields['hr_text']} bpm")
        if fields["posture"]:
            parts.append(f"姿态：{fields['posture']}")
        sep = " · " if len(parts) == 1 else "。"
        return " · ".join(parts) + f"{sep}患者触发紧急求助，请立即确认安全"
    if kind == "fall":
        if patient_note:
            parts.append(f"患者备注：{patient_note}")
        if fields["hr_text"]:
            parts.append(f"心率 {fields['hr_text']} bpm")
        if fields["impact_g"] is not None:
            parts.append(f"冲击强度 {fields['impact_g']:g} g")
        if fields["posture"]:
            parts.append(f"姿态：{fields['posture']}")
        sep = " · " if len(parts) == 1 else "。"
        return " · ".join(parts) + f"{sep}请立即确认患者安全"
    if kind in ("tachy", "brady", "arrhythmia"):
        if kind == "arrhythmia" and fields.get("ai_pvc"):
            if fields["hr_text"]:
                parts.append(f"触发心率 {fields['hr_text']} bpm")
            parts.append(_ai_pvc_detail(fields))
            if fields["posture"]:
                parts.append(f"姿态：{fields['posture']}")
            if fields["sqi"] is not None:
                parts.append(f"信号质量 {fields['sqi']}%")
            return " · ".join(parts)
        if fields["hr_text"]:
            segment = f"触发心率 {fields['hr_text']} bpm"
            if kind == "tachy" and fields["thr_high"] is not None:
                segment += f"（上限 {fields['thr_high']:g}）"
            elif kind == "brady" and fields["thr_low"] is not None:
                segment += f"（下限 {fields['thr_low']:g}）"
            parts.append(segment)
        else:
            parts.append(f"设备判定{kind_label(kind)}")
        if fields["posture"]:
            parts.append(f"姿态：{fields['posture']}")
        if fields["sqi"] is not None:
            parts.append(f"信号质量 {fields['sqi']}%")
        return " · ".join(parts)
    if kind == "lead_off":
        return f"{hms} · 电极接触中断，当前无有效心电信号，请检查贴片"
    if kind == "symptom":
        if fields["note"]:
            parts.append(f"患者记录：{fields['note']}")
        elif patient_note:
            parts.append(f"患者备注：{patient_note}")
        if fields["hr_text"]:
            parts.append(f"心率 {fields['hr_text']} bpm")
        if len(parts) == 1:
            parts.append("患者标记身体不适，请及时关注")
        return " · ".join(parts)
    if kind in ("env_temp", "env_humi", "env_pressure"):
        if fields["temp"] is not None:
            parts.append(f"室温 {fields['temp']:g}°C")
        if fields["humi"] is not None:
            parts.append(f"湿度 {fields['humi']:g}%")
        if fields["press"] is not None:
            segment = f"气压 {fields['press']:g} hPa"
            if fields["delta_1h_hpa"] is not None:
                segment += f"（1 小时变化 {fields['delta_1h_hpa']:+g} hPa）"
            parts.append(segment)
        parts.append(f"环境评级：{fields['env_level']}")
        return " · ".join(parts)
    if kind == "offline":
        duration = format_duration(offline_s)
        return f"{hms} · 设备已离线超过 {duration}，请检查供电与 4G 信号"
    return " · ".join(parts)


def _recover_message(
    kind: str,
    fields: dict[str, Any],
    *,
    hms: str,
    offline_s: float | None,
) -> str:
    if kind == "offline":
        return f"{hms} · 已重新上线（本次离线约 {format_duration(offline_s)}）"
    if kind == "lead_off":
        return f"{hms} · 电极信号已恢复"
    if kind in ("tachy", "brady", "arrhythmia"):
        if kind == "arrhythmia" and fields.get("ai_pvc"):
            if fields["hr_text"]:
                return f"{hms} · 室性早搏报警已解除，当前心率 {fields['hr_text']} bpm"
            return f"{hms} · 室性早搏报警已解除"
        if fields["hr_text"]:
            return f"{hms} · 心率已回落至 {fields['hr_text']} bpm"
        return f"{hms} · 心率已恢复至正常范围"
    if kind == "env_temp":
        if fields["temp"] is not None:
            return f"{hms} · 当前室温 {fields['temp']:g}°C"
        return f"{hms} · 室温已恢复正常"
    if kind == "env_humi":
        if fields["humi"] is not None:
            return f"{hms} · 当前湿度 {fields['humi']:g}%"
        return f"{hms} · 湿度已恢复正常"
    if kind == "env_pressure":
        if fields["press"] is not None:
            return f"{hms} · 当前气压 {fields['press']:g} hPa"
        return f"{hms} · 气压已恢复平稳"
    if kind == "symptom":
        return f"{hms} · 症状记录已结束"
    if kind in ("sos", "fall"):
        return f"{hms} · 紧急状态已解除"
    return f"{hms} · {kind_label(kind)}已恢复"


def _summary(
    kind: str,
    state: str,
    fields: dict[str, Any],
    *,
    patient_note: str,
    offline_s: float | None,
) -> str:
    if state == "test":
        return "推送通道连接正常"
    if state == "recover":
        if kind == "offline":
            return "设备已恢复在线"
        return f"{_event_kind_label(kind, fields)}已恢复"
    if kind == "sos":
        parts = []
        if patient_note:
            parts.append(f"患者{patient_note}")
        if fields["hr_text"]:
            parts.append(f"心率{fields['hr_text']}")
        if not parts:
            parts.append("紧急呼叫")
        parts.append("立即查看")
        return _clip_summary(parts, required_tail=1)
    if kind == "fall":
        lead = (
            f"跌倒{fields['impact_g']:g}g"
            if fields["impact_g"] is not None
            else "疑似跌倒"
        )
        parts = [lead]
        if fields["hr_text"]:
            parts.append(f"心率{fields['hr_text']}")
        parts.append("立即查看")
        return _clip_summary(parts, required_tail=1)
    if kind in ("tachy", "brady", "arrhythmia"):
        if kind == "arrhythmia" and fields.get("ai_pvc"):
            parts = [AI_PVC_LABEL]
            if fields["hr_text"]:
                parts.append(f"心率{fields['hr_text']}bpm")
            if fields["posture"]:
                parts.append(fields["posture"])
            return _clip_summary(parts)
        parts = []
        if fields["hr_text"]:
            parts.append(f"心率{fields['hr_text']}bpm")
        else:
            parts.append(f"{event_phrase_label(kind)}")
        if fields["posture"]:
            parts.append(fields["posture"])
        if fields["sqi"] is not None:
            parts.append(f"信号{fields['sqi']}%")
        return _clip_summary(parts)
    if kind == "lead_off":
        return "电极信号中断 · 请检查贴片"
    if kind == "symptom":
        parts = []
        if fields["note"]:
            parts.append(fields["note"])
        if fields["hr_text"]:
            parts.append(f"心率{fields['hr_text']}bpm")
        if not parts:
            parts = ["患者标记不适", "请关注"]
        return _clip_summary(parts)
    if kind == "env_temp":
        parts = []
        if fields["temp"] is not None:
            parts.append(f"室温{fields['temp']:g}℃")
        if fields["humi"] is not None:
            parts.append(f"湿度{fields['humi']:g}%")
        return _clip_summary(parts or ["环境温度异常"])
    if kind == "env_humi":
        parts = []
        if fields["humi"] is not None:
            parts.append(f"湿度{fields['humi']:g}%")
        if fields["temp"] is not None:
            parts.append(f"室温{fields['temp']:g}℃")
        return _clip_summary(parts or ["环境湿度异常"])
    if kind == "env_pressure":
        parts = []
        if fields["press"] is not None:
            parts.append(f"气压{fields['press']:g}hPa")
        if fields["delta_1h_hpa"] is not None:
            parts.append(f"变化{fields['delta_1h_hpa']:+g}hPa")
        return _clip_summary(parts or ["气压骤变"])
    if kind == "offline":
        return _clip_summary([f"设备断连超{_compact_duration(offline_s)}", "检查供电"])
    return "请查看心迹心电监护"


def compose_notification(
    *,
    device_id: str = "",
    bed_name: str = "",
    patient_note: str = "",
    event_id: int | None = None,
    kind: str,
    severity: str = "warn",
    t_start_ms: int | None = None,
    t_end_ms: int | None = None,
    hr_trigger: Any = None,
    meta: dict[str, Any] | None = None,
    vitals: dict[str, Any] | None = None,
    imu: dict[str, Any] | None = None,
    env: dict[str, Any] | None = None,
    state: str = "trigger",
    offline_s: float | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Build every outbound representation of one notification.

    ``state`` is ``"trigger"``, ``"recover"`` or ``"test"``.  The message always
    uses the event's own timestamp (``t_start_ms`` when triggered,
    ``t_end_ms`` when recovered), never the current clock, so a delayed or
    backfilled event still describes the moment it happened.
    """
    now_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
    state = state if state in ("trigger", "recover", "test") else "trigger"
    severity = str(severity or "warn")
    bed = str(bed_name or device_id or "监护床")
    patient_note = str(patient_note or "").strip()

    if state == "recover":
        reference_ms = int(t_end_ms or now_ms)
    elif state == "test":
        reference_ms = now_ms
    else:
        reference_ms = int(t_start_ms or now_ms)
    time_str = _fmt_time(reference_ms)
    hms = _fmt_hms(reference_ms)

    fields = _snapshot_fields(vitals, imu, env, meta, hr_trigger, kind=kind)

    if kind == "offline" and offline_s is None:
        if state == "recover":
            offline_s = max(0.0, (reference_ms - int(t_start_ms or reference_ms)) / 1000)
        else:
            offline_s = max(0.0, (now_ms - int(t_start_ms or now_ms)) / 1000)

    if state == "test":
        title = f"【{bed}】通知测试"
        message = (
            "这是一条来自心迹心电监护系统的测试通知，"
            "收到即表示当前推送方式已连通。"
        )
        summary = "推送通道连接正常"
    elif state == "recover":
        if kind == "offline":
            title = f"【{bed}】设备已恢复在线"
        else:
            title = f"【{bed}】{_event_kind_label(kind, fields)}已恢复"
        message = _recover_message(kind, fields, hms=hms, offline_s=offline_s)
        summary = _summary(
            kind, state, fields, patient_note=patient_note, offline_s=offline_s
        )
    else:
        title = _trigger_title(bed, kind, fields)
        message = _trigger_message(
            kind,
            fields,
            time_str=time_str,
            hms=hms,
            patient_note=patient_note,
            offline_s=offline_s,
        )
        summary = _summary(
            kind, state, fields, patient_note=patient_note, offline_s=offline_s
        )

    state_label = {"trigger": "触发", "recover": "恢复", "test": "测试"}[state]
    sev_label = severity_label(severity)
    urgent = state == "trigger" and kind in URGENT_EVENT_KINDS

    if state == "test":
        markdown = f"**{title}**\n\n{message}"
        wecom_color = "comment"
        feishu_template = "green"
    elif state == "recover":
        markdown = f"**{title}**\n\n{message}"
        wecom_color = "comment"
        feishu_template = "green"
    elif urgent:
        markdown = f"**{title}**\n\n{message}"
        wecom_color = "warning"
        feishu_template = "red"
    else:
        markdown = f"**{title}**\n\n{message}"
        wecom_color = "info"
        feishu_template = "orange"

    wecom_markdown = f'<font color="{wecom_color}">{title}</font>\n{message}'
    feishu_card = {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": feishu_template,
            "title": {"tag": "plain_text", "content": title},
        },
        "elements": [
            {"tag": "div", "text": {"tag": "lark_md", "content": message}},
            {
                "tag": "note",
                "elements": [
                    {
                        "tag": "plain_text",
                        "content": f"{time_str} · 心迹心电监护",
                    }
                ],
            },
        ],
    }

    kind_display = _event_kind_label(kind, fields)
    phrase = event_phrase_label(kind if state != "test" else "test", meta)
    if state == "test":
        event_title = "通知测试"
    elif state == "recover":
        event_title = "设备已恢复在线" if kind == "offline" else f"{kind_display}已恢复"
    elif fields.get("ai_pvc"):
        event_title = "频发室性早搏（AI）"
    else:
        event_title = kind_display
    context: dict[str, Any] = {
        "device_id": str(device_id or ""),
        "bed_name": bed,
        "patient_note": patient_note,
        "kind": str(kind),
        "event_id": event_id,
        "event_title": event_title,
        "event_phrase": phrase,
        "kind_label": kind_display,
        "summary": summary,
        "time": time_str,
        "time_short": hms,
        "severity": sev_label,
        "severity_raw": severity,
        "state": state_label,
        "state_raw": state,
        "title": title,
        "message": message,
        "hr": fields["hr_text"] or "",
        "posture": fields["posture"] or "",
        "sqi": "" if fields["sqi"] is None else str(fields["sqi"]),
        "temp": "" if fields["temp"] is None else f"{fields['temp']:g}",
        "humi": "" if fields["humi"] is None else f"{fields['humi']:g}",
        "pressure": "" if fields["press"] is None else f"{fields['press']:g}",
        "env_level": fields["env_level"],
        "light_state": fields["light_state"],
        "offline_s": "" if offline_s is None else f"{offline_s:g}",
        "#TITLE#": title,
        "#BED_NAME#": bed,
        "#DEVICE_ID#": str(device_id or ""),
        "#PATIENT_NOTE#": patient_note,
        "#KIND#": kind_display,
        "#STATE#": state_label,
        "#TIME#": time_str,
        "#TIMESTAMP#": str(reference_ms),
        "#SEVERITY#": sev_label,
        "#RULE_NAME#": summary,
        "#MESSAGE#": summary,
        "#SUMMARY#": summary,
        "#EVENT_PHRASE#": phrase,
        "#HR#": fields["hr_text"] or "",
        "#POSTURE#": fields["posture"] or "",
        "#SQI#": "" if fields["sqi"] is None else str(fields["sqi"]),
        "#TEMP#": "" if fields["temp"] is None else f"{fields['temp']:g}",
        "#HUMI#": "" if fields["humi"] is None else f"{fields['humi']:g}",
        "#PRESSURE#": "" if fields["press"] is None else f"{fields['press']:g}",
        "#ENV_LEVEL#": fields["env_level"],
        "#LIGHT_STATE#": fields["light_state"],
        "#OFFLINE_S#": "" if offline_s is None else f"{offline_s:g}",
    }

    return {
        "title": title,
        "message": message,
        "summary": summary,
        "text": f"{title}\n{message}",
        "markdown": markdown,
        "wecom_markdown": wecom_markdown,
        "feishu_card": feishu_card,
        "kind": str(kind),
        "state": state,
        "state_label": state_label,
        "severity": severity,
        "severity_label": sev_label,
        "device_id": str(device_id or ""),
        "bed_name": bed,
        "event_id": event_id,
        "time": time_str,
        "time_short": hms,
        "context": context,
    }


# ---------------------------------------------------------------------------
# provider request builders / response validation
# ---------------------------------------------------------------------------
def _serverchan_url(target: str) -> str:
    value = str(target or "").strip()
    if value.startswith(("http://", "https://")):
        return value
    if not value:
        raise ValueError("Server酱 SendKey 不能为空")
    match = re.fullmatch(r"sctp(\d+)t([A-Za-z0-9]+)", value)
    if match:
        uid, _ = match.groups()
        return f"https://{uid}.push.ft07.com/send/{value}.send"
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", value):
        raise ValueError("Server酱 SendKey 格式不正确")
    return f"https://sctapi.ftqq.com/{value}.send"


def _append_query(url: str, params: dict[str, str]) -> str:
    parts = urlsplit(url)
    extra = urlencode(params)
    query = f"{parts.query}&{extra}" if parts.query else extra
    return urlunsplit((parts.scheme, parts.netloc, parts.path, query, parts.fragment))


def _dingtalk_signature(secret: str) -> dict[str, str]:
    timestamp = str(int(time.time() * 1000))
    digest = hmac.new(
        secret.encode("utf-8"),
        f"{timestamp}\n{secret}".encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return {"timestamp": timestamp, "sign": base64.b64encode(digest).decode("utf-8")}


def _feishu_signature(secret: str) -> dict[str, str]:
    timestamp = str(int(time.time()))
    # Feishu: HMAC-SHA256(key=f"{timestamp}\n{secret}", msg=b"") base64.
    digest = hmac.new(
        f"{timestamp}\n{secret}".encode("utf-8"),
        b"",
        hashlib.sha256,
    ).digest()
    return {"timestamp": timestamp, "sign": base64.b64encode(digest).decode("utf-8")}


def _build_request(
    channel: dict[str, Any], message: dict[str, Any]
) -> tuple[str, dict[str, str], dict[str, Any]]:
    provider = str(channel.get("provider") or "")
    target = str(channel.get("target") or "").strip()
    secret = str(channel.get("secret") or "")
    headers = {"Content-Type": "application/json; charset=utf-8"}
    if provider == "serverchan":
        url = _serverchan_url(target)
        body = {"title": message["title"], "desp": message["markdown"]}
        return url, headers, body
    if provider == "wecom":
        if not target.startswith(("http://", "https://")):
            raise ValueError("企业微信 Webhook 必须是 http(s) 地址")
        body = {"msgtype": "markdown", "markdown": {"content": message["wecom_markdown"]}}
        return target, headers, body
    if provider == "dingtalk":
        if not target.startswith(("http://", "https://")):
            raise ValueError("钉钉 Webhook 必须是 http(s) 地址")
        url = _append_query(target, _dingtalk_signature(secret)) if secret else target
        body = {
            "msgtype": "markdown",
            "markdown": {
                "title": f"心迹监护 · {message['title']}",
                "text": message["markdown"],
            },
        }
        return url, headers, body
    if provider == "feishu":
        if not target.startswith(("http://", "https://")):
            raise ValueError("飞书 Webhook 必须是 http(s) 地址")
        body: dict[str, Any] = {
            "msg_type": "interactive",
            "card": message["feishu_card"],
        }
        if secret:
            body.update(_feishu_signature(secret))
        return target, headers, body
    raise ValueError(f"不支持的通知平台: {provider or 'unknown'}")


def _business_error(provider: str, data: dict[str, Any]) -> str | None:
    """Return an error string when a 2xx response still reports failure."""

    def code_of(*keys: str) -> int | None:
        for key in keys:
            if key not in data or data[key] in (None, ""):
                continue
            try:
                return int(data[key])
            except (TypeError, ValueError):
                return None
        return None

    if provider == "serverchan":
        code = code_of("code", "errno")
        if code not in (None, 0):
            detail = data.get("message") or data.get("errmsg") or ""
            return f"Server酱返回失败（code={code}）: {detail}"[:500]
        return None
    if provider in ("wecom", "dingtalk"):
        code = code_of("errcode")
        if code not in (None, 0):
            return f"{provider} 返回失败（errcode={code}）: {data.get('errmsg') or ''}"[
                :500
            ]
        return None
    if provider == "feishu":
        code = code_of("code", "StatusCode")
        if code not in (None, 0):
            detail = data.get("msg") or data.get("StatusMessage") or ""
            return f"飞书返回失败（code={code}）: {detail}"[:500]
        return None
    return None


# ---------------------------------------------------------------------------
# notifier
# ---------------------------------------------------------------------------
class Notifier:
    def __init__(self, settings: Settings, store: Store) -> None:
        self.settings = settings
        self.store = store
        self._http: httpx.AsyncClient | None = None

    # ------------------------------------------------------------------ #
    async def start(self) -> None:
        """Create the long-lived HTTP client at application startup."""
        self._client()

    def _client(self) -> httpx.AsyncClient:
        if self._http is None or self._http.is_closed:
            self._http = httpx.AsyncClient(
                timeout=self.settings.webhook_timeout_s,
                follow_redirects=False,
            )
        return self._http

    async def close(self) -> None:
        if self._http is not None:
            try:
                await self._http.aclose()
            finally:
                self._http = None

    # ------------------------------------------------------------------ #
    async def send_notification(
        self,
        channel: dict[str, Any],
        message: dict[str, Any],
        *,
        device_id: str | None = None,
    ) -> dict[str, Any]:
        """Deliver one composed message through one channel and log it."""
        channel_id = int(channel.get("id") or 0)
        channel_name = str(channel.get("name") or "")
        provider = str(channel.get("provider") or "")
        started = time.perf_counter()
        status_code: int | None = None
        preview: str | None = None
        error: str | None = None
        ok = False
        data: dict[str, Any] = {}

        try:
            for attempt in range(2):
                url, headers, body = _build_request(channel, message)
                await self._check_url(url)
                try:
                    response = await self._client().post(
                        url, headers=headers, json=body
                    )
                except Exception:
                    if attempt == 0:
                        await asyncio.sleep(0.3)
                        continue
                    raise
                status_code = int(response.status_code)
                preview = (response.text or "")[:500]
                try:
                    parsed = response.json()
                except ValueError:
                    parsed = {}
                data = parsed if isinstance(parsed, dict) else {}
                if status_code >= 500 and attempt == 0:
                    await asyncio.sleep(0.3)
                    continue
                break
            ok = status_code is not None and 200 <= status_code < 300
            if ok:
                business_error = _business_error(provider, data)
                if business_error:
                    ok = False
                    error = business_error
            elif error is None:
                error = f"HTTP {status_code}"
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"[:500]
            ok = False

        latency_ms = max(0, int((time.perf_counter() - started) * 1000))
        message_preview = str(message.get("summary") or "")[:500]
        result = {
            "ok": bool(ok),
            "status_code": status_code,
            "latency_ms": latency_ms,
            "response_preview": preview,
            "message_preview": message_preview,
            "error": error,
        }
        try:
            await asyncio.to_thread(
                self.store.insert_notify_log,
                channel_id=channel_id,
                channel_name=channel_name,
                owner_user_id=int(channel.get("owner_user_id") or 0),
                device_id=device_id or message.get("device_id") or None,
                rule_name=str(message.get("kind") or ""),
                title=str(message.get("title") or ""),
                ok=bool(ok),
                status_code=status_code,
                latency_ms=latency_ms,
                response_preview=preview,
                error=error,
                provider=provider,
                event_kind=str(message.get("kind") or "") or None,
                state=str(message.get("state") or "") or None,
                message_preview=message_preview,
            )
        except Exception:  # pragma: no cover - logging must not break pushes
            logger.exception("failed to persist notify log for channel %s", channel_id)
        return result

    async def send_many(
        self,
        channels: Iterable[dict[str, Any]],
        message: dict[str, Any],
        *,
        device_id: str | None = None,
    ) -> list[dict[str, Any]]:
        results = await asyncio.gather(
            *(
                self.send_notification(channel, message, device_id=device_id)
                for channel in channels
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

    # Backwards-compatible alias used by the API ``/test`` endpoint.
    async def test_channel(
        self,
        channel: dict[str, Any],
        message: dict[str, Any],
        *,
        device_id: str | None = None,
        rule_name: str = "通道测试",
    ) -> dict[str, Any]:
        del rule_name
        return await self.send_notification(
            channel, message, device_id=device_id
        )

    # ------------------------------------------------------------------ #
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
                raise ValueError(
                    "目标地址属于私网/保留地址，已被 ECG_WEBHOOK_ALLOW_PRIVATE 拦截"
                )


__all__ = [
    "NOTIFY_TOKENS",
    "Notifier",
    "compose_notification",
    "format_duration",
    "render_template",
]
