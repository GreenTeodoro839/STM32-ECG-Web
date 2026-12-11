"""Edge-event notification rules and the device-offline guard.

All clinical and environmental decisions happen on the STM32 itself.  The
cloud never re-evaluates vital-sign thresholds: it only forwards notification
pushes when the device reports an ``EVENT`` frame, plus a device-offline guard
evaluated on the 1 Hz heartbeat.

Two trigger types exist:

``event``
    Fires when the device reports a matching edge event (``EVENT`` frame with
    ``state="on"``).  Only a notification is sent -- no second ``events`` row
    is ever created from a rule.  When the device reports ``state="off"`` and
    the rule opted into ``notify_on_recover``, a ``#STATE#=恢复`` push is sent.

``offline``
    Fires once when the device has been offline for at least ``offline_s``
    seconds.  The cloud writes one ``kind="offline"``, ``source="offline"``
    event (a connectivity fact, not a clinical finding), pushes the
    notification, and closes the event + optionally pushes a recovery notice
    when the device reconnects.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Iterable

from .models import EDGE_EVENT_KINDS, kind_label, posture_label, rule_to_item
from .notifier import render_template

logger = logging.getLogger(__name__)

#: Four intuitive presets returned by ``GET /api/alarm-presets``.
ALARM_PRESETS: list[dict[str, Any]] = [
    {
        "preset_key": "sos_fall",
        "name": "SOS / 跌倒急救推送",
        "description": "设备上报 SOS 呼救或跌倒事件时立即推送急救通知。",
        "enabled": True,
        "severity": "critical",
        "trigger_type": "event",
        "event_kinds": ["sos", "fall"],
        "offline_s": None,
        "cooldown_s": 30,
        "notify_on_recover": False,
        "title_template": "【#BED_NAME#】紧急： #KIND#",
        "message_template": (
            "#TIME# #BED_NAME# 发生 #KIND#（患者 #PATIENT_NOTE#），"
            "当前心率 #HR# bpm，姿态 #POSTURE#，请立即查看！"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "hr_rhythm",
        "name": "心率与心律异常推送",
        "description": "设备本地判定心动过速、心动过缓或心律异常并上报事件时推送通知。",
        "enabled": True,
        "severity": "high",
        "trigger_type": "event",
        "event_kinds": ["tachy", "brady", "arrhythmia"],
        "offline_s": None,
        "cooldown_s": 120,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】#RULE_NAME#",
        "message_template": (
            "#TIME# 设备上报 #KIND#（#STATE#），心率 #HR# bpm（R-R #RR# ms，"
            "信号质量 #SQI#），姿态 #POSTURE#，体动 #MOTION#。"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "lead_env",
        "name": "导联脱落与环境预警推送",
        "description": "设备上报导联脱落或温度、湿度、气压异常事件时推送通知。",
        "enabled": True,
        "severity": "warn",
        "trigger_type": "event",
        "event_kinds": ["lead_off", "env_temp", "env_humi", "env_pressure"],
        "offline_s": None,
        "cooldown_s": 300,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】#RULE_NAME#",
        "message_template": (
            "#TIME# 设备上报 #KIND#（#STATE#），室温 #TEMP#°C、湿度 #HUMI#%、"
            "气压 #PRESSURE# hPa，环境评级 #ENV_LEVEL#，信号质量 #SQI#。"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "link_offline",
        "name": "设备离线守卫",
        "description": "设备离线超过 60 秒时推送通知，恢复在线后自动解除并推送恢复通知。",
        "enabled": True,
        "severity": "warn",
        "trigger_type": "offline",
        "event_kinds": [],
        "offline_s": 60,
        "cooldown_s": 300,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】#RULE_NAME#",
        "message_template": (
            "#TIME# 设备 #DEVICE_ID# 的离线告警已#STATE#，已离线 #OFFLINE_S# 秒，"
            "请检查设备供电与 4G 信号。"
        ),
        "channel_ids": [],
    },
]

TRIGGER_TYPES = frozenset({"event", "offline"})
#: ``offline_s`` must be a positive integer; 60 s is the documented default.
DEFAULT_OFFLINE_S = 60
MAX_OFFLINE_S = 30 * 24 * 3600


# ---------------------------------------------------------------------------
# validation shared with the API layer
# ---------------------------------------------------------------------------
def validate_rule(
    *,
    trigger_type: str,
    event_kinds: Iterable[Any] | None,
    offline_s: Any,
    cooldown_s: Any,
) -> dict[str, Any]:
    """Normalise + validate a rule trigger, raising ``ValueError`` on bad input.

    Returns the canonical ``trigger_type`` / ``event_kinds`` / ``offline_s``
    triple stored in ``alarm_rules``.
    """
    trigger = str(trigger_type or "event").strip().lower()
    if trigger not in TRIGGER_TYPES:
        raise ValueError("trigger_type 必须是 event 或 offline")
    try:
        cooldown = int(cooldown_s or 0)
    except (TypeError, ValueError) as exc:
        raise ValueError("cooldown_s 必须是整数") from exc
    if cooldown < 0:
        raise ValueError("cooldown_s 不能为负数")

    if trigger == "event":
        kinds: list[str] = []
        for raw in event_kinds or []:
            kind = str(raw or "").strip()
            if kind and kind not in kinds:
                kinds.append(kind)
        if not kinds:
            raise ValueError("设备上报事件规则至少需要选择一个事件类型")
        unknown = [kind for kind in kinds if kind not in EDGE_EVENT_KINDS]
        if unknown:
            raise ValueError(f"不支持的端侧事件类型: {', '.join(unknown)}")
        return {"trigger_type": "event", "event_kinds": kinds, "offline_s": None}

    if offline_s is None or str(offline_s).strip() == "":
        seconds = DEFAULT_OFFLINE_S
    else:
        try:
            seconds = int(offline_s)
        except (TypeError, ValueError) as exc:
            raise ValueError("offline_s 必须是正整数秒") from exc
    if seconds <= 0:
        raise ValueError("offline_s 必须是正整数秒")
    if seconds > MAX_OFFLINE_S:
        raise ValueError(f"offline_s 不能超过 {MAX_OFFLINE_S} 秒")
    return {"trigger_type": "offline", "event_kinds": [], "offline_s": seconds}


# ---------------------------------------------------------------------------
# template context
# ---------------------------------------------------------------------------
def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float):
        return f"{value:g}"
    return str(value)


def build_metric_context(session: Any, now_ms: int) -> dict[str, Any]:
    """Read the current device snapshot for template rendering."""
    vitals = session.vitals or {}
    imu = session.imu or {}
    env = session.env or {}
    last_frame = int(session.last_frame_ms or 0)
    if session.online:
        offline_s = 0.0
    else:
        reference = last_frame or int(getattr(session, "created_at_ms", 0) or 0)
        offline_s = (
            max(0.0, (int(now_ms) - reference) / 1000.0) if reference else 0.0
        )
    hr = vitals.get("hr")
    rr_ms = vitals.get("rr_ms")
    has_live = session.last_block_seq is not None
    has_telemetry = int(session.last_telemetry_ms or 0) > 0
    return {
        # 0 means "no valid heart rate yet" (PROTOCOL §4.2).
        "hr": hr if isinstance(hr, (int, float)) and hr > 0 else None,
        "rr_ms": rr_ms if isinstance(rr_ms, (int, float)) and rr_ms > 0 else None,
        "sqi": vitals.get("sqi") if has_live else None,
        "rhythm_code": vitals.get("rhythm_code") if has_live else None,
        "motion_score": imu.get("motion_score") if has_telemetry else None,
        "tilt_deg": imu.get("tilt_deg") if has_telemetry else None,
        "posture": imu.get("posture") if has_telemetry else None,
        "temp_c": env.get("temp_c"),
        "humi_pct": env.get("humi_pct"),
        "press_hpa": env.get("press_hpa"),
        "lux": env.get("lux"),
        "light_state": env.get("light_state") if has_telemetry else None,
        "env_level": env.get("env_level") if has_telemetry else None,
        "offline_s": round(offline_s, 1),
    }


def template_values(
    session: Any,
    context: dict[str, Any],
    rule: dict[str, Any],
    *,
    state_label: str,
    kind: str,
    now_ms: int,
) -> dict[str, str]:
    """Build the ``#TAG# -> text`` mapping used by rule and channel templates."""
    rhythm_code = context.get("rhythm_code")
    values: dict[str, str] = {
        "#BED_NAME#": str(session.bed_name or session.device_id),
        "#DEVICE_ID#": str(session.device_id),
        "#PATIENT_NOTE#": str(session.patient_note or ""),
        "#RULE_NAME#": str(rule.get("name") or ""),
        "#SEVERITY#": str(rule.get("severity") or ""),
        "#KIND#": kind_label(kind),
        "#STATE#": str(state_label),
        "#TIME#": time.strftime(
            "%Y-%m-%d %H:%M:%S", time.localtime(int(now_ms) / 1000.0)
        ),
        "#TIMESTAMP#": str(int(now_ms)),
        "#HR#": _text(context.get("hr")),
        "#RR#": _text(context.get("rr_ms")),
        "#SQI#": _text(context.get("sqi")),
        "#POSTURE#": posture_label(context.get("posture")),
        "#MOTION#": _text(context.get("motion_score")),
        "#TEMP#": _text(context.get("temp_c")),
        "#HUMI#": _text(context.get("humi_pct")),
        "#PRESSURE#": _text(context.get("press_hpa")),
        "#LUX#": _text(context.get("lux")),
        "#ENV_LEVEL#": str(context.get("env_level") or ""),
        "#LIGHT_STATE#": str(context.get("light_state") or ""),
        "#RHYTHM_CODE#": _text(rhythm_code),
        "#OFFLINE_S#": _text(context.get("offline_s")),
    }
    return values


def _default_title(rule: dict[str, Any]) -> str:
    return str(rule.get("title_template") or "【#BED_NAME#】#RULE_NAME#")


def _default_message(rule: dict[str, Any], *, kind: str, state_label: str) -> str:
    template = str(rule.get("message_template") or "")
    if template:
        return template
    if rule.get("trigger_type") == "offline":
        if state_label == "恢复":
            return "#TIME# 设备 #DEVICE_ID# 已恢复在线，#RULE_NAME# 解除（离线 #OFFLINE_S# 秒）。"
        return "#TIME# 设备 #DEVICE_ID# 已离线 #OFFLINE_S# 秒，请检查设备供电与 4G 信号。"
    if state_label == "恢复":
        return "#TIME# #BED_NAME# 的 #KIND# 已恢复（#RULE_NAME#），当前心率 #HR# bpm。"
    return (
        "#TIME# #BED_NAME# 收到设备上报 #KIND#（#RULE_NAME#），"
        "当前心率 #HR# bpm，姿态 #POSTURE#，室温 #TEMP#°C。"
    )


def render_rule_message(
    session: Any,
    rule: dict[str, Any],
    context: dict[str, Any],
    *,
    kind: str,
    state_label: str,
    now_ms: int,
) -> tuple[str, str, dict[str, str]]:
    values = template_values(
        session, context, rule, state_label=state_label, kind=kind, now_ms=now_ms
    )
    title = render_template(_default_title(rule), values)
    message = render_template(
        _default_message(rule, kind=kind, state_label=state_label), values
    )
    values["#TITLE#"] = title
    values["#MESSAGE#"] = message
    return title, message, values


# ---------------------------------------------------------------------------
# evaluator
# ---------------------------------------------------------------------------
class RuleEvaluator:
    """Push notifications for one :class:`DeviceSession`.

    Event rules are driven by :meth:`on_event` / :meth:`on_event_off` from the
    EVENT handler; offline rules are driven by :meth:`evaluate_offline` on the
    1 Hz heartbeat and :meth:`on_online` on reconnect.
    """

    def __init__(self, session: Any) -> None:
        self.session = session
        self.rules: list[dict[str, Any]] = []
        self.states: dict[int, dict[str, Any]] = {}

    def reset(self) -> None:
        self.states.clear()

    def set_rules(self, rows: Iterable[dict[str, Any]]) -> None:
        self.rules = [rule_to_item(row) for row in rows if row is not None]
        valid_ids = {int(rule["id"]) for rule in self.rules}
        self.states = {
            rule_id: state
            for rule_id, state in self.states.items()
            if rule_id in valid_ids
        }

    def _state(self, rule_id: int) -> dict[str, Any]:
        return self.states.setdefault(
            int(rule_id),
            {
                "last_trigger": None,
                "active": False,
                "event_id": None,
                "active_kinds": set(),
            },
        )

    def restore_active_events(self, rows: Iterable[dict[str, Any]]) -> None:
        """Adopt still-active offline events after a service restart."""
        known = {
            int(rule["id"])
            for rule in self.rules
            if rule.get("trigger_type") == "offline"
        }
        for row in rows:
            if str(row.get("source")) != "offline":
                continue
            meta = _json_object(row.get("meta_json"))
            try:
                rule_id = int(meta.get("rule_id"))
            except (TypeError, ValueError):
                continue
            if rule_id not in known:
                continue
            t_start = int(row.get("t_start_ms") or 0)
            self.states[rule_id] = {
                "last_trigger": t_start,
                "active": True,
                "event_id": int(row.get("id") or 0),
                "active_kinds": set(),
            }

    # -- event rules ---------------------------------------------------- #
    async def on_event(self, now_ms: int, *, kind: str) -> None:
        """Push notifications for a device-reported event (never create one)."""
        if kind not in EDGE_EVENT_KINDS:
            return
        now_ms = int(now_ms)
        context = build_metric_context(self.session, now_ms)
        for rule in list(self.rules):
            if (
                not rule.get("enabled", True)
                or rule.get("trigger_type") != "event"
                or kind not in (rule.get("event_kinds") or [])
            ):
                continue
            state = self._state(int(rule["id"]))
            if self._cooling_down(rule, state, now_ms):
                continue
            state["last_trigger"] = now_ms
            state["active_kinds"].add(kind)
            _, _, values = render_rule_message(
                self.session,
                rule,
                context,
                kind=kind,
                state_label="触发",
                now_ms=now_ms,
            )
            await self._notify(rule, values)
            logger.info(
                "event rule %s (%s) notified %s on %s",
                rule.get("id"),
                rule.get("name"),
                kind,
                self.session.device_id,
            )

    async def on_event_off(self, now_ms: int, *, kind: str) -> None:
        """Push a recovery notification for a previously notified event."""
        now_ms = int(now_ms)
        context = build_metric_context(self.session, now_ms)
        for rule in list(self.rules):
            if (
                not rule.get("enabled", True)
                or rule.get("trigger_type") != "event"
                or kind not in (rule.get("event_kinds") or [])
                or not rule.get("notify_on_recover")
            ):
                continue
            state = self.states.get(int(rule["id"]))
            if state is None or kind not in state.get("active_kinds", set()):
                continue
            state["active_kinds"].discard(kind)
            _, _, values = render_rule_message(
                self.session,
                rule,
                context,
                kind=kind,
                state_label="恢复",
                now_ms=now_ms,
            )
            await self._notify(rule, values)
            logger.info(
                "event rule %s (%s) recovered %s on %s",
                rule.get("id"),
                rule.get("name"),
                kind,
                self.session.device_id,
            )

    # -- offline guard -------------------------------------------------- #
    async def evaluate_offline(self, now_ms: int) -> None:
        """Evaluate ``offline`` rules on the 1 Hz heartbeat tick."""
        now_ms = int(now_ms)
        offline_rules = [
            rule
            for rule in self.rules
            if rule.get("enabled", True)
            and rule.get("trigger_type") == "offline"
        ]
        if not offline_rules:
            return
        context = build_metric_context(self.session, now_ms)
        online = bool(self.session.online)
        for rule in offline_rules:
            state = self._state(int(rule["id"]))
            if online:
                if state.get("active"):
                    await self._recover_offline(
                        rule, state, now_ms, context, state_label="恢复"
                    )
                continue
            if state.get("active"):
                continue
            offline_s = float(context.get("offline_s") or 0.0)
            if offline_s < int(rule.get("offline_s") or DEFAULT_OFFLINE_S):
                continue
            if self._cooling_down(rule, state, now_ms):
                continue
            await self._trigger_offline(rule, state, now_ms, context)

    async def on_online(self, now_ms: int) -> None:
        """Close active offline events immediately when a device reconnects."""
        now_ms = int(now_ms)
        active = [
            rule
            for rule in self.rules
            if rule.get("trigger_type") == "offline"
            and self.states.get(int(rule["id"]), {}).get("active")
        ]
        now_context = build_metric_context(self.session, now_ms)
        for rule in active:
            state = self.states[int(rule["id"])]
            await self._recover_offline(
                rule, state, now_ms, now_context, state_label="恢复"
            )
        await self.close_orphan_offline_events(now_ms)

    async def close_orphan_offline_events(self, now_ms: int) -> None:
        """Close active offline events whose rule was deleted or disabled."""
        now_ms = int(now_ms)
        tracked = {
            int(state["event_id"])
            for state in self.states.values()
            if state.get("event_id") is not None
        }
        for event_id, row in list(self.session.active_events.items()):
            if int(event_id) in tracked or str(row.get("source")) != "offline":
                continue
            try:
                await asyncio.to_thread(
                    self.session.manager.store.close_event,
                    int(event_id),
                    now_ms,
                    "off",
                )
            except Exception:  # pragma: no cover - DB failure must not kill rules
                logger.exception("failed to close orphan offline event %s", event_id)
                continue
            closed = dict(row)
            closed["state"] = "off"
            closed["t_end_ms"] = now_ms
            self.session.active_events.pop(int(event_id), None)
            self.session.recompute_alarms()
            self.session.manager.broadcast_event(self.session, "off", closed)

    async def _trigger_offline(
        self,
        rule: dict[str, Any],
        state: dict[str, Any],
        now_ms: int,
        context: dict[str, Any],
    ) -> None:
        session = self.session
        kind = "offline"
        title, message, values = render_rule_message(
            session,
            rule,
            context,
            kind=kind,
            state_label="触发",
            now_ms=now_ms,
        )
        event_uid = (
            f"{session.boot_id or session.device_id}-offline-"
            f"{int(rule['id'])}-{now_ms}"
        )[:120]
        try:
            row = await asyncio.to_thread(
                session.manager.store.insert_event,
                {
                    "event_uid": event_uid,
                    "device_id": session.device_id,
                    "kind": kind,
                    "severity": str(rule.get("severity") or "warn")[:16],
                    "title": title[:255] or "设备离线",
                    "state": "on",
                    "source": "offline",
                    "t_start_ms": now_ms,
                    "t_end_ms": None,
                    "meta": {
                        "rule_id": int(rule["id"]),
                        "rule_name": rule.get("name"),
                        "preset_key": rule.get("preset_key"),
                        "offline_s": context.get("offline_s"),
                        "message": message,
                    },
                    "fs": session.fs,
                },
            )
        except Exception:  # pragma: no cover - DB failure must not kill rules
            logger.exception(
                "failed to create offline event for %s", session.device_id
            )
            return
        state["last_trigger"] = now_ms
        state["active"] = True
        state["event_id"] = int(row["id"])
        session.active_events[int(row["id"])] = row
        session.recompute_alarms()
        session.manager.broadcast_event(session, "on", row)
        await self._notify(rule, values)
        logger.warning(
            "device %s offline for %.1fs: rule %s (%s) fired (event %s)",
            session.device_id,
            float(context.get("offline_s") or 0.0),
            rule.get("id"),
            rule.get("name"),
            row["id"],
        )

    async def _recover_offline(
        self,
        rule: dict[str, Any],
        state: dict[str, Any],
        now_ms: int,
        context: dict[str, Any],
        *,
        state_label: str,
    ) -> None:
        session = self.session
        event_id = state.get("event_id")
        state["active"] = False
        state["event_id"] = None
        row: dict[str, Any] | None = None
        if event_id is not None:
            try:
                await asyncio.to_thread(
                    session.manager.store.close_event, int(event_id), now_ms, "off"
                )
            except Exception:  # pragma: no cover - DB failure must not kill rules
                logger.exception("failed to close offline event %s", event_id)
            row = session.active_events.pop(int(event_id), None)
            if row is not None:
                closed = dict(row)
                closed["state"] = "off"
                closed["t_end_ms"] = now_ms
                session.recompute_alarms()
                session.manager.broadcast_event(session, "off", closed)
        if not rule.get("notify_on_recover"):
            return
        recover_context = dict(context)
        if float(recover_context.get("offline_s") or 0.0) <= 0.0:
            reference = int(
                session.last_frame_ms
                or (row.get("t_start_ms") if row is not None else 0)
                or 0
            )
            if reference > 0 and now_ms > reference:
                recover_context["offline_s"] = round((now_ms - reference) / 1000.0, 1)
        _, _, values = render_rule_message(
            session,
            rule,
            recover_context,
            kind="offline",
            state_label=state_label,
            now_ms=now_ms,
        )
        await self._notify(rule, values)

    # -- shared helpers ------------------------------------------------- #
    @staticmethod
    def _cooling_down(
        rule: dict[str, Any], state: dict[str, Any], now_ms: int
    ) -> bool:
        last_trigger = state.get("last_trigger")
        if last_trigger is None:
            return False
        cooldown_ms = max(0, int(rule.get("cooldown_s") or 0)) * 1000
        return int(now_ms) - int(last_trigger) < cooldown_ms

    async def _notify(
        self, rule: dict[str, Any], values: dict[str, str]
    ) -> None:
        channel_ids = [
            int(value) for value in (rule.get("channel_ids") or []) if value is not None
        ]
        notifier = getattr(self.session.manager, "notifier", None)
        if notifier is not None and channel_ids:
            coro = notifier.send_rule(
                channel_ids=channel_ids,
                context=dict(values),
                device_id=self.session.device_id,
                rule_name=str(rule.get("name") or ""),
            )
            self.session.manager.schedule(coro)
        # WeChat subscribe-message push is independent of the generic HTTP
        # channels: bound device members are notified even when the rule has
        # ``channel_ids=[]``.
        wechat = getattr(self.session.manager, "wechat", None)
        if wechat is not None and getattr(wechat, "push_configured", False):
            coro = wechat.send_rule_to_device_members(
                device_id=self.session.device_id,
                context=dict(values),
                rule_name=str(rule.get("name") or ""),
            )
            self.session.manager.schedule(coro)


def _json_object(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}
