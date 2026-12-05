"""Custom alarm rule presets and the per-device rule evaluation engine.

Rules are stored in ``alarm_rules`` and evaluated both on the live ECG stream
and on the 1 Hz heartbeat tick (so ``offline_s`` rules still fire while a
device is disconnected).

Supported condition metrics (API_CONTRACT §4):

* numeric: ``hr``, ``rr_ms``, ``sqi``, ``motion_score``, ``tilt_deg``,
  ``temp_c``, ``humi_pct``, ``press_hpa``, ``lux``, ``offline_s``
* enum / event: ``rhythm_code``, ``posture``, ``light_state``, ``env_level``,
  ``net``, ``event_kind``

``event_kind`` rules are one-shot: they match only when the corresponding edge
event arrives (duration debounce does not apply).  Threshold rules require the
conditions to hold for ``duration_s`` seconds and respect ``cooldown_s``
between triggers.  When a rule recovers and ``notify_on_recover`` is set, a
``#STATE#=恢复`` notification is sent and the rule-created event is closed.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any, Iterable

from .models import posture_label, rule_to_item
from .notifier import render_template

logger = logging.getLogger(__name__)

NUMERIC_METRICS = frozenset(
    {
        "hr",
        "rr_ms",
        "sqi",
        "motion_score",
        "tilt_deg",
        "temp_c",
        "humi_pct",
        "press_hpa",
        "lux",
        "offline_s",
    }
)
ENUM_METRICS = frozenset(
    {
        "rhythm_code",
        "posture",
        "light_state",
        "env_level",
        "net",
        "event_kind",
    }
)
SUPPORTED_METRICS = NUMERIC_METRICS | ENUM_METRICS
NUMERIC_OPS = frozenset({">", ">=", "<", "<=", "==", "!=", "in"})
ENUM_OPS = frozenset({"==", "!=", "in"})
EVENT_KINDS = frozenset(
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
        "net_switch",
    }
)

#: 6 built-in presets returned by ``GET /api/alarm-presets``.
ALARM_PRESETS: list[dict[str, Any]] = [
    {
        "preset_key": "hr_classic",
        "name": "经典心率上下限",
        "description": "心率持续高于 120 bpm 或低于 50 bpm 时报警（默认抑制体动伪影）。",
        "enabled": True,
        "severity": "high",
        "logic": "OR",
        "conditions": [
            {"metric": "hr", "op": ">", "value": 120},
            {"metric": "hr", "op": "<", "value": 50},
        ],
        "duration_s": 8,
        "cooldown_s": 120,
        "ignore_motion_artifact": True,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】#RULE_NAME#告警",
        "message_template": (
            "#TIME# 检测到心率异常 #HR# bpm（R-R #RR# ms，信号质量 #SQI#），"
            "当前姿态 #POSTURE#，体动 #MOTION#，室温 #TEMP#°C"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "sos_fall",
        "name": "SOS / 跌倒急救",
        "description": "端侧 SOS 长按或跌倒事件立即推送急救通知。",
        "enabled": True,
        "severity": "critical",
        "logic": "OR",
        "conditions": [{"metric": "event_kind", "op": "in", "value": ["sos", "fall"]}],
        "duration_s": 0,
        "cooldown_s": 30,
        "ignore_motion_artifact": False,
        "notify_on_recover": False,
        "title_template": "【#BED_NAME#】紧急： #KIND#",
        "message_template": (
            "#TIME# #BED_NAME# 发生 #KIND#（患者 #PATIENT_NOTE#），"
            "当前心率 #HR# bpm，请立即查看！"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "resting_tachy",
        "name": "静息心动过速守护",
        "description": "静息状态下（体动 < 20）心率持续超过 115 bpm 时报警。",
        "enabled": True,
        "severity": "high",
        "logic": "AND",
        "conditions": [
            {"metric": "hr", "op": ">", "value": 115},
            {"metric": "motion_score", "op": "<", "value": 20},
        ],
        "duration_s": 10,
        "cooldown_s": 60,
        "ignore_motion_artifact": True,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】#RULE_NAME#告警",
        "message_template": (
            "#TIME# 检测到静息心率 #HR# bpm（体动 #MOTION#），"
            "当前姿态 #POSTURE#，室温 #TEMP#°C"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "heat_stress",
        "name": "高温热应激预警",
        "description": "环境温度超过 32°C 或端侧评估为 danger 时报警。",
        "enabled": True,
        "severity": "high",
        "logic": "OR",
        "conditions": [
            {"metric": "temp_c", "op": ">=", "value": 32},
            {"metric": "env_level", "op": "==", "value": "danger"},
        ],
        "duration_s": 30,
        "cooldown_s": 300,
        "ignore_motion_artifact": False,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】#RULE_NAME#",
        "message_template": (
            "#TIME# 环境温度 #TEMP#°C、湿度 #HUMI#%，气压 #PRESSURE# hPa，"
            "端侧环境评级 #ENV_LEVEL#，请及时通风降温。"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "night_guard",
        "name": "夜间异常守护",
        "description": "夜间（灯态 night）出现心动过速/过缓/心律不齐时低打扰报警。",
        "enabled": True,
        "severity": "warn",
        "logic": "AND",
        "conditions": [
            {"metric": "light_state", "op": "==", "value": "night"},
            {"metric": "rhythm_code", "op": "in", "value": [2, 3, 4]},
        ],
        "duration_s": 5,
        "cooldown_s": 180,
        "ignore_motion_artifact": True,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】夜间守护提醒",
        "message_template": (
            "#TIME# 夜间检测到心律异常（码 #RHYTHM_CODE#），心率 #HR# bpm，"
            "姿态 #POSTURE#，体动 #MOTION#。"
        ),
        "channel_ids": [],
    },
    {
        "preset_key": "link_offline",
        "name": "链路 / 离线守卫",
        "description": "设备离线超过 60 秒时报警，恢复后自动推送恢复通知。",
        "enabled": True,
        "severity": "warn",
        "logic": "OR",
        "conditions": [{"metric": "offline_s", "op": ">=", "value": 60}],
        "duration_s": 0,
        "cooldown_s": 300,
        "ignore_motion_artifact": False,
        "notify_on_recover": True,
        "title_template": "【#BED_NAME#】#RULE_NAME#",
        "message_template": (
            "#TIME# 设备 #DEVICE_ID# 已离线 #OFFLINE_S# 秒（当前链路 #NET#），"
            "请检查电源与网络。"
        ),
        "channel_ids": [],
    },
]


# ---------------------------------------------------------------------------
# validation helpers shared with the API layer
# ---------------------------------------------------------------------------
def validate_rule(
    *,
    logic: str,
    conditions: Iterable[dict[str, Any]],
    duration_s: int,
    cooldown_s: int,
) -> list[dict[str, Any]]:
    """Normalise + validate rule conditions, raising ``ValueError`` on bad input."""
    logic = str(logic or "AND").upper()
    if logic not in ("AND", "OR"):
        raise ValueError("logic 必须是 AND 或 OR")
    if int(duration_s) < 0 or int(cooldown_s) < 0:
        raise ValueError("duration_s / cooldown_s 不能为负数")
    cleaned: list[dict[str, Any]] = []
    for raw in conditions:
        if not isinstance(raw, dict):
            raise ValueError("conditions 必须是对象数组")
        metric = str(raw.get("metric") or "")
        op = str(raw.get("op") or "")
        if metric not in SUPPORTED_METRICS:
            raise ValueError(f"不支持的指标: {metric}")
        allowed_ops = NUMERIC_OPS if metric in NUMERIC_METRICS else ENUM_OPS
        if op not in allowed_ops:
            raise ValueError(f"指标 {metric} 不支持运算符 {op}")
        if "value" not in raw:
            raise ValueError("condition 缺少 value")
        value = raw.get("value")
        if op == "in":
            if isinstance(value, str):
                value = [item.strip() for item in value.split(",") if item.strip()]
            if not isinstance(value, (list, tuple, set)) or not value:
                raise ValueError("in 运算符的 value 必须是非空数组")
            value = list(value)
        cleaned.append({"metric": metric, "op": op, "value": value})
    if not cleaned:
        raise ValueError("至少需要一个条件")
    return cleaned


# ---------------------------------------------------------------------------
# condition evaluation
# ---------------------------------------------------------------------------
def _as_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _coerce(metric: str, value: Any) -> Any:
    if metric in NUMERIC_METRICS or metric == "rhythm_code":
        number = _as_float(value)
        if number is None:
            return None
        return int(number) if float(number).is_integer() else number
    return None if value is None else str(value)


def _expected_list(value: Any) -> list[Any]:
    if isinstance(value, (list, tuple, set)):
        return list(value)
    if isinstance(value, str):
        return [item.strip() for item in value.split(",") if item.strip()]
    return [value]


def condition_matches(condition: dict[str, Any], context: dict[str, Any]) -> bool:
    metric = str(condition.get("metric") or "")
    op = str(condition.get("op") or "")
    expected = condition.get("value")
    actual_raw = context.get(metric)
    if actual_raw is None:
        return False
    actual = _coerce(metric, actual_raw)
    if actual is None:
        return False

    if op == "in":
        candidates = _expected_list(expected)
        coerced = [_coerce(metric, item) for item in candidates]
        return actual in [item for item in coerced if item is not None]

    if op in (">", ">=", "<", "<="):
        left, right = _as_float(actual), _as_float(expected)
        if left is None or right is None:
            return False
        return {
            ">": left > right,
            ">=": left >= right,
            "<": left < right,
            "<=": left <= right,
        }[op]

    if op == "==":
        if metric in NUMERIC_METRICS or metric == "rhythm_code":
            left, right = _as_float(actual), _as_float(expected)
            return left is not None and right is not None and left == right
        return str(actual) == str(expected)

    if op == "!=":
        if metric in NUMERIC_METRICS or metric == "rhythm_code":
            left, right = _as_float(actual), _as_float(expected)
            return left is not None and right is not None and left != right
        return str(actual) != str(expected)

    return False


def rule_is_event_rule(rule: dict[str, Any]) -> bool:
    return any(
        str(condition.get("metric")) == "event_kind"
        for condition in rule.get("conditions") or []
    )


def rule_matches(
    rule: dict[str, Any],
    context: dict[str, Any],
    *,
    event_kind: str | None = None,
) -> bool:
    if rule_is_event_rule(rule) and event_kind is None:
        return False
    conditions = rule.get("conditions") or []
    if not conditions:
        return False
    if (
        rule.get("ignore_motion_artifact")
        and context.get("motion_artifact")
        and not rule_is_event_rule(rule)
    ):
        return False
    results = [condition_matches(condition, context) for condition in conditions]
    if str(rule.get("logic") or "AND").upper() == "OR":
        return any(results)
    return all(results)


# ---------------------------------------------------------------------------
# context / template rendering
# ---------------------------------------------------------------------------
def build_metric_context(session: Any, now_ms: int, event_kind: str | None) -> dict[str, Any]:
    vitals = session.vitals or {}
    imu = session.imu or {}
    env = session.env or {}
    link = session.link or {}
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
        # 0 means "no valid heart rate yet" (PROTOCOL §4.2) and must not
        # satisfy e.g. a `hr < 50` bradycardia condition.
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
        "net": link.get("net"),
        "offline_s": round(offline_s, 1),
        "event_kind": event_kind,
        "motion_artifact": bool(imu.get("motion_artifact")),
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
    net_raw = str(context.get("net") or "wifi")
    rhythm_code = context.get("rhythm_code")
    values: dict[str, str] = {
        "#BED_NAME#": str(session.bed_name or session.device_id),
        "#DEVICE_ID#": str(session.device_id),
        "#PATIENT_NOTE#": str(session.patient_note or ""),
        "#RULE_NAME#": str(rule.get("name") or ""),
        "#SEVERITY#": str(rule.get("severity") or ""),
        "#KIND#": str(kind or "rule"),
        "#STATE#": str(state_label),
        "#TIME#": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(int(now_ms) / 1000.0)),
        "#TIMESTAMP#": str(int(now_ms)),
        "#HR#": _text(context.get("hr")),
        "#RR#": _text(context.get("rr_ms")),
        "#SQI#": _text(context.get("sqi")),
        "#POSTURE#": posture_label(context.get("posture")),
        "#MOTION#": _text(context.get("motion_score")),
        "#TEMP#": _text(context.get("temp_c")),
        "#HUMI#": _text(context.get("humi_pct")),
        "#PRESSURE#": _text(context.get("press_hpa")),
        "#NET#": "WiFi" if net_raw == "wifi" else "4G",
        "#LUX#": _text(context.get("lux")),
        "#ENV_LEVEL#": str(context.get("env_level") or ""),
        "#LIGHT_STATE#": str(context.get("light_state") or ""),
        "#RHYTHM_CODE#": _text(rhythm_code),
        "#OFFLINE_S#": _text(context.get("offline_s")),
    }
    return values


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float):
        return f"{value:g}"
    return str(value)


# ---------------------------------------------------------------------------
# evaluator
# ---------------------------------------------------------------------------
class RuleEvaluator:
    """Evaluate the enabled rules of one :class:`DeviceSession`."""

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

    def restore_active_events(self, rows: Iterable[dict[str, Any]]) -> None:
        """Adopt still-active rule events after a service restart."""
        known = {int(rule["id"]) for rule in self.rules}
        for row in rows:
            if str(row.get("source")) != "rule":
                continue
            try:
                meta = json.loads(row.get("meta_json") or "{}")
            except (TypeError, ValueError):
                continue
            if not isinstance(meta, dict):
                continue
            try:
                rule_id = int(meta.get("rule_id"))
            except (TypeError, ValueError):
                continue
            if rule_id not in known:
                continue
            t_start = int(row.get("t_start_ms") or 0)
            self.states[rule_id] = {
                "since": t_start,
                "last_trigger": t_start,
                "active": True,
                "event_id": int(row.get("id") or 0),
                "created_event": True,
                "kind": str(row.get("kind") or "rule"),
            }

    async def evaluate(
        self,
        now_ms: int,
        *,
        event_kind: str | None = None,
        recent_event: dict[str, Any] | None = None,
    ) -> None:
        if not self.rules:
            return
        context = build_metric_context(self.session, int(now_ms), event_kind)
        for rule in list(self.rules):
            if not rule.get("enabled", True):
                continue
            event_rule = rule_is_event_rule(rule)
            if event_rule and event_kind is None:
                continue
            state = self.states.setdefault(
                int(rule["id"]),
                {
                    "since": None,
                    "last_trigger": None,
                    "active": False,
                    "event_id": None,
                    "created_event": False,
                    "kind": "rule",
                },
            )
            matched = rule_matches(rule, context, event_kind=event_kind)
            if not matched:
                state["since"] = None
                if state.get("active"):
                    await self._recover(rule, state, context, int(now_ms))
                continue

            if state.get("active"):
                # Persistent threshold already alarming: wait for recovery.
                continue
            if state.get("since") is None:
                state["since"] = int(now_ms)
            duration_ms = max(0, int(rule.get("duration_s") or 0)) * 1000
            elapsed = int(now_ms) - int(state["since"])
            if not event_rule and elapsed < duration_ms:
                continue
            last_trigger = state.get("last_trigger")
            cooldown_ms = max(0, int(rule.get("cooldown_s") or 0)) * 1000
            if last_trigger is not None and int(now_ms) - int(last_trigger) < cooldown_ms:
                continue
            await self._trigger(
                rule,
                state,
                context,
                int(now_ms),
                event_kind=event_kind,
                recent_event=recent_event,
            )

    # ------------------------------------------------------------------ #
    async def _trigger(
        self,
        rule: dict[str, Any],
        state: dict[str, Any],
        context: dict[str, Any],
        now_ms: int,
        *,
        event_kind: str | None,
        recent_event: dict[str, Any] | None,
    ) -> None:
        session = self.session
        kind = self._event_kind(rule, event_kind)
        state["last_trigger"] = now_ms
        state["kind"] = kind

        values = template_values(
            session, context, rule, state_label="触发", kind=kind, now_ms=now_ms
        )
        title = render_template(
            str(rule.get("title_template") or "【#BED_NAME#】#RULE_NAME#告警"), values
        )
        message = render_template(
            str(
                rule.get("message_template")
                or "#TIME# #BED_NAME# 触发 #RULE_NAME#（#KIND#），心率 #HR# bpm。"
            ),
            values,
        )

        row: dict[str, Any] | None = None
        reused = (
            recent_event is not None
            and kind != "rule"
            and str(recent_event.get("kind")) == kind
            and str(recent_event.get("source") or "edge") != "rule"
            and abs(now_ms - int(recent_event.get("t_start_ms") or now_ms)) <= 3000
        )
        if reused:
            row = recent_event
            state["event_id"] = int(row["id"])
            state["created_event"] = False
        else:
            row = await self._create_event(rule, kind, context, now_ms, title, message)
            if row is not None:
                state["event_id"] = int(row["id"])
                state["created_event"] = True

        values["#TITLE#"] = title
        values["#MESSAGE#"] = message
        await self._notify(rule, values, now_ms, state_label="触发")

        if not rule_is_event_rule(rule):
            state["active"] = True
        # Event-kind rules are one-shot; cooldown still applies to the next one.
        if row is not None and row.get("id") is not None:
            logger.info(
                "rule %s (%s) triggered on %s", rule.get("id"), rule.get("name"), session.device_id
            )

    async def _recover(
        self,
        rule: dict[str, Any],
        state: dict[str, Any],
        context: dict[str, Any],
        now_ms: int,
    ) -> None:
        session = self.session
        state["active"] = False
        event_id = state.get("event_id")
        if state.get("created_event") and event_id is not None:
            try:
                await _to_thread(session.manager.store.close_event, int(event_id), now_ms, "off")
            except Exception:  # pragma: no cover - DB failure must not kill rules
                logger.exception("failed to close rule event %s", event_id)
            row = session.active_events.pop(int(event_id), None)
            if row is not None:
                closed = dict(row)
                closed["state"] = "off"
                closed["t_end_ms"] = now_ms
                session.recompute_alarms()
                session.manager.broadcast_event(session, "off", closed)
        state["event_id"] = None
        state["created_event"] = False
        state["since"] = None
        if not rule.get("notify_on_recover"):
            return
        kind = state.get("kind") or "rule"
        values = template_values(
            session, context, rule, state_label="恢复", kind=kind, now_ms=now_ms
        )
        title = render_template(
            str(rule.get("title_template") or "【#BED_NAME#】#RULE_NAME#告警"), values
        )
        message = render_template(
            str(
                rule.get("message_template")
                or "#TIME# #BED_NAME# #RULE_NAME# 已恢复（#KIND#）。"
            ),
            values,
        )
        values["#TITLE#"] = title
        values["#MESSAGE#"] = message
        await self._notify(rule, values, now_ms, state_label="恢复")

    # ------------------------------------------------------------------ #
    async def _create_event(
        self,
        rule: dict[str, Any],
        kind: str,
        context: dict[str, Any],
        now_ms: int,
        title: str,
        message: str,
    ) -> dict[str, Any] | None:
        session = self.session
        event_uid = (
            f"{session.boot_id or session.device_id}-rule-{int(rule['id'])}-{now_ms}"
        )[:120]
        try:
            existing = await _to_thread(session.manager.store.get_event_by_uid, event_uid)
            if existing is not None:
                return existing
            hr_min, hr_max = session.hr_range(now_ms)
            row = await _to_thread(
                session.manager.store.insert_event,
                {
                    "event_uid": event_uid,
                    "device_id": session.device_id,
                    "kind": kind,
                    "severity": str(rule.get("severity") or "warn")[:16],
                    "title": str(title or rule.get("name") or "自定义规则报警")[:255],
                    "state": "on",
                    "source": "rule",
                    "t_start_ms": now_ms,
                    "t_end_ms": None,
                    "hr_trigger": _as_int(context.get("hr")),
                    "hr_min": hr_min,
                    "hr_max": hr_max,
                    "meta": {
                        "rule_id": int(rule["id"]),
                        "rule_name": rule.get("name"),
                        "preset_key": rule.get("preset_key"),
                        "conditions": rule.get("conditions"),
                        "message": message,
                        "metrics": {
                            key: context.get(key)
                            for key in (
                                "hr",
                                "rr_ms",
                                "sqi",
                                "motion_score",
                                "temp_c",
                                "humi_pct",
                                "press_hpa",
                                "offline_s",
                                "rhythm_code",
                                "posture",
                                "light_state",
                                "env_level",
                                "net",
                            )
                        },
                    },
                    "fs": session.fs,
                },
            )
        except Exception:  # pragma: no cover - DB failure must not kill rules
            logger.exception("failed to create rule event for %s", session.device_id)
            return None
        session.active_events[int(row["id"])] = row
        session.recompute_alarms()
        session.manager.broadcast_event(session, "on", row)
        await session.start_capture(row, now_ms, force=True)
        return row

    async def _notify(
        self,
        rule: dict[str, Any],
        values: dict[str, str],
        now_ms: int,
        *,
        state_label: str,
    ) -> None:
        channel_ids = [
            int(value) for value in (rule.get("channel_ids") or []) if value is not None
        ]
        notifier = getattr(self.session.manager, "notifier", None)
        if notifier is None or not channel_ids:
            return
        context = dict(values)
        context["#STATE#"] = state_label
        coro = notifier.send_rule(
            channel_ids=channel_ids,
            context=context,
            device_id=self.session.device_id,
            rule_name=str(rule.get("name") or ""),
        )
        self.session.manager.schedule(coro)

    @staticmethod
    def _event_kind(rule: dict[str, Any], event_kind: str | None) -> str:
        conditions = [
            condition
            for condition in rule.get("conditions") or []
            if str(condition.get("metric")) == "event_kind"
        ]
        if event_kind:
            if any(
                condition_matches(condition, {"event_kind": event_kind})
                for condition in conditions
            ):
                return event_kind
            # The rule matched through a non-event (e.g. numeric OR) condition.
            return "rule"
        for condition in conditions:
            value = condition.get("value")
            if isinstance(value, str) and value:
                return value
            if isinstance(value, (list, tuple)) and value:
                return str(value[0])
        return "rule"


async def _to_thread(func: Any, *args: Any) -> Any:
    import asyncio

    return await asyncio.to_thread(func, *args)


def _as_int(value: Any) -> int | None:
    number = _as_float(value)
    return int(number) if number is not None else None
