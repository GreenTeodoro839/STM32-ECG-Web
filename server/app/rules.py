"""Built-in device-offline guard and personal notification dispatcher.

The cloud never re-evaluates clinical thresholds: it only forwards events the
STM32 already decided on, plus one built-in connectivity guard.  Recipients are
the device owner and every shared member, each using their own
``notify_subscriptions`` row (11 event kinds, cooldown, recovery preference).

Routing rules
-------------
* ``sos`` / ``fall`` are never throttled.
* A channel with ``scope="urgent"`` only receives the five urgent kinds.
* WeChat subscribe messages are one-shot quota messages: they are **never**
  sent for recovery, never to users whose push is disabled / exhausted, and
  honour the binding's own ``scope``.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Iterable

from .models import (
    NO_COOLDOWN_KINDS,
    NOTIFY_EVENT_KINDS,
    URGENT_EVENT_KINDS,
    default_severity,
)
from .notifier import compose_notification

logger = logging.getLogger(__name__)

#: Synthetic event title persisted for the connectivity guard.
OFFLINE_EVENT_TITLE = "设备离线"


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


def _scope_allows(scope: Any, kind: str) -> bool:
    scope = str(scope or "all")
    if scope == "urgent":
        return kind in URGENT_EVENT_KINDS
    return True


class NotificationDispatcher:
    """Per-device notification state: offline guard, cooldown and routing."""

    def __init__(self, session: Any) -> None:
        self.session = session
        #: The active ``source="offline"`` event, if any.
        self.offline_event_id: int | None = None
        self.offline_started_ms: int | None = None
        #: ``user_id -> kinds`` that actually received a trigger push.
        self.notified: dict[int, set[str]] = {}
        #: ``(user_id, kind) -> last trigger push`` (cooldown bookkeeping).
        self.last_notified: dict[tuple[int, str], int] = {}

    def reset(self) -> None:
        self.offline_event_id = None
        self.offline_started_ms = None
        self.notified.clear()
        self.last_notified.clear()

    @property
    def _store(self) -> Any:
        return self.session.manager.store

    @property
    def _settings(self) -> Any:
        return self.session.manager.settings

    # ------------------------------------------------------------------ #
    # restart adoption
    # ------------------------------------------------------------------ #
    def restore_active_events(self, rows: Iterable[dict[str, Any]]) -> None:
        """Adopt an unclosed offline event after a service restart."""
        offline_rows = [
            row
            for row in rows
            if str(row.get("source")) == "offline"
            and row.get("state") == "on"
            and row.get("t_end_ms") is None
        ]
        if not offline_rows:
            return
        offline_rows.sort(key=lambda row: int(row.get("t_start_ms") or 0))
        latest = offline_rows[-1]
        self.offline_event_id = int(latest.get("id") or 0)
        self.offline_started_ms = int(latest.get("t_start_ms") or 0)

    # ------------------------------------------------------------------ #
    # offline guard (1 Hz heartbeat)
    # ------------------------------------------------------------------ #
    async def evaluate_offline(self, now_ms: int) -> None:
        session = self.session
        now_ms = int(now_ms)
        if session.online:
            if self.offline_event_id is not None:
                # ``on_online`` normally handles this; recover on a missed edge.
                await self._recover_offline(now_ms)
            return
        # A device that has never been online must never fire an offline alert.
        if int(session.last_frame_ms or 0) <= 0:
            return
        if self.offline_event_id is not None:
            return
        offline_s = max(0.0, (now_ms - int(session.last_frame_ms)) / 1000.0)
        if offline_s < float(self._settings.offline_guard_s):
            return
        await self._trigger_offline(now_ms, offline_s)

    async def on_online(self, now_ms: int) -> None:
        """Close the active offline event (and notify recovery) on reconnect."""
        now_ms = int(now_ms)
        offline_s: float | None = None
        if int(self.session.last_frame_ms or 0) > 0:
            offline_s = max(
                0.0, (now_ms - int(self.session.last_frame_ms)) / 1000.0
            )
        tracked = self.offline_event_id
        await self._recover_offline(now_ms, offline_s=offline_s)
        await self._close_orphan_offline_events(now_ms, keep=tracked)

    async def _trigger_offline(self, now_ms: int, offline_s: float) -> None:
        session = self.session
        event_uid = (
            f"{session.boot_id or session.device_id}-offline-{int(now_ms)}"
        )[:120]
        try:
            row = await asyncio.to_thread(
                self._store.insert_event,
                {
                    "event_uid": event_uid,
                    "device_id": session.device_id,
                    "kind": "offline",
                    "severity": "warn",
                    "title": OFFLINE_EVENT_TITLE,
                    "state": "on",
                    "source": "offline",
                    "t_start_ms": int(now_ms),
                    "meta": {"offline_s": round(float(offline_s), 1)},
                    "fs": session.fs,
                },
            )
        except Exception:  # pragma: no cover - DB failure must not kill the guard
            logger.exception(
                "failed to create offline event for %s", session.device_id
            )
            return
        self.offline_event_id = int(row["id"])
        self.offline_started_ms = int(now_ms)
        session.active_events[int(row["id"])] = row
        session.recompute_alarms()
        session.manager.broadcast_event(session, "on", row)
        logger.warning(
            "device %s offline for %.1fs (guard %.0fs), event %s",
            session.device_id,
            offline_s,
            float(self._settings.offline_guard_s),
            row["id"],
        )
        await self._dispatch_trigger(row, now_ms, offline_s=offline_s)

    async def _recover_offline(
        self, now_ms: int, *, offline_s: float | None = None
    ) -> None:
        event_id = self.offline_event_id
        if event_id is None:
            return
        self.offline_event_id = None
        self.offline_started_ms = None
        session = self.session
        row = session.active_events.get(int(event_id))
        try:
            await asyncio.to_thread(
                self._store.close_event, int(event_id), int(now_ms), "off"
            )
        except Exception:  # pragma: no cover - DB failure must not kill the guard
            logger.exception("failed to close offline event %s", event_id)
        row = session.active_events.pop(int(event_id), row)
        if row is None:
            row = await asyncio.to_thread(self._store.get_event, int(event_id))
        if row is None:  # pragma: no cover - defensive
            return
        closed = dict(row)
        closed["state"] = "off"
        closed["t_end_ms"] = int(now_ms)
        session.recompute_alarms()
        session.manager.broadcast_event(session, "off", closed)
        if offline_s is None:
            start = int(closed.get("t_start_ms") or 0)
            reference = int(session.last_frame_ms or start)
            offline_s = max(0.0, (int(now_ms) - reference) / 1000.0)
        await self._dispatch_recovery(closed, now_ms, offline_s=offline_s)

    async def _close_orphan_offline_events(
        self, now_ms: int, *, keep: int | None = None
    ) -> None:
        """Close duplicate offline rows left behind by an older release."""
        session = self.session
        for event_id, row in list(session.active_events.items()):
            if str(row.get("source")) != "offline":
                continue
            if keep is not None and int(event_id) == int(keep):
                continue
            try:
                await asyncio.to_thread(
                    self._store.close_event, int(event_id), int(now_ms), "off"
                )
            except Exception:  # pragma: no cover - defensive
                logger.exception("failed to close orphan offline event %s", event_id)
                continue
            closed = dict(row)
            closed["state"] = "off"
            closed["t_end_ms"] = int(now_ms)
            session.active_events.pop(int(event_id), None)
            session.recompute_alarms()
            session.manager.broadcast_event(session, "off", closed)

    # ------------------------------------------------------------------ #
    # edge events
    # ------------------------------------------------------------------ #
    async def on_event(self, event_row: dict[str, Any], now_ms: int) -> None:
        kind = str(event_row.get("kind") or "")
        if kind not in NOTIFY_EVENT_KINDS:
            return
        meta = _json_object(event_row.get("meta_json"))
        offline_s = meta.get("offline_s") if kind == "offline" else None
        await self._dispatch_trigger(
            event_row, int(now_ms), offline_s=offline_s
        )

    async def on_event_off(self, event_row: dict[str, Any], now_ms: int) -> None:
        kind = str(event_row.get("kind") or "")
        if kind not in NOTIFY_EVENT_KINDS:
            return
        offline_s = None
        if kind == "offline":
            meta = _json_object(event_row.get("meta_json"))
            offline_s = meta.get("offline_s")
            if offline_s is None:
                start = int(event_row.get("t_start_ms") or now_ms)
                offline_s = max(0.0, (int(now_ms) - start) / 1000.0)
        await self._dispatch_recovery(
            event_row, int(now_ms), offline_s=offline_s
        )

    # ------------------------------------------------------------------ #
    # routing
    # ------------------------------------------------------------------ #
    def _compose(
        self,
        event_row: dict[str, Any],
        state: str,
        now_ms: int,
        *,
        offline_s: float | None = None,
    ) -> dict[str, Any]:
        session = self.session
        kind = str(event_row.get("kind") or "")
        meta = _json_object(event_row.get("meta_json"))
        return compose_notification(
            device_id=session.device_id,
            bed_name=session.bed_name or session.device_id,
            patient_note=session.patient_note,
            event_id=int(event_row.get("id") or 0) or None,
            kind=kind,
            severity=event_row.get("severity")
            or default_severity(kind),
            t_start_ms=int(event_row.get("t_start_ms") or now_ms),
            t_end_ms=(
                int(event_row.get("t_end_ms") or now_ms)
                if state == "recover"
                else event_row.get("t_end_ms")
            ),
            hr_trigger=event_row.get("hr_trigger"),
            meta=meta,
            vitals=dict(session.vitals or {}),
            imu=dict(session.imu or {}),
            env=dict(session.env or {}),
            state=state,
            offline_s=float(offline_s) if offline_s is not None else None,
            now_ms=now_ms,
        )

    async def _subscriptions(self) -> dict[int, dict[str, Any]]:
        rows = await asyncio.to_thread(
            self._store.list_device_notify_subscriptions, self.session.device_id
        )
        return {int(row["user_id"]): row for row in rows}

    async def _channels_for(self, user_id: int, kind: str) -> list[dict[str, Any]]:
        rows = await asyncio.to_thread(
            self._store.list_enabled_channels_for_user, int(user_id)
        )
        return [
            row
            for row in rows
            if _scope_allows(row.get("scope"), kind)
        ]

    async def _wechat_target(
        self, user_id: int, kind: str
    ) -> dict[str, Any] | None:
        wechat = getattr(self.session.manager, "wechat", None)
        if wechat is None or not getattr(wechat, "push_configured", False):
            return None
        row = await asyncio.to_thread(
            self._store.get_wechat_binding_by_user, int(user_id)
        )
        if row is None:
            return None
        if not bool(row.get("push_enabled")):
            return None
        if bool(row.get("quota_exhausted")):
            return None
        if not str(row.get("openid") or ""):
            return None
        if not _scope_allows(row.get("scope") or "urgent", kind):
            return None
        return row

    async def _dispatch_trigger(
        self,
        event_row: dict[str, Any],
        now_ms: int,
        *,
        offline_s: float | None = None,
    ) -> None:
        session = self.session
        kind = str(event_row.get("kind") or "")
        if kind not in NOTIFY_EVENT_KINDS:
            return
        subscriptions = await self._subscriptions()
        if not subscriptions:
            return
        message = self._compose(event_row, "trigger", now_ms, offline_s=offline_s)
        notifier = getattr(session.manager, "notifier", None)
        wechat = getattr(session.manager, "wechat", None)
        bypass_cooldown = bool(
            getattr(self._settings, "notify_bypass_cooldown", False)
        )
        event_id = int(event_row.get("id") or 0) or None
        for user_id, sub in subscriptions.items():
            if not sub.get("enabled"):
                continue
            if kind not in (sub.get("event_kinds") or []):
                continue
            cooldown_ms = max(0, int(sub.get("cooldown_s") or 0)) * 1000
            if kind not in NO_COOLDOWN_KINDS and not bypass_cooldown:
                last = self.last_notified.get((user_id, kind))
                if last is not None and int(now_ms) - int(last) < cooldown_ms:
                    continue
            channels = await self._channels_for(user_id, kind)
            binding = await self._wechat_target(user_id, kind)
            if not channels and binding is None:
                continue
            self.last_notified[(user_id, kind)] = int(now_ms)
            self.notified.setdefault(user_id, set()).add(kind)
            if channels and notifier is not None:
                session.manager.schedule(
                    notifier.send_many(
                        channels, message, device_id=session.device_id
                    )
                )
            if binding is not None and wechat is not None:
                session.manager.schedule(
                    wechat.send_subscribe_message(
                        openid=str(binding["openid"]),
                        user_id=user_id,
                        context=message["context"],
                        device_id=session.device_id,
                        event_kind=kind,
                        state="trigger",
                        event_id=event_id,
                    )
                )

    async def _dispatch_recovery(
        self,
        event_row: dict[str, Any],
        now_ms: int,
        *,
        offline_s: float | None = None,
    ) -> None:
        session = self.session
        kind = str(event_row.get("kind") or "")
        if kind not in NOTIFY_EVENT_KINDS:
            return
        subscriptions = await self._subscriptions()
        notifier = getattr(session.manager, "notifier", None)
        message: dict[str, Any] | None = None
        event_id = int(event_row.get("id") or 0) or None
        for user_id, kinds in list(self.notified.items()):
            if kind not in kinds:
                continue
            kinds.discard(kind)
            if not kinds:
                self.notified.pop(user_id, None)
            sub = subscriptions.get(int(user_id))
            if sub is None or not sub.get("enabled"):
                continue
            if not sub.get("notify_on_recover"):
                continue
            channels = await self._channels_for(int(user_id), kind)
            if not channels or notifier is None:
                continue
            if message is None:
                message = self._compose(
                    event_row, "recover", now_ms, offline_s=offline_s
                )
            session.manager.schedule(
                notifier.send_many(
                    channels, message, device_id=session.device_id
                )
            )
            logger.info(
                "recovery notification for %s/%s -> user %s (event %s)",
                session.device_id,
                kind,
                user_id,
                event_id,
            )


__all__ = ["NotificationDispatcher", "OFFLINE_EVENT_TITLE"]
