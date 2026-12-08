"""Per-device sessions, timeline continuity, wave capture and WS fan-out.

A :class:`DeviceSession` is deliberately decoupled from any single TCP
connection: it is keyed by ``device_id`` and recognises a device reboot by
``boot_id``.  4G reconnects with the same boot id
keep the 60-second wave ring, the timeline anchor and active alarms; only the
transport and link statistics change.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import secrets
import struct
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable

from . import protocol
from .auth import ROLE_RANK
from .config import Settings, default_bed_name
from .models import (
    EDGE_EVENT_KINDS,
    INSTANT_KINDS,
    MUTE_STATE_KINDS,
    SEVERITY_RANK,
    WAVE_KINDS,
    cmd_to_item,
    default_config,
    default_severity,
    event_to_item,
    highest_severity,
    kind_label,
    normalize_config,
    posture_label,
    rhythm_label,
)
from .rules import RuleEvaluator
from .store import Store, iotda_configured

logger = logging.getLogger(__name__)

RING_SECONDS = 60.0
CLOCK_WINDOW_MS = 30_000
CLOUD_VERIFY_SECONDS = 6
CLOUD_CLEAR_SECONDS = 8
CAPTURE_STALE_MS = 15_000
FILL_SAMPLE = 2048
WS_QUEUE_MAX = 512

#: A 10 s / 250 Hz event wave is 2500 samples.  We only persist a wave once
#: at least this fraction is covered by real samples; anything sparser would
#: be a misleading 2048-filled flat line.  The small tolerance covers an ADC
#: block landing exactly on a window edge.
WAVE_COVERAGE_THRESHOLD = 0.99
#: Firmware merges at most four 200 ms blocks into one ECG_BACKFILL frame.
BACKFILL_MAX_BLOCKS = 4

#: Live blocks are committed in small batches: one SQLite write transaction
#: every ~2 s instead of one per 200 ms frame, while the in-memory ring still
#: makes them visible to wave assembly immediately.
LIVE_FLUSH_BLOCKS = 10
LIVE_FLUSH_INTERVAL_MS = 2_000
LIVE_BUFFER_MAX_BLOCKS = 600

#: A pending wave is retried on a per-event exponential backoff (heartbeat /
#: non-forced paths); a fresh BACKFILL frame forces an immediate retry.
PENDING_WAVE_RETRY_BASE_MS = 15_000
PENDING_WAVE_RETRY_MAX_MS = 120_000
#: Windows this old cannot be repaired from live/backfill any more; drop
#: them instead of polling the database forever.
PENDING_WAVE_ABANDON_MS = 12 * 3600 * 1000

#: Fire-and-forget commands: forwarded to the device, never written to cmd_logs.
TRANSIENT_COMMANDS = frozenset({"mute", "unmute"})


def tick_delta_ms(tick_ms: int, base_ms: int) -> int:
    """Signed distance between two wrapping 32-bit device ticks."""
    return ((int(tick_ms) - int(base_ms) + 0x80000000) & 0xFFFFFFFF) - 0x80000000


# ---------------------------------------------------------------------------
# Pairing (6-digit code -> PAIR_CFG -> device writes 'P4' EEPROM)
# ---------------------------------------------------------------------------
class PairingError(RuntimeError):
    """A pairing request that cannot be completed; ``status_code`` maps to HTTP."""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = int(status_code)
        self.detail = str(detail)


@dataclass
class PairingSession:
    code: str
    conn: Any
    hw_uid: str
    fw: str
    created_mono: float
    expires_mono: float
    in_flight: bool = False
    ack_future: asyncio.Future | None = None


# ---------------------------------------------------------------------------
# WebSocket fan-out
# ---------------------------------------------------------------------------
class Broadcaster:
    """In-process pub/sub for per-device and ward WebSocket clients."""

    def __init__(self) -> None:
        self._device_subs: dict[str, set[asyncio.Queue]] = {}
        self._ward_subs: set[asyncio.Queue] = set()

    @staticmethod
    def _put(queue: asyncio.Queue, message: dict[str, Any]) -> None:
        try:
            queue.put_nowait(message)
        except asyncio.QueueFull:
            # Keep the freshest data: drop the oldest queued message.
            with contextlib.suppress(asyncio.QueueEmpty):
                queue.get_nowait()
            with contextlib.suppress(asyncio.QueueFull):
                queue.put_nowait(message)

    def subscribe_device(self, device_id: str) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=WS_QUEUE_MAX)
        self._device_subs.setdefault(device_id, set()).add(queue)
        return queue

    def unsubscribe_device(self, device_id: str, queue: asyncio.Queue) -> None:
        subs = self._device_subs.get(device_id)
        if subs is not None:
            subs.discard(queue)
            if not subs:
                self._device_subs.pop(device_id, None)

    def subscribe_ward(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=WS_QUEUE_MAX)
        self._ward_subs.add(queue)
        return queue

    def unsubscribe_ward(self, queue: asyncio.Queue) -> None:
        self._ward_subs.discard(queue)

    def publish_device(self, device_id: str, message: dict[str, Any]) -> None:
        for queue in list(self._device_subs.get(device_id, ())):
            self._put(queue, message)

    def publish_ward(self, message: dict[str, Any]) -> None:
        for queue in list(self._ward_subs):
            self._put(queue, message)

    def subscriber_counts(self) -> tuple[int, int]:
        return (
            sum(len(subs) for subs in self._device_subs.values()),
            len(self._ward_subs),
        )


# ---------------------------------------------------------------------------
# Wave data structures
# ---------------------------------------------------------------------------
@dataclass(slots=True)
class WaveBlock:
    t0: float
    fs: int
    samples: list[int]
    wall_ms: int
    orig_tick_ms: int | None = None
    boot_id: str | None = None


class WaveCapture:
    """A 2×half-window ECG slice assembled from overlapping frames.

    The capture can live on either time axis:

    * ``wall`` — legacy/cloud events without a device tick anchor;
    * ``tick`` — edge events carrying ``(boot_id, orig_tick_ms)``.  Sample
      slots are then addressed by the device's own monotonic tick, so a 4G
      reconnect whose wall offset moved by a few hundred ms cannot open a
      seam hole between pre-outage live blocks and replayed backfill blocks.
    """

    __slots__ = (
        "event_id",
        "t_start_ms",
        "half_ms",
        "wall_start_ms",
        "wall_end_ms",
        "start_ms",
        "end_ms",
        "fs",
        "total",
        "buf",
        "filled",
        "last_sample_wall",
        "historical",
        "boot_id",
        "t_start_tick_ms",
        "start_tick_ms",
        "end_tick_ms",
    )

    def __init__(
        self,
        event_id: int,
        t_start_ms: int,
        half_window_s: float,
        fs: int,
        *,
        historical: bool = False,
        boot_id: str | None = None,
        t_start_tick_ms: int | None = None,
    ):
        self.event_id = int(event_id)
        self.t_start_ms = int(t_start_ms)
        half_ms = int(round(half_window_s * 1000))
        self.half_ms = half_ms
        self.wall_start_ms = self.t_start_ms - half_ms
        self.wall_end_ms = self.t_start_ms + half_ms
        self.fs = max(1, int(fs or 250))
        self.total = max(1, int(round((2 * half_ms / 1000.0) * self.fs)))
        self.buf: list[int | None] = [None] * self.total
        self.filled = 0
        self.last_sample_wall: float | None = None
        # Historical captures only become ready on completion or when the
        # backfill round ends; they must never be killed by wall-clock
        # staleness or by live-frame progress in another time range.
        self.historical = bool(historical)
        self.boot_id = str(boot_id) if boot_id else None
        self.t_start_tick_ms = (
            int(t_start_tick_ms) & 0xFFFFFFFF
            if self.boot_id and t_start_tick_ms is not None
            else None
        )
        if self.t_start_tick_ms is None:
            self.start_tick_ms = None
            self.end_tick_ms = None
            self.start_ms = self.wall_start_ms
            self.end_ms = self.wall_end_ms
        else:
            self.start_tick_ms = (self.t_start_tick_ms - half_ms) & 0xFFFFFFFF
            self.end_tick_ms = (self.t_start_tick_ms + half_ms) & 0xFFFFFFFF
            # Synthetic sample axis: 0 .. 2*half_ms, addressed by tick deltas.
            self.start_ms = 0
            self.end_ms = 2 * half_ms

    @property
    def uses_tick(self) -> bool:
        return self.t_start_tick_ms is not None

    def _fill(
        self, start_axis_ms: int | float, fs: int, samples: Iterable[int]
    ) -> float | None:
        samples_list = list(samples)
        if not samples_list:
            return None
        source_fs = max(1, int(fs or self.fs))
        duration_ms = (len(samples_list) - 1) * 1000.0 / source_fs
        last_axis = float(start_axis_ms) + duration_ms
        if last_axis < self.start_ms or start_axis_ms > self.end_ms:
            return None
        ratio = self.fs / source_fs
        j0 = int(round((start_axis_ms - self.start_ms) * self.fs / 1000.0))
        for index, value in enumerate(samples_list):
            target = j0 + int(round(index * ratio))
            if 0 <= target < self.total and self.buf[target] is None:
                try:
                    self.buf[target] = int(value) & 0xFFFF
                except (TypeError, ValueError):
                    continue
                self.filled += 1
        return last_axis

    def add(self, start_wall_ms: int | float, fs: int, samples: Iterable[int]) -> float | None:
        last_wall = self._fill(start_wall_ms, fs, samples)
        if last_wall is None:
            return None
        if self.last_sample_wall is None or last_wall > self.last_sample_wall:
            self.last_sample_wall = last_wall
        return last_wall

    def add_tick(
        self, orig_tick_ms: int | None, fs: int, samples: Iterable[int]
    ) -> float | None:
        """Add a block anchored on the device tick axis (first sample tick)."""
        if self.t_start_tick_ms is None or orig_tick_ms is None:
            return None
        tick = int(orig_tick_ms) & 0xFFFFFFFF
        axis_start = tick_delta_ms(tick, self.start_tick_ms)
        last_axis = self._fill(axis_start, fs, samples)
        if last_axis is None:
            return None
        wall_start = self.t_start_ms + tick_delta_ms(tick, self.t_start_tick_ms)
        last_wall = wall_start + (last_axis - axis_start)
        if self.last_sample_wall is None or last_wall > self.last_sample_wall:
            self.last_sample_wall = last_wall
        return last_wall

    def add_source(
        self,
        wall_ms: int | float | None,
        fs: int,
        samples: Iterable[int],
        *,
        boot_id: str | None = None,
        orig_tick_ms: int | None = None,
    ) -> float | None:
        if self.uses_tick:
            if orig_tick_ms is None:
                return None
            if boot_id and self.boot_id and str(boot_id) != self.boot_id:
                return None
            return self.add_tick(orig_tick_ms, fs, samples)
        if wall_ms is None:
            return None
        return self.add(wall_ms, fs, samples)

    @property
    def complete(self) -> bool:
        return self.filled >= self.total

    @property
    def coverage(self) -> float:
        return self.filled / float(self.total) if self.total else 0.0

    def to_bytes(self) -> bytes:
        values = [
            FILL_SAMPLE if value is None else max(0, min(0xFFFF, int(value)))
            for value in self.buf
        ]
        return struct.pack(f"<{len(values)}H", *values)


def samples_to_blob(samples: Iterable[int]) -> bytes:
    """Pack ADC samples as the uint16 LE representation used on the wire/DB."""
    values = [max(0, min(0xFFFF, int(value))) for value in samples]
    return struct.pack(f"<{len(values)}H", *values)


def samples_from_blob(blob: bytes | bytearray | memoryview | None) -> list[int]:
    data = bytes(blob or b"")
    count = len(data) // 2
    if count <= 0:
        return []
    return list(struct.unpack(f"<{count}H", data[: count * 2]))


def build_wave(
    sources: Iterable[tuple[int | float | None, int, Iterable[int]]],
    t_start_ms: int,
    half_window_s: float,
    fs: int,
    *,
    historical: bool,
    now_ms: int,
    boot_id: str | None = None,
    t_start_tick_ms: int | None = None,
) -> tuple[bytes | None, int, int]:
    """Assemble a ±half-window wave from ``(anchor, fs, samples)`` sources.

    ``anchor`` is a wall-clock first-sample time, or — when ``boot_id`` and
    ``t_start_tick_ms`` are provided — the device tick of the first sample.
    Returns ``(wave_bytes, filled, total)``.  A wave is only returned when it
    is complete, or when the window has already ended and coverage reaches
    :data:`WAVE_COVERAGE_THRESHOLD`.  Live windows that are still open never
    return a 99%-filled buffer: the missing tail may still arrive, and writing
    it as 2048 fill would permanently poison the event record.
    """
    capture = WaveCapture(
        0,
        t_start_ms,
        half_window_s,
        fs,
        historical=historical,
        boot_id=boot_id,
        t_start_tick_ms=t_start_tick_ms,
    )
    for anchor, source_fs, samples in sources:
        if capture.uses_tick:
            capture.add_tick(
                int(anchor) if anchor is not None else None, source_fs, samples
            )
        elif anchor is not None:
            capture.add(anchor, source_fs, samples)
    if capture.filled <= 0:
        return None, capture.filled, capture.total
    if capture.complete:
        return capture.to_bytes(), capture.filled, capture.total
    half_ms = int(round(half_window_s * 1000))
    window_ended = int(t_start_ms) + half_ms <= int(now_ms)
    if window_ended and capture.coverage >= WAVE_COVERAGE_THRESHOLD:
        return capture.to_bytes(), capture.filled, capture.total
    return None, capture.filled, capture.total


@dataclass
class BackfillState:
    syncing: bool = False
    synced: int = 0
    pending: int = 0
    total: int = 0
    sync_pct: float = 100.0
    filled_from_ms: int | None = None
    filled_to_ms: int | None = None
    last_batch_id: int | None = None
    started_ms: int | None = None
    logged_start: bool = False
    logged_complete: bool = False

    def reset(self) -> None:
        self.syncing = False
        self.synced = 0
        self.pending = 0
        self.total = 0
        self.sync_pct = 100.0
        self.filled_from_ms = None
        self.filled_to_ms = None
        self.last_batch_id = None
        self.started_ms = None
        self.logged_start = False
        self.logged_complete = False


@dataclass
class CloudWatch:
    kind: str
    count: int = 0
    clear: int = 0
    started_ms: int | None = None
    event_id: int | None = None

    def reset(self) -> None:
        self.count = 0
        self.clear = 0
        self.started_ms = None
        self.event_id = None


# ---------------------------------------------------------------------------
# Device session
# ---------------------------------------------------------------------------
class DeviceSession:
    def __init__(self, manager: "SessionManager", device_id: str) -> None:
        self.manager = manager
        self.device_id = device_id
        self.bed_name = default_bed_name(device_id)
        self.patient_note = ""
        # ownership / RBAC (populated from the devices + device_members tables)
        self.owner_user_id: int | None = None
        self.owner_username: str | None = None
        self.member_roles: dict[int, str] = {}
        self.created_at_ms: int = 0
        # Huawei IoTDA credentials live in the devices table; snapshots only
        # expose this safe boolean summary.
        self.iotda_configured = False
        # custom alarm rule engine
        self.evaluator = RuleEvaluator(self)

        # transport / identity
        self.conn: Any = None
        self.online = False
        self.boot_id: str | None = None
        self.fw: str | None = None
        self.fs: int = 250
        self.n: int = 50
        self.capabilities: list[str] = []
        self.uptime_s: int = 0

        # configuration shadow
        self.desired_config: dict[str, Any] = default_config()
        self.reported_config: dict[str, Any] | None = None

        # cached telemetry / vitals
        self.vitals: dict[str, Any] = {
            "hr": 0,
            "rr_ms": 0,
            "beat_count": 0,
            "sqi": 0,
            "rhythm_code": 0,
            "ecg_flags": 0,
        }
        self.imu: dict[str, Any] = {
            "posture": "unknown",
            "tilt_deg": None,
            "motion_score": 0,
            "steps": 0,
            "motion_artifact": False,
        }
        self.env: dict[str, Any] = {
            "temp_c": None,
            "humi_pct": None,
            "press_hpa": None,
            "press_trend": "stable",
            "lux": None,
            "light_state": "day",
            "env_level": "comfort",
            "heat_index_c": None,
        }
        self.sdram: dict[str, Any] = {
            "used_kb": 0,
            "total_kb": 32768,
            "pending_blocks": 0,
            "syncing": False,
            "sync_pct": 100.0,
        }
        self.link: dict[str, Any] = {
            "net": "4g",
            "csq": None,
            "delay_ms": 0,
            "loss_pct": 0.0,
            "gaps": 0,
            "last_frame_ms": 0,
        }

        # timeline / buffers
        self.ring: deque[WaveBlock] = deque()
        self.last_block_seq: int | None = None
        self.last_live_t0: float | None = None
        self.last_live_vital_sec: int | None = None
        self.last_sample_wall_ms: float | None = None
        self.last_telemetry_ms: int = 0
        self.last_telemetry_broadcast_ms: int = 0
        self.last_touch_ms: int = 0
        self.last_frame_ms: int = 0
        self.wall_offset_ms: int | None = None
        self._clock: deque[tuple[int, int]] = deque()
        self._last_clock_offset: int | None = None

        # frame sequence accounting
        self._rx_seq: int | None = None
        self._rx_frames = 0
        self._lost_frames = 0

        # alarms / captures / commands
        self.active_events: dict[int, dict[str, Any]] = {}
        self.sos_active = False
        # Latest device-reported mute state.  The cloud never sets this
        # optimistically when it sends a mute command; device reports win.
        self.mute_active = False
        self.mute_since_ms: int | None = None
        self.mute_source: str | None = None
        self.recent_hr: deque[tuple[int, int]] = deque()
        self.captures: dict[int, WaveCapture] = {}
        #: Events whose ±5 s window is not fully covered yet.  Retried with a
        #: per-event exponential backoff after backfill frames and heartbeat
        #: ticks; abandoned once the window is unrecoverable.
        self.pending_wave_events: set[int] = set()
        self.pending_wave_retry_at: dict[int, int] = {}
        self.pending_wave_failures: dict[int, int] = {}
        self.pending_wave_anchor_ms: dict[int, int] = {}
        #: Live ECG rows not committed yet (batched ~2 s / 10 blocks).  They
        #: are already in ``ring`` so wave assembly sees them immediately.
        self.pending_live_blocks: list[dict[str, Any]] = []
        self.last_live_flush_ms: int = 0
        self.cloud: dict[str, CloudWatch] = {
            "tachy": CloudWatch("tachy"),
            "brady": CloudWatch("brady"),
            "lead_off": CloudWatch("lead_off"),
        }
        self.backfill = BackfillState()
        self.pending_cmds: dict[int, dict[str, Any]] = {}
        self.seen_backfill_batches: set[int] = set()
        self.backfill_batch_order: deque[int] = deque()

    # ------------------------------------------------------------------ #
    # lifecycle helpers
    # ------------------------------------------------------------------ #
    def reset_for_boot(self, boot_id: str) -> None:
        self.boot_id = boot_id
        self.ring.clear()
        self.captures.clear()
        self.pending_wave_events.clear()
        self.pending_wave_retry_at.clear()
        self.pending_wave_failures.clear()
        self.pending_wave_anchor_ms.clear()
        self.pending_live_blocks.clear()
        self.last_live_flush_ms = 0
        self.active_events.clear()
        self.evaluator.reset()
        self.sos_active = False
        self.mute_active = False
        self.mute_since_ms = None
        self.mute_source = None
        self.recent_hr.clear()
        for watch in self.cloud.values():
            watch.reset()
        self.backfill.reset()
        self.vitals = {
            "hr": 0,
            "rr_ms": 0,
            "beat_count": 0,
            "sqi": 0,
            "rhythm_code": 0,
            "ecg_flags": 0,
        }
        self.imu.update(
            posture="unknown", tilt_deg=None, motion_score=0, steps=0, motion_artifact=False
        )
        self.sdram.update(pending_blocks=0, syncing=False, sync_pct=100.0)
        self.last_block_seq = None
        self.last_live_t0 = None
        self.last_live_vital_sec = None
        self.last_sample_wall_ms = None
        self.last_telemetry_ms = 0
        self.last_telemetry_broadcast_ms = 0
        self.last_touch_ms = 0
        self.uptime_s = 0
        self.wall_offset_ms = None
        self._clock.clear()
        self._last_clock_offset = None
        self._rx_seq = None
        self._rx_frames = 0
        self._lost_frames = 0
        self.seen_backfill_batches.clear()
        self.backfill_batch_order.clear()
        self.link.update(
            delay_ms=0, loss_pct=0.0, gaps=0, last_frame_ms=0
        )

    # ------------------------------------------------------------------ #
    # clock + link statistics
    # ------------------------------------------------------------------ #
    def add_clock_sample(self, recv_ms: int, tick_ms: int) -> None:
        offset = int(recv_ms) - int(tick_ms & 0xFFFFFFFF)
        self._clock.append((int(recv_ms), offset))
        cutoff = int(recv_ms) - CLOCK_WINDOW_MS
        while self._clock and self._clock[0][0] < cutoff:
            self._clock.popleft()
        # The minimum offset over the window approximates the arrival with the
        # smallest transmission delay, giving a stable wall-clock anchor.
        self.wall_offset_ms = min(value for _, value in self._clock)
        if self._last_clock_offset is not None:
            self.link["delay_ms"] = max(0, int(offset - self.wall_offset_ms))
        self._last_clock_offset = offset

    def wall_ms_for_tick(self, tick_ms: int) -> int:
        offset = self.wall_offset_ms
        if offset is None:
            offset = self.manager.now_ms() - int(tick_ms & 0xFFFFFFFF)
            self.wall_offset_ms = offset
        return int(tick_ms & 0xFFFFFFFF) + int(offset)

    def note_frame(self, seq: int, now_ms: int) -> None:
        self.last_frame_ms = int(now_ms)
        self.link["last_frame_ms"] = int(now_ms)
        if self._rx_seq is not None:
            delta = (int(seq) - self._rx_seq) & 0xFFFFFFFF
            if delta == 0:
                return
            if delta < 10_000:
                if delta > 1:
                    self._lost_frames += delta - 1
                    self.link["gaps"] = int(self.link.get("gaps") or 0) + 1
                self._rx_frames += 1
            else:
                # Sequence moved backwards: treat as a fresh counter.
                self._rx_seq = int(seq)
                self._rx_frames = 1
                self._lost_frames = 0
                return
        else:
            self._rx_frames = 1
        self._rx_seq = int(seq)
        received = self._rx_frames
        lost = self._lost_frames
        total = received + lost
        self.link["loss_pct"] = round(lost * 100.0 / total, 2) if total else 0.0

    # ------------------------------------------------------------------ #
    # ring buffer / captures
    # ------------------------------------------------------------------ #
    def append_live_block(
        self,
        t0: float,
        fs: int,
        samples: list[int],
        wall_ms: int,
        *,
        orig_tick_ms: int | None = None,
        boot_id: str | None = None,
    ) -> None:
        self.ring.append(
            WaveBlock(
                float(t0),
                int(fs),
                samples,
                int(wall_ms),
                int(orig_tick_ms) & 0xFFFFFFFF if orig_tick_ms is not None else None,
                str(boot_id) if boot_id else None,
            )
        )
        self.last_live_t0 = float(t0)
        while self.ring and (t0 - self.ring[0].t0) > RING_SECONDS:
            self.ring.popleft()

    def enqueue_live_block(self, row: dict[str, Any]) -> None:
        """Buffer a live block row; it is committed in ``flush_live_blocks``."""
        if not self.pending_live_blocks:
            self.last_live_flush_ms = self.manager.now_ms()
        self.pending_live_blocks.append(row)
        if len(self.pending_live_blocks) > LIVE_BUFFER_MAX_BLOCKS:
            dropped = len(self.pending_live_blocks) - LIVE_BUFFER_MAX_BLOCKS
            del self.pending_live_blocks[:dropped]
            logger.warning(
                "live block buffer overflow for %s: dropped %d oldest rows",
                self.device_id,
                dropped,
            )

    def buffered_live_wave_blocks(self) -> list[WaveBlock]:
        """Expose not-yet-committed live rows as ring-style blocks.

        The ring normally already holds them, but assembly must not depend on
        the 60 s ring window while a database outage delays the batch flush.
        """
        blocks: list[WaveBlock] = []
        for row in self.pending_live_blocks:
            samples = samples_from_blob(row.get("samples"))
            if not samples:
                continue
            raw_tick = row.get("orig_tick_ms")
            blocks.append(
                WaveBlock(
                    t0=0.0,
                    fs=max(1, int(row.get("fs") or self.fs)),
                    samples=samples,
                    wall_ms=int(row.get("wall_ms") or 0),
                    orig_tick_ms=(
                        int(raw_tick) & 0xFFFFFFFF
                        if raw_tick is not None
                        else None
                    ),
                    boot_id=str(row.get("boot_id") or "") or None,
                )
            )
        return blocks

    async def flush_live_blocks(self, *, force: bool = False) -> None:
        """Commit buffered live ECG rows in one transaction.

        Called at 5 Hz but only writes when 10 blocks accumulated or the
        batch window (~2 s) elapsed.  On failure the rows stay buffered so a
        later flush can retry; the in-memory ring already exposes them.
        """
        if not self.pending_live_blocks:
            return
        now = self.manager.now_ms()
        if (
            not force
            and len(self.pending_live_blocks) < LIVE_FLUSH_BLOCKS
            and now - self.last_live_flush_ms < LIVE_FLUSH_INTERVAL_MS
        ):
            return
        rows = self.pending_live_blocks
        self.pending_live_blocks = []
        self.last_live_flush_ms = now
        try:
            await asyncio.to_thread(self.manager.store.insert_ecg_blocks, rows)
        except Exception:  # pragma: no cover - live streaming must survive DB hiccups
            logger.exception(
                "failed to persist %d live ECG blocks for %s; will retry",
                len(rows),
                self.device_id,
            )
            self.pending_live_blocks = rows + self.pending_live_blocks
            if len(self.pending_live_blocks) > LIVE_BUFFER_MAX_BLOCKS:
                del self.pending_live_blocks[: len(self.pending_live_blocks) - LIVE_BUFFER_MAX_BLOCKS]

    def backlog(self, seconds: float = 10.0) -> list[dict[str, Any]]:
        if not self.ring:
            return []
        newest = self.ring[-1].t0
        cutoff = newest - float(seconds)
        result = []
        for block in self.ring:
            if block.t0 + len(block.samples) / max(1, block.fs) < cutoff:
                continue
            result.append(
                {
                    "t0": round(block.t0, 3),
                    "fs": block.fs,
                    "samples": list(block.samples),
                }
            )
        return result

    # ------------------------------------------------------------------ #
    # pending wave bookkeeping
    # ------------------------------------------------------------------ #
    @staticmethod
    def _row_tick_anchor(
        row: dict[str, Any],
    ) -> tuple[str | None, int | None]:
        """Return ``(boot_id, orig_tick_ms)`` when a row has a usable anchor."""
        boot_id = str(row.get("boot_id") or "")
        raw = row.get("orig_tick_ms")
        if not boot_id or raw is None:
            return None, None
        try:
            tick = int(raw) & 0xFFFFFFFF
        except (TypeError, ValueError):
            return None, None
        if tick <= 0:
            return None, None
        return boot_id, tick

    def _mark_wave_pending(self, event_id: int, t_start_ms: int | None = None) -> None:
        event_id = int(event_id)
        self.pending_wave_events.add(event_id)
        if t_start_ms is not None:
            self.pending_wave_anchor_ms[event_id] = int(t_start_ms)
        failures = int(self.pending_wave_failures.get(event_id, 0))
        delay = min(
            PENDING_WAVE_RETRY_BASE_MS * (2 ** min(failures, 3)),
            PENDING_WAVE_RETRY_MAX_MS,
        )
        self.pending_wave_failures[event_id] = failures + 1
        self.pending_wave_retry_at[event_id] = self.manager.now_ms() + delay

    def _clear_wave_pending(self, event_id: int, *, drop_capture: bool = True) -> None:
        event_id = int(event_id)
        self.pending_wave_events.discard(event_id)
        self.pending_wave_retry_at.pop(event_id, None)
        self.pending_wave_failures.pop(event_id, None)
        self.pending_wave_anchor_ms.pop(event_id, None)
        if drop_capture:
            self.captures.pop(event_id, None)

    def abandon_unrecoverable_waves(
        self, *, now: int | None = None, final_sweep: bool = False
    ) -> list[int]:
        """Drop pending waves that can no longer be repaired.

        After a backfill round ends (``final_sweep``) every still-incomplete
        historical window is unrecoverable; independently, any window older
        than :data:`PENDING_WAVE_ABANDON_MS` is dropped even if a round never
        finishes.  This prevents永久挂起 and unbounded capture growth.
        """
        if self.backfill.syncing:
            # An active round may still fill recent windows; only the hard
            # 12-hour age cut-off still applies below.
            final_sweep = False
        now = self.manager.now_ms() if now is None else int(now)
        half_ms = int(round(self.manager.settings.wave_half_window_s * 1000))
        abandoned: list[int] = []
        candidates = set(self.pending_wave_events)
        candidates.update(self.captures)
        for event_id in list(candidates):
            capture = self.captures.get(event_id)
            anchor = self.pending_wave_anchor_ms.get(event_id)
            if anchor is None and capture is not None:
                anchor = capture.t_start_ms
            too_old = anchor is not None and now - int(anchor) > PENDING_WAVE_ABANDON_MS
            window_ended = anchor is not None and now >= int(anchor) + half_ms
            if not too_old and not (final_sweep and window_ended):
                continue
            self._clear_wave_pending(event_id)
            abandoned.append(event_id)
            logger.warning(
                "abandoning unrecoverable ECG wave for event %s on %s "
                "(final_sweep=%s, age_ms=%s)",
                event_id,
                self.device_id,
                final_sweep,
                None if anchor is None else now - int(anchor),
            )
        return abandoned

    async def _prefill_capture(self, capture: WaveCapture) -> None:
        """Seed a capture from persisted blocks plus the in-memory live ring.

        ECG_BACKFILL frames are persisted before they are fed to captures, so
        the database is the authoritative history.  The ring still matters for
        the newest live blocks (including rows still waiting in the batched
        write buffer) and for the instant an event is inserted.  Tick-anchored
        captures query the device tick axis directly, which is immune to the
        4G wall-offset jitter between two sessions.
        """
        if capture.uses_tick:
            try:
                rows = await asyncio.to_thread(
                    self.manager.store.list_ecg_blocks_by_tick,
                    self.device_id,
                    capture.boot_id or "",
                    capture.start_tick_ms,
                    capture.end_tick_ms,
                )
            except Exception:  # pragma: no cover - DB failure must not kill the stream
                logger.exception(
                    "failed to prefill tick-axis capture for %s", self.device_id
                )
                rows = []
            for row in rows:
                capture.add_tick(
                    int(row["orig_tick_ms"]),
                    int(row["fs"]),
                    samples_from_blob(row["samples"]),
                )
            for block in list(self.ring):
                if block.orig_tick_ms is None:
                    continue
                if block.boot_id and capture.boot_id and block.boot_id != capture.boot_id:
                    continue
                capture.add_tick(block.orig_tick_ms, block.fs, block.samples)
            for block in self.buffered_live_wave_blocks():
                if block.orig_tick_ms is None:
                    continue
                if block.boot_id and capture.boot_id and block.boot_id != capture.boot_id:
                    continue
                capture.add_tick(block.orig_tick_ms, block.fs, block.samples)
            return
        try:
            rows = await asyncio.to_thread(
                self.manager.store.list_ecg_blocks,
                self.device_id,
                capture.start_ms,
                capture.end_ms,
            )
        except Exception:  # pragma: no cover - DB failure must not kill the stream
            logger.exception("failed to prefill wave capture for %s", self.device_id)
            rows = []
        for row in rows:
            capture.add(
                int(row["wall_ms"]),
                int(row["fs"]),
                samples_from_blob(row["samples"]),
            )
        for block in list(self.ring):
            capture.add(block.wall_ms, block.fs, block.samples)
        for block in self.buffered_live_wave_blocks():
            capture.add(block.wall_ms, block.fs, block.samples)

    async def start_capture(
        self,
        row: dict[str, Any],
        t_start_ms: int | None = None,
        *,
        force: bool = False,
    ) -> None:
        kind = str(row.get("kind") or "")
        if not force and kind not in WAVE_KINDS:
            return
        event_id = int(row.get("id") or 0)
        if event_id <= 0 or event_id in self.captures or row.get("has_wave"):
            return
        if t_start_ms is None:
            t_start_ms = int(row.get("t_start_ms") or self.manager.now_ms())
        half_ms = int(round(self.manager.settings.wave_half_window_s * 1000))
        historical = int(t_start_ms) + half_ms <= self.manager.now_ms()
        if historical:
            # A historical event is normally fully covered by ecg_blocks (or
            # will be as BACKFILL frames arrive).  Try the immediate assembly
            # first, which also handles EVENT arriving after all backfill.
            if await self.ensure_event_wave(row, force=force):
                return
        boot_id, orig_tick = self._row_tick_anchor(row)
        capture = WaveCapture(
            event_id,
            int(t_start_ms),
            self.manager.settings.wave_half_window_s,
            self.fs,
            historical=historical,
            boot_id=boot_id,
            t_start_tick_ms=orig_tick,
        )
        self.captures[event_id] = capture
        await self._prefill_capture(capture)
        await self.finalize_ready_captures()

    async def ensure_event_wave(
        self, row: dict[str, Any], *, force: bool = False, retry: bool = True
    ) -> bool:
        """Try to build and persist an event's wave from DB + live ring.

        ``retry=False`` is used by the replay path: it gets one on-demand
        attempt without re-entering the pending-wave retry loop after an
        abandoned event.
        """
        kind = str(row.get("kind") or "")
        if not force and kind not in WAVE_KINDS and str(row.get("source")) != "rule":
            return False
        event_id = int(row.get("id") or 0)
        if event_id <= 0:
            return False
        t_start_ms = int(row.get("t_start_ms") or 0)
        active = self.active_events.get(event_id)
        try:
            ok = await self.manager.assemble_event_wave(
                self.device_id,
                row,
                ring_blocks=list(self.ring) + self.buffered_live_wave_blocks(),
                force=force,
            )
        except Exception:  # pragma: no cover - keep the stream alive, retry later
            logger.exception("wave assembly failed for event %s", event_id)
            if retry:
                self._mark_wave_pending(event_id, t_start_ms)
            return False
        if ok:
            self._clear_wave_pending(event_id)
            row["has_wave"] = True
            if active is not None:
                # Only flip the snapshot after the BLOB was confirmed written.
                active["has_wave"] = True
        elif retry:
            self._mark_wave_pending(event_id, t_start_ms)
        return ok

    async def ensure_pending_waves(self, *, force: bool = False) -> None:
        """Retry incomplete event waves with a per-event backoff.

        ``force=True`` is used right after a fresh BACKFILL frame was
        persisted: that frame may have completed the window, so the backoff is
        bypassed.  Otherwise the normal heartbeat path only re-reads an event
        once every 15–120 s.
        """
        if not self.pending_wave_events:
            return
        now = self.manager.now_ms()
        for event_id in list(self.pending_wave_events):
            if not force and int(self.pending_wave_retry_at.get(event_id, 0)) > now:
                continue
            row = await asyncio.to_thread(
                self.manager.store.get_event, int(event_id)
            )
            if row is None or row.get("has_wave"):
                self._clear_wave_pending(event_id)
                continue
            await self.ensure_event_wave(row)

    async def feed_wave(
        self,
        wall_ms: int,
        fs: int,
        samples: Iterable[int],
        *,
        source: str = "live",
        boot_id: str | None = None,
        orig_tick_ms: int | None = None,
    ) -> None:
        samples = list(samples)
        if samples and source == "live":
            last_wall = float(wall_ms) + (len(samples) - 1) * 1000.0 / max(1, fs)
            if self.last_sample_wall_ms is None or last_wall > self.last_sample_wall_ms:
                self.last_sample_wall_ms = last_wall
        cap_list = list(self.captures.values())
        if not cap_list:
            return
        for capture in cap_list:
            capture.add_source(
                wall_ms,
                fs,
                samples,
                boot_id=boot_id,
                orig_tick_ms=orig_tick_ms,
            )
        await self.finalize_ready_captures()

    def _capture_ready(
        self,
        capture: WaveCapture,
        *,
        now: int,
        grace: int,
        force: bool,
        backfill_done: bool,
    ) -> bool:
        if capture.complete:
            return True
        if capture.historical:
            # Never use wall-clock staleness or progress from live frames in
            # another time range.  Wait for the backfill round to finish, then
            # accept a wave only if it passed the coverage threshold.
            if force:
                return True
            return backfill_done and capture.coverage >= WAVE_COVERAGE_THRESHOLD
        stale = now >= capture.wall_end_ms + CAPTURE_STALE_MS
        progress = self.last_sample_wall_ms
        if capture.last_sample_wall is not None and (
            progress is None or capture.last_sample_wall > progress
        ):
            progress = capture.last_sample_wall
        reached_end = progress is not None and progress >= capture.wall_end_ms + grace
        return force or reached_end or stale

    async def finalize_ready_captures(
        self, *, force: bool = False, backfill_done: bool = False
    ) -> None:
        if not self.captures:
            return
        now = self.manager.now_ms()
        grace = self.manager.settings.wave_finalize_grace_ms
        ready: list[WaveCapture] = []
        for capture in list(self.captures.values()):
            if self._capture_ready(
                capture,
                now=now,
                grace=grace,
                force=force,
                backfill_done=backfill_done,
            ):
                ready.append(capture)
        for capture in ready:
            self.captures.pop(capture.event_id, None)
            # A partial buffer is never written: filling the holes with 2048
            # would look like a valid 10 s wave and block later repair.
            if capture.coverage < WAVE_COVERAGE_THRESHOLD:
                self._mark_wave_pending(capture.event_id, capture.t_start_ms)
                continue
            wave = capture.to_bytes()
            active = self.active_events.get(capture.event_id)
            previous = active.get("has_wave") if active is not None else None
            if active is not None:
                # Keep the in-memory row in step with the BLOB even while the
                # worker thread is committing; a WS/API reader must never see
                # "wave exists in DB but not in the active snapshot".
                active["has_wave"] = True
            try:
                wrote = await asyncio.to_thread(
                    self.manager.store.update_event_wave,
                    capture.event_id,
                    capture.fs,
                    wave,
                )
            except Exception:  # pragma: no cover - DB failure should not kill stream
                logger.exception(
                    "failed to persist event wave for %s", capture.event_id
                )
                if active is not None:
                    active["has_wave"] = previous
                self._mark_wave_pending(capture.event_id, capture.t_start_ms)
                continue
            if not wrote:
                # Another path (or a replay request) may already have stored
                # the wave; only leave it pending when the row is truly empty.
                existing = await asyncio.to_thread(
                    self.manager.store.get_event_wave, capture.event_id
                )
                if existing is None:
                    if active is not None:
                        active["has_wave"] = previous
                    self._mark_wave_pending(capture.event_id, capture.t_start_ms)
                    continue
            self._clear_wave_pending(capture.event_id, drop_capture=False)

    def hr_range(self, center_ms: int) -> tuple[int | None, int | None]:
        values = [
            hr
            for ts, hr in self.recent_hr
            if abs(ts - center_ms) <= 5000 and hr and hr > 0
        ]
        if not values:
            return None, None
        return min(values), max(values)

    def remember_hr(self, wall_ms: int, hr: int) -> None:
        if hr <= 0:
            return
        self.recent_hr.append((int(wall_ms), int(hr)))
        cutoff = int(wall_ms) - 60_000
        while self.recent_hr and self.recent_hr[0][0] < cutoff:
            self.recent_hr.popleft()

    def vitals_row(
        self,
        t_ms: int,
        source: str,
        *,
        hr: int,
        rr_ms: int,
        sqi: int,
        rhythm_code: int,
    ) -> dict[str, Any]:
        return {
            "device_id": self.device_id,
            "t_ms": int(t_ms),
            "hr": int(hr or 0),
            "rr_ms": int(rr_ms or 0),
            "sqi": int(sqi or 0),
            "rhythm_code": int(rhythm_code or 0),
            "posture": self.imu.get("posture"),
            "motion_score": self.imu.get("motion_score"),
            "temp_c": self.env.get("temp_c"),
            "humi_pct": self.env.get("humi_pct"),
            "press_hpa": self.env.get("press_hpa"),
            "lux": self.env.get("lux"),
            "env_level": self.env.get("env_level"),
            "net": self.link.get("net"),
            "source": source,
        }

    # ------------------------------------------------------------------ #
    # config shadow
    # ------------------------------------------------------------------ #
    def config_shadow(self) -> dict[str, Any]:
        desired = dict(self.desired_config or default_config())
        reported = dict(self.reported_config) if self.reported_config else None
        if not self.online:
            sync_state = "offline"
        elif (
            reported is not None
            and int(reported.get("cfg_ver") or 0) >= int(desired.get("cfg_ver") or 0)
        ):
            sync_state = "synced"
        else:
            sync_state = "pending"
        return {
            "desired": desired,
            "reported": reported,
            "sync_state": sync_state,
        }

    def active_rows(self) -> list[dict[str, Any]]:
        return list(self.active_events.values())

    def recompute_alarms(self) -> None:
        self.sos_active = any(
            row.get("kind") == "sos" for row in self.active_events.values()
        )


# ---------------------------------------------------------------------------
# Session manager
# ---------------------------------------------------------------------------
class SessionManager:
    def __init__(
        self,
        settings: Settings,
        store: Store,
        notifier: Any | None = None,
    ) -> None:
        self.settings = settings
        self.store = store
        self.notifier = notifier
        self.sessions: dict[str, DeviceSession] = {}
        self.device_tokens: dict[str, str] = {}
        self.broadcaster = Broadcaster()
        self._clock: Callable[[], int] | None = None
        self._cmd_tasks: dict[tuple[str, int], asyncio.Task] = {}
        self._background: set[asyncio.Task] = set()
        self._transient_cmd_seq = 0
        self._last_prune_ms = 0
        #: 6-digit pairing code -> in-memory pairing state (never persisted).
        self.pairings: dict[str, PairingSession] = {}

    # ------------------------------------------------------------------ #
    def now_ms(self) -> int:
        if self._clock is not None:
            return int(self._clock())
        return int(time.time() * 1000)

    def set_clock(self, clock: Callable[[], int] | None) -> None:
        """Test hook: replace the wall clock used for timeline calculations."""
        self._clock = clock

    def schedule(self, coro: Any) -> asyncio.Task:
        """Run a background coroutine (notification dispatch) and track it."""
        task = asyncio.create_task(coro)
        self._background.add(task)

        def _done(finished: asyncio.Task) -> None:
            self._background.discard(finished)
            if finished.cancelled():
                return
            exc = finished.exception()
            if exc is not None:  # pragma: no cover - defensive
                logger.exception("background task failed", exc_info=exc)

        task.add_done_callback(_done)
        return task

    def get(self, device_id: str) -> DeviceSession | None:
        return self.sessions.get(device_id)

    def online_count(self) -> int:
        return sum(1 for session in self.sessions.values() if session.online)

    def role_for_session(
        self, session: DeviceSession, user: dict[str, Any] | None
    ) -> str | None:
        if user is None:
            return None
        try:
            uid = int(user.get("id"))
        except (TypeError, ValueError):
            return None
        if session.owner_user_id is not None and int(session.owner_user_id) == uid:
            return "owner"
        role = session.member_roles.get(uid)
        return role if role in ROLE_RANK else None

    def allowed_device_ids(self, user: dict[str, Any] | None) -> set[str]:
        if user is None:
            return set(self.sessions)
        return {
            device_id
            for device_id, session in self.sessions.items()
            if self.role_for_session(session, user) is not None
        }

    def snapshots(
        self,
        user: dict[str, Any] | None = None,
        *,
        allowed: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        result = []
        for device_id, session in self.sessions.items():
            if allowed is not None and device_id not in allowed:
                continue
            if user is not None and self.role_for_session(session, user) is None:
                continue
            result.append(self.build_snapshot(session, user))
        return result

    async def refresh_members(self, device_id: str) -> None:
        session = self.sessions.get(device_id)
        if session is None:
            return
        rows = await asyncio.to_thread(self.store.list_members, device_id)
        session.member_roles = {
            int(row["user_id"]): str(row.get("role") or "viewer")
            for row in rows
            if row.get("user_id") is not None and row.get("role") != "owner"
        }
        if session.owner_user_id is None:
            for row in rows:
                if row.get("role") == "owner":
                    session.owner_user_id = int(row["user_id"])
                    break

    # ------------------------------------------------------------------ #
    async def initialize(self) -> None:
        # Optional legacy whitelist: create *unclaimed* device rows only.
        for device_id, token in self.settings.devices.items():
            row = await asyncio.to_thread(self.store.get_device, device_id)
            if row is None:
                await asyncio.to_thread(
                    self.store.ensure_device,
                    device_id,
                    default_bed_name(device_id),
                    default_config(),
                    device_token=token,
                )
            elif not row.get("device_token"):
                await asyncio.to_thread(
                    self.store.update_device_fields, device_id, device_token=token
                )
        rows = await asyncio.to_thread(self.store.list_devices)
        for row in rows:
            await self._load_session(row)
        logger.info("session manager initialised for %d devices", len(self.sessions))

    async def _load_session(self, row: dict[str, Any]) -> DeviceSession:
        device_id = str(row["device_id"])
        session = DeviceSession(self, device_id)
        session.bed_name = row.get("bed_name") or default_bed_name(device_id)
        session.patient_note = row.get("patient_note") or ""
        session.created_at_ms = int(row.get("created_at_ms") or 0)
        # Restore the identity/timeline facts persisted by a previous HELLO.
        # Without boot_id a same-boot reconnect after a service restart looks
        # like a first boot and would wipe active_events/captures.
        session.boot_id = str(row.get("boot_id") or "") or None
        session.fw = str(row.get("fw") or "") or None
        try:
            session.fs = max(1, int(row.get("fs") or 250))
        except (TypeError, ValueError):
            session.fs = 250
        try:
            session.n = max(1, int(row.get("n") or 50))
        except (TypeError, ValueError):
            session.n = 50
        capabilities_raw = row.get("capabilities_json")
        if capabilities_raw:
            try:
                parsed = json.loads(capabilities_raw)
            except (TypeError, ValueError):
                parsed = []
            if isinstance(parsed, list):
                session.capabilities = [
                    str(item) for item in parsed if isinstance(item, str)
                ]
        session.iotda_configured = iotda_configured(row)
        owner_id = row.get("owner_user_id")
        if owner_id is not None:
            session.owner_user_id = int(owner_id)
            owner = await asyncio.to_thread(self.store.get_user, int(owner_id))
            session.owner_username = owner.get("username") if owner else None
        desired_raw = row.get("desired_json")
        if desired_raw:
            try:
                session.desired_config = normalize_config(json.loads(desired_raw))
            except (TypeError, ValueError):
                session.desired_config = default_config()
        reported_raw = row.get("reported_json")
        if reported_raw:
            try:
                session.reported_config = normalize_config(json.loads(reported_raw))
            except (TypeError, ValueError):
                session.reported_config = None
        active = await asyncio.to_thread(self.store.list_active_events, device_id)
        session.active_events = {int(r["id"]): r for r in active}
        session.recompute_alarms()
        self.sessions[device_id] = session
        await self.refresh_members(device_id)
        rules = await asyncio.to_thread(self.store.list_enabled_rules, device_id)
        session.evaluator.set_rules(rules)
        session.evaluator.restore_active_events(active)
        token = row.get("device_token")
        if token:
            self.device_tokens[device_id] = str(token)
        for active_row in session.active_events.values():
            wants_wave = (
                active_row.get("kind") in WAVE_KINDS
                or active_row.get("source") == "rule"
            )
            if wants_wave and not active_row.get("has_wave"):
                await session.start_capture(
                    active_row,
                    int(active_row.get("t_start_ms") or 0),
                    force=active_row.get("source") == "rule",
                )
        return session

    async def reload_rules(self, device_id: str) -> None:
        session = self.sessions.get(device_id)
        if session is None:
            return
        rows = await asyncio.to_thread(self.store.list_enabled_rules, device_id)
        session.evaluator.set_rules(rows)

    async def register_device(
        self, device_id: str, device_token: str | None = None
    ) -> DeviceSession:
        """Bring a dynamically created/claimed device online without a restart."""
        row = await asyncio.to_thread(self.store.get_device, device_id)
        if row is None:
            raise KeyError(device_id)
        if device_token:
            await asyncio.to_thread(
                self.store.update_device_fields, device_id, device_token=device_token
            )
            self.device_tokens[device_id] = str(device_token)
        session = self.sessions.get(device_id)
        if session is None:
            session = await self._load_session(row)
        else:
            session.bed_name = row.get("bed_name") or session.bed_name
            session.patient_note = row.get("patient_note") or ""
            session.iotda_configured = iotda_configured(row)
            owner_id = row.get("owner_user_id")
            if owner_id is not None:
                session.owner_user_id = int(owner_id)
                owner = await asyncio.to_thread(self.store.get_user, int(owner_id))
                session.owner_username = owner.get("username") if owner else None
            await self.refresh_members(device_id)
            await self.reload_rules(device_id)
        self.broadcaster.publish_ward(
            {"type": "ward_telemetry", "devices": self.snapshots()}
        )
        return session

    async def unregister_device(self, device_id: str) -> None:
        """Disconnect the TCP transport and drop the runtime session."""
        session = self.sessions.pop(device_id, None)
        self.device_tokens.pop(device_id, None)
        if session is None:
            return
        conn = session.conn
        session.conn = None
        session.online = False
        if conn is not None:
            with contextlib.suppress(Exception):
                await conn.close(reason="device removed")
        with contextlib.suppress(Exception):
            await session.flush_live_blocks(force=True)
        with contextlib.suppress(Exception):
            await session.finalize_ready_captures(force=True)
        self.broadcaster.publish_ward(
            {"type": "ward_telemetry", "devices": self.snapshots()}
        )

    async def rotate_token(self, device_id: str, new_token: str) -> None:
        self.device_tokens[device_id] = str(new_token)
        await asyncio.to_thread(
            self.store.update_device_fields, device_id, device_token=str(new_token)
        )

    async def update_device_iotda(
        self, device_id: str, fields: dict[str, Any]
    ) -> None:
        """Persist the cloud-side Huawei IoTDA fields and refresh the snapshot."""
        await asyncio.to_thread(
            self.store.update_device_fields, device_id, **fields
        )
        session = self.sessions.get(device_id)
        if session is not None:
            session.iotda_configured = iotda_configured(fields)
            self._broadcast_telemetry(session)

    # ------------------------------------------------------------------ #
    # pairing sessions (6-digit code -> PAIR_CFG -> PAIR_ACK)
    # ------------------------------------------------------------------ #
    @staticmethod
    def _fail_pairing(pairing: PairingSession, error: PairingError) -> None:
        future = pairing.ack_future
        pairing.ack_future = None
        pairing.in_flight = False
        if future is not None and not future.done():
            future.set_exception(error)

    def _purge_expired_pairings(self) -> None:
        now = time.monotonic()
        for code, pairing in list(self.pairings.items()):
            if pairing.expires_mono > now:
                continue
            self.pairings.pop(code, None)
            self._fail_pairing(
                pairing,
                PairingError(404, "配对码已过期，请让设备重新进入配对模式"),
            )

    def _pairing_for_conn(self, conn: Any) -> PairingSession | None:
        for pairing in self.pairings.values():
            if pairing.conn is conn:
                return pairing
        return None

    def start_pairing(
        self, conn: Any, payload: dict[str, Any], ttl_s: float = 300.0
    ) -> dict[str, Any]:
        """Create (or replace) the in-memory pairing session for a connection."""
        self._purge_expired_pairings()
        previous = self._pairing_for_conn(conn)
        if previous is not None:
            self.pairings.pop(previous.code, None)
            self._fail_pairing(
                previous, PairingError(409, "配对码已被新的配对请求替代")
            )
        ttl = max(0.0, float(ttl_s))
        now = time.monotonic()
        active = {pairing.code for pairing in self.pairings.values()}
        code = f"{secrets.randbelow(1_000_000):06d}"
        for _ in range(100):
            if code not in active:
                break
            code = f"{secrets.randbelow(1_000_000):06d}"
        self.pairings[code] = PairingSession(
            code=code,
            conn=conn,
            hw_uid=str(payload.get("hw_uid") or "")[:64],
            fw=str(payload.get("fw") or "")[:32],
            created_mono=now,
            expires_mono=now + ttl,
        )
        logger.info(
            "pairing code issued for hw_uid=%r fw=%r ttl=%.0fs",
            self.pairings[code].hw_uid or "?",
            self.pairings[code].fw or "?",
            ttl,
        )
        return {"ok": True, "code": code, "expires_s": int(ttl_s)}

    async def handle_pair_ack(
        self, conn: Any, payload: dict[str, Any]
    ) -> None:
        pairing = self._pairing_for_conn(conn)
        if pairing is None:
            return
        future = pairing.ack_future
        if future is None or future.done():
            return
        message = str(payload.get("message") or "")[:255]
        future.set_result(
            {"ok": bool(payload.get("ok")), "message": message}
        )

    async def cleanup_pairing(self, conn: Any) -> None:
        """Drop pairing state when a transport closes; never leave HTTP hanging."""
        for code, pairing in list(self.pairings.items()):
            if pairing.conn is not conn:
                continue
            self.pairings.pop(code, None)
            self._fail_pairing(
                pairing,
                PairingError(409, "设备连接已断开，配对配置未确认"),
            )

    async def push_pair_config(
        self,
        code: str,
        *,
        device_id: str,
        token: str,
        iotda_host: str = "",
        iotda_port: int = 0,
        iotda_device_id: str = "",
        iotda_secret: str = "",
        timeout_s: float = 10.0,
    ) -> dict[str, Any]:
        """Send PAIR_CFG and wait for the device's PAIR_ACK.

        Raises :class:`PairingError` with an HTTP-friendly status on every
        failure path; a successful call removes the pairing session.
        """
        self._purge_expired_pairings()
        normalized = str(code or "").replace(" ", "").strip()
        pairing = self.pairings.get(normalized)
        if pairing is None:
            raise PairingError(
                404, "配对码无效或已过期，请让设备重新进入配对模式"
            )
        if pairing.in_flight:
            raise PairingError(409, "该配对码正在下发配置，请稍后重试")
        if getattr(pairing.conn, "closed", True):
            self.pairings.pop(normalized, None)
            raise PairingError(409, "设备连接已断开，请让设备重新进入配对模式")
        try:
            body = protocol.validate_pair_config(
                device_id=device_id,
                token=token,
                iotda_host=iotda_host,
                iotda_port=iotda_port,
                iotda_device_id=iotda_device_id,
                iotda_secret=iotda_secret,
            )
        except protocol.ProtocolError as exc:
            raise PairingError(422, str(exc)) from exc

        loop = asyncio.get_running_loop()
        pairing.in_flight = True
        pairing.ack_future = loop.create_future()
        try:
            await pairing.conn.send_json(protocol.PAIR_CFG, body)
            ack = await asyncio.wait_for(
                pairing.ack_future, timeout=max(0.05, float(timeout_s))
            )
        except asyncio.TimeoutError as exc:
            pairing.in_flight = False
            pairing.ack_future = None
            raise PairingError(
                504, "设备未在限时内确认配置，请检查设备后重试"
            ) from exc
        except PairingError:
            pairing.in_flight = False
            pairing.ack_future = None
            self.pairings.pop(normalized, None)
            raise
        except asyncio.CancelledError:
            pairing.in_flight = False
            pairing.ack_future = None
            raise
        except (ConnectionError, OSError) as exc:
            pairing.in_flight = False
            pairing.ack_future = None
            self.pairings.pop(normalized, None)
            raise PairingError(
                409, f"设备连接已断开，配置未下发：{exc}"
            ) from exc
        pairing.in_flight = False
        pairing.ack_future = None
        message = str(ack.get("message") or "")[:255]
        if not ack.get("ok"):
            raise PairingError(
                422, f"设备未能保存配置：{message or '未知原因'}"
            )
        self.pairings.pop(normalized, None)
        return {"ok": True, "code": normalized, "message": message or "saved"}

    async def validate(self, device_id: str, token: str) -> bool:
        """Live HELLO check against DB + memory (and the optional whitelist)."""
        if not isinstance(token, str) or not token:
            return False
        expected: str | None = None
        row = await asyncio.to_thread(self.store.get_device, device_id)
        if row is None:
            # Unknown or deleted device: never fall back to a stale whitelist.
            return False
        if row.get("device_token"):
            expected = str(row["device_token"])
            self.device_tokens[device_id] = expected
        if expected is None:
            expected = self.device_tokens.get(device_id)
        if expected is None:
            expected = self.settings.devices.get(device_id)
        if expected is None:
            return False
        return hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))

    # ------------------------------------------------------------------ #
    # event waveform assembly
    # ------------------------------------------------------------------ #
    async def assemble_event_wave(
        self,
        device_id: str,
        row: dict[str, Any],
        *,
        ring_blocks: Iterable[WaveBlock] = (),
        force: bool = False,
    ) -> bool:
        """Build ``events.wave`` from persisted blocks plus the live ring.

        This is the single source of truth for both historical and live event
        waves.  It is safe to call repeatedly: the store only fills a NULL
        wave, and the ±5 s window is clipped from whatever blocks exist.
        """
        kind = str(row.get("kind") or "")
        source = str(row.get("source") or "")
        if not force and kind not in WAVE_KINDS and source != "rule":
            return False
        event_id = int(row.get("id") or 0)
        if event_id <= 0:
            return False
        # Do not trust ``row["has_wave"]`` here: finalize_ready_captures()
        # flips the active-event dict while the BLOB write is in flight, and
        # that dict can be the same object as ``row``.  The BLOB is the only
        # authoritative answer.
        try:
            if await asyncio.to_thread(self.store.get_event_wave, event_id) is not None:
                return True
        except Exception:  # pragma: no cover - retry via pending_wave_events
            logger.exception("failed to read existing wave for %s", event_id)
            return False
        t_start_ms = int(row.get("t_start_ms") or 0)
        if t_start_ms <= 0:
            return False
        fs = max(1, int(row.get("fs") or 250))
        half_window_s = self.settings.wave_half_window_s
        half_ms = int(round(half_window_s * 1000))
        boot_id = str(row.get("boot_id") or "")
        raw_tick = row.get("orig_tick_ms")
        try:
            t_start_tick_ms = (
                int(raw_tick) & 0xFFFFFFFF if raw_tick is not None else None
            )
        except (TypeError, ValueError):
            t_start_tick_ms = None
        if not boot_id or t_start_tick_ms is None or t_start_tick_ms <= 0:
            boot_id, t_start_tick_ms = "", None
        tick_axis = t_start_tick_ms is not None
        if tick_axis:
            # Device tick axis: immune to the wall-offset jump between the
            # pre-outage session and the reconnecting one.
            start_tick = (t_start_tick_ms - half_ms) & 0xFFFFFFFF
            end_tick = (t_start_tick_ms + half_ms) & 0xFFFFFFFF
            try:
                blocks = await asyncio.to_thread(
                    self.store.list_ecg_blocks_by_tick,
                    device_id,
                    boot_id,
                    start_tick,
                    end_tick,
                )
            except Exception:  # pragma: no cover - DB failure must not kill the stream
                logger.exception("failed to load tick ECG blocks for %s", device_id)
                return False
            sources: list[tuple[int | float | None, int, Iterable[int]]] = [
                (
                    int(block["orig_tick_ms"]),
                    int(block["fs"]),
                    samples_from_blob(block["samples"]),
                )
                for block in blocks
            ]
            for block in ring_blocks:
                if block.orig_tick_ms is None:
                    continue
                if block.boot_id and block.boot_id != boot_id:
                    continue
                sources.append((block.orig_tick_ms, block.fs, block.samples))
        else:
            start_ms = t_start_ms - half_ms
            end_ms = t_start_ms + half_ms
            try:
                blocks = await asyncio.to_thread(
                    self.store.list_ecg_blocks, device_id, start_ms, end_ms
                )
            except Exception:  # pragma: no cover - DB failure must not kill the stream
                logger.exception("failed to load ECG blocks for %s", device_id)
                return False
            sources = [
                (
                    int(block["wall_ms"]),
                    int(block["fs"]),
                    samples_from_blob(block["samples"]),
                )
                for block in blocks
            ]
            for block in ring_blocks:
                sources.append((block.wall_ms, block.fs, block.samples))
        now = self.now_ms()
        wave, filled, total = build_wave(
            sources,
            t_start_ms,
            half_window_s,
            fs,
            historical=t_start_ms + half_ms <= now,
            now_ms=now,
            boot_id=boot_id or None,
            t_start_tick_ms=t_start_tick_ms,
        )
        if wave is None:
            logger.debug(
                "event %s wave incomplete: %d/%d samples", event_id, filled, total
            )
            return False
        try:
            wrote = await asyncio.to_thread(
                self.store.update_event_wave, event_id, fs, wave
            )
            if not wrote:
                # A concurrent assembly or the replay path may have won the race.
                existing = await asyncio.to_thread(
                    self.store.get_event_wave, event_id
                )
                wrote = existing is not None
        except Exception:  # pragma: no cover - retry via pending_wave_events
            logger.exception("failed to persist assembled wave for %s", event_id)
            return False
        return wrote

    async def ensure_event_wave_by_id(self, device_id: str, event_id: int) -> bool:
        """Replay-path helper: assemble a missing wave on demand."""
        row = await asyncio.to_thread(self.store.get_event, int(event_id))
        if row is None:
            return False
        session = self.sessions.get(device_id)
        if session is not None:
            # Replay is a single on-demand attempt; do not resurrect an event
            # that the abandonment sweep removed from the retry loop.
            return await session.ensure_event_wave(row, retry=False)
        return await self.assemble_event_wave(device_id, row)

    # ------------------------------------------------------------------ #
    # snapshots
    # ------------------------------------------------------------------ #
    def build_snapshot(
        self,
        session: DeviceSession,
        user: dict[str, Any] | None = None,
        *,
        role_override: str | None = None,
    ) -> dict[str, Any]:
        active = session.active_rows()
        severity = highest_severity(row.get("severity") for row in active)
        role = (
            role_override
            if role_override is not None
            else self.role_for_session(session, user)
        )
        vitals = dict(session.vitals)
        vitals["rhythm_label"] = rhythm_label(vitals.get("rhythm_code"))
        imu = dict(session.imu)
        imu["posture_label"] = posture_label(imu.get("posture"))
        env = dict(session.env)
        sdram = dict(session.sdram)
        sdram["sync_pct"] = round(float(sdram.get("sync_pct") or 0.0), 1)
        link = dict(session.link)
        link["delay_ms"] = int(link.get("delay_ms") or 0)
        link["loss_pct"] = round(float(link.get("loss_pct") or 0.0), 2)
        return {
            "device_id": session.device_id,
            "bed_name": session.bed_name,
            "patient_note": session.patient_note,
            "my_role": role,
            "owner_username": session.owner_username,
            "online": bool(session.online),
            "boot_id": session.boot_id,
            "fw": session.fw,
            "fs": session.fs,
            "n": session.n,
            "capabilities": list(session.capabilities),
            "link": link,
            "vitals": vitals,
            "imu": imu,
            "env": env,
            "sdram": sdram,
            "sos_active": bool(session.sos_active),
            "mute_active": bool(session.mute_active),
            "mute_since_ms": session.mute_since_ms,
            "mute_source": session.mute_source,
            "active_alarm_count": len(active),
            "highest_severity": severity,
            "config_shadow": session.config_shadow(),
            "iotda_configured": bool(session.iotda_configured),
            "uptime_s": int(session.uptime_s or 0),
        }

    def active_event_items(self, device_id: str) -> list[dict[str, Any]]:
        session = self.sessions.get(device_id)
        if session is None:
            return []
        now = self.now_ms()
        rows = sorted(
            session.active_rows(),
            key=lambda row: (
                SEVERITY_RANK.get(str(row.get("severity") or "none"), 0),
                int(row.get("t_start_ms") or 0),
            ),
            reverse=True,
        )
        return [event_to_item(row, now) for row in rows]

    def ward_snapshot_message(
        self, user: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        now = self.now_ms()
        allowed = self.allowed_device_ids(user) if user is not None else set(self.sessions)
        active = []
        for session in self.sessions.values():
            if session.device_id not in allowed:
                continue
            for row in session.active_rows():
                active.append(event_to_item(row, now))
        active.sort(key=lambda item: SEVERITY_RANK.get(item["severity"], 0), reverse=True)
        return {
            "type": "ward_snapshot",
            "devices": self.snapshots(user, allowed=allowed),
            "active_events": active,
        }

    # ------------------------------------------------------------------ #
    # attach / detach / HELLO
    # ------------------------------------------------------------------ #
    async def attach(self, conn: Any, hello: dict[str, Any], hello_tick_ms: int) -> dict[str, Any]:
        device_id = str(hello.get("id"))
        session = self.sessions.get(device_id)
        if session is None:
            raise KeyError(f"unknown device {device_id}")
        now = self.now_ms()
        boot_id = str(hello.get("boot_id") or "")
        if not boot_id:
            raise ValueError("HELLO missing boot_id")
        if hello.get("net") not in (None, "4g"):
            raise ValueError("HELLO declares an unsupported link")
        try:
            fs = int(hello.get("fs") or 250)
            n = int(hello.get("n") or 50)
        except (TypeError, ValueError):
            fs, n = 250, 50
        capabilities = hello.get("cap")
        if not isinstance(capabilities, list):
            capabilities = []
        capabilities = [item for item in capabilities if item in protocol.CAPABILITIES]
        try:
            device_cfg_ver = int(hello.get("cfg_ver") or 0)
        except (TypeError, ValueError):
            device_cfg_ver = 0
        try:
            pending = max(0, int(hello.get("sdram_pending_blocks") or 0))
        except (TypeError, ValueError):
            pending = 0

        first_boot = session.boot_id is None
        boot_changed = (not first_boot) and session.boot_id != boot_id
        prev_conn = session.conn

        if boot_changed:
            await session.finalize_ready_captures(force=True)
            with contextlib.suppress(Exception):
                await session.flush_live_blocks(force=True)
            await self._abort_pending_cmds(session, "设备重启，指令作废")
            await self._close_active_events(session, now, reason="reboot")
            session.reset_for_boot(boot_id)
        elif first_boot:
            session.reset_for_boot(boot_id)

        session.conn = conn
        session.online = True
        session.boot_id = boot_id
        session.fw = str(hello.get("fw") or "")[:32] or None
        session.fs = fs if fs > 0 else 250
        session.n = n if n > 0 else 50
        session.capabilities = capabilities
        session.link["last_frame_ms"] = now
        session.last_frame_ms = now
        session.add_clock_sample(now, hello_tick_ms)
        session.sdram["pending_blocks"] = pending
        if pending > 0 and not session.backfill.syncing:
            session.backfill.reset()
            session.backfill.syncing = True
            session.backfill.pending = pending
            session.backfill.total = pending
            session.backfill.sync_pct = 0.0
            session.sdram["syncing"] = True
            session.sdram["sync_pct"] = 0.0
        elif pending == 0 and not session.backfill.syncing:
            session.sdram["syncing"] = False
            session.sdram["sync_pct"] = 100.0

        # Reported configuration: only cfg_ver is actually reported by HELLO.
        reported = dict(session.desired_config or default_config())
        reported["cfg_ver"] = device_cfg_ver
        session.reported_config = reported

        try:
            await asyncio.to_thread(
                self.store.update_device_hello,
                device_id,
                boot_id=boot_id,
                fw=session.fw,
                fs=session.fs,
                n=session.n,
                capabilities=session.capabilities,
                last_seen_ms=now,
            )
            await asyncio.to_thread(
                self.store.update_reported_config, device_id, reported
            )
        except Exception:  # pragma: no cover
            logger.exception("failed to persist HELLO state for %s", device_id)

        if prev_conn is not None and prev_conn is not conn:
            with contextlib.suppress(Exception):
                await prev_conn.close(reason="replaced")

        self._broadcast_config_shadow(session)
        self._broadcast_telemetry(session)

        desired_ver = int((session.desired_config or {}).get("cfg_ver") or 1)
        resume = (session.last_block_seq + 1) if session.last_block_seq is not None else 0
        return {
            "ok": True,
            "server_ts_ms": now,
            "cfg_ver": desired_ver,
            "resume_block_seq": int(resume),
            "_session": session,
        }

    async def post_hello(self, session: DeviceSession) -> None:
        """Post-HELLO recovery steps.

        Configuration sync and the pending SOS acknowledgement retry are
        independent: a device whose configuration is already up to date must
        still receive a ``sos_ack`` it missed during a link drop.
        """
        await self._sync_config_after_hello(session)
        await self._resend_acked_sos_after_hello(session)

    async def _sync_config_after_hello(self, session: DeviceSession) -> None:
        desired = session.desired_config or default_config()
        desired_ver = int(desired.get("cfg_ver") or 1)
        reported_ver = int((session.reported_config or {}).get("cfg_ver") or 0)
        if reported_ver >= desired_ver:
            return
        for entry in session.pending_cmds.values():
            if entry.get("op") == "set_cfg" and int(
                (entry.get("params") or {}).get("cfg_ver") or 0
            ) >= desired_ver:
                return
        await self.send_command(
            session.device_id,
            "set_cfg",
            dict(desired),
            operator="system",
            message="auto config sync",
        )

    async def _resend_acked_sos_after_hello(self, session: DeviceSession) -> None:
        """Re-send ``sos_ack`` for an active SOS the cloud already acknowledged.

        A link drop can swallow the original ``sos_ack``: the event is stored
        as acknowledged while the device stays in its local SOS alarm.  On a
        same-``boot_id`` reconnect the active event still lives in
        ``active_events``, so a retry closes the loop.  A real reboot clears
        ``active_events`` in :meth:`attach` (``boot_changed``), which keeps this
        retry from ever reaching a restarted device.
        """
        candidate: dict[str, Any] | None = None
        for row in session.active_events.values():
            if (
                row.get("kind") != "sos"
                or row.get("state") != "on"
                or row.get("t_end_ms") is not None
                or row.get("ack_at_ms") is None
            ):
                continue
            if candidate is None or int(row.get("ack_at_ms") or 0) > int(
                candidate.get("ack_at_ms") or 0
            ):
                candidate = row
        if candidate is None:
            return
        for entry in session.pending_cmds.values():
            if entry.get("op") == "sos_ack":
                return
        ack_by = str(candidate.get("ack_by") or "system")
        ack_note = str(candidate.get("ack_note") or "").strip()
        await self.send_command(
            session.device_id,
            "sos_ack",
            {"ack_by": ack_by, "note": ack_note or "医护已响应"},
            operator=ack_by,
            message="auto sos acknowledge sync",
        )

    async def detach(self, conn: Any) -> None:
        session = getattr(conn, "session", None)
        if session is None:
            return
        if session.conn is conn:
            with contextlib.suppress(Exception):
                await session.flush_live_blocks(force=True)
            session.conn = None
            session.online = False
            self._broadcast_telemetry(session)
            logger.info("device %s disconnected", session.device_id)

    async def _close_active_events(
        self, session: DeviceSession, t_end_ms: int, *, reason: str
    ) -> None:
        for event_id, row in list(session.active_events.items()):
            try:
                await asyncio.to_thread(
                    self.store.close_event, event_id, int(t_end_ms), "off"
                )
            except Exception:  # pragma: no cover
                logger.exception("failed to close event %s on %s", event_id, reason)
            new_row = dict(row)
            new_row["state"] = "off"
            new_row["t_end_ms"] = int(t_end_ms)
            session.active_events.pop(event_id, None)
            self._broadcast_event(session, "off", new_row)
        session.recompute_alarms()

    async def _abort_pending_cmds(self, session: DeviceSession, reason: str) -> None:
        for cmd_id in list(session.pending_cmds):
            entry = session.pending_cmds.pop(cmd_id, None)
            task = self._cmd_tasks.pop((session.device_id, cmd_id), None)
            if task is not None:
                task.cancel()
            try:
                await asyncio.to_thread(
                    self.store.update_cmd,
                    cmd_id,
                    status="failed",
                    message=reason,
                )
            except Exception:  # pragma: no cover
                logger.exception("failed to abort cmd %s", cmd_id)
            if entry is not None:
                row = await asyncio.to_thread(self.store.get_cmd, cmd_id)
                if row is not None:
                    self._broadcast_cmd_update(session, cmd_to_item(row))

    # ------------------------------------------------------------------ #
    # live ECG
    # ------------------------------------------------------------------ #
    async def handle_live(
        self, session: DeviceSession, data: dict[str, Any], frame: protocol.Frame
    ) -> None:
        now = self.now_ms()
        session.add_clock_sample(now, frame.tick_ms)
        completion_wall_ms = session.wall_ms_for_tick(frame.tick_ms)
        samples = [int(value) for value in data.get("samples") or []]
        if not samples:
            return
        fs = max(1, int(session.fs or 250))
        sample_count = int(data.get("sample_count") or len(samples))
        block_seq = int(data.get("block_seq") or 0)
        t0 = block_seq * (sample_count or len(samples)) / float(fs)
        duration_ms = len(samples) * 1000.0 / fs
        # Firmware stamps ECG_LIVE with the block's *completion* tick.  The
        # waveform store/ring use the first sample's wall time / tick so that
        # a block ending at the event instant is positioned before, not after,
        # the event marker.
        sample_wall_ms = completion_wall_ms - int(round(duration_ms))
        sample_tick_ms = (int(frame.tick_ms) - int(round(duration_ms))) & 0xFFFFFFFF
        boot_id = session.boot_id or ""

        hr = int(data.get("hr") or 0)
        rr_ms = int(data.get("rr_ms") or 0)
        beat_count = int(data.get("beat_count") or 0)
        sqi = int(data.get("sqi") or 0)
        rhythm_code = int(data.get("rhythm_code") or 0)
        ecg_flags = int(data.get("ecg_flags") or 0)

        session.vitals.update(
            {
                "hr": hr,
                "rr_ms": rr_ms,
                "beat_count": beat_count,
                "sqi": sqi,
                "rhythm_code": rhythm_code,
                "ecg_flags": ecg_flags,
            }
        )
        session.imu["motion_artifact"] = bool(
            ecg_flags & protocol.ECG_FLAG_MOTION
        ) or int(session.imu.get("motion_score") or 0) >= 60
        session.last_block_seq = block_seq
        session.remember_hr(completion_wall_ms, hr)
        # Buffer the row and commit one transaction per ~2 s instead of one
        # per 200 ms frame.  The ring below makes it visible immediately.
        session.enqueue_live_block(
            {
                "device_id": session.device_id,
                "boot_id": boot_id,
                "batch_id": 0,
                "block_seq": block_seq,
                "wall_ms": sample_wall_ms,
                "orig_tick_ms": sample_tick_ms,
                "fs": fs,
                "samples": samples_to_blob(samples),
                "source": "live",
                "created_at_ms": now,
            }
        )
        await session.flush_live_blocks()
        session.append_live_block(
            t0,
            fs,
            samples,
            sample_wall_ms,
            orig_tick_ms=sample_tick_ms,
            boot_id=boot_id,
        )
        await session.feed_wave(
            sample_wall_ms,
            fs,
            samples,
            source="live",
            boot_id=boot_id,
            orig_tick_ms=sample_tick_ms,
        )

        block_message = {
            "type": "ecg",
            "device_id": session.device_id,
            "block_seq": block_seq,
            "t0": round(t0, 3),
            "fs": fs,
            "hr": hr,
            "rr_ms": rr_ms,
            "beat_count": beat_count,
            "sqi": sqi,
            "rhythm_code": rhythm_code,
            "ecg_flags": ecg_flags,
            "net": session.link.get("net"),
            "samples": samples,
        }
        self.broadcaster.publish_device(session.device_id, block_message)
        step = max(1, int(round(fs / 125.0)))
        ward_message = {
            "type": "ward_ecg",
            "device_id": session.device_id,
            "t0": round(t0, 3),
            "fs": 125,
            "hr": hr,
            "ecg_flags": ecg_flags,
            "samples": samples[::step],
        }
        self.broadcaster.publish_ward(ward_message)

        second = (completion_wall_ms // 1000) * 1000
        if session.last_live_vital_sec != second:
            session.last_live_vital_sec = second
            row = session.vitals_row(
                second,
                "live",
                hr=hr,
                rr_ms=rr_ms,
                sqi=sqi,
                rhythm_code=rhythm_code,
            )
            try:
                await asyncio.to_thread(self.store.insert_vitals, [row])
            except Exception:  # pragma: no cover
                logger.exception("failed to persist live vitals")
            await self._evaluate_cloud_alarms(session, completion_wall_ms, data)
        await session.evaluator.evaluate(now)

    # ------------------------------------------------------------------ #
    # telemetry
    # ------------------------------------------------------------------ #
    async def handle_telemetry(
        self, session: DeviceSession, payload: dict[str, Any], frame: protocol.Frame
    ) -> None:
        now = self.now_ms()
        session.add_clock_sample(now, frame.tick_ms)
        posture = payload.get("posture")
        if isinstance(posture, str) and posture in {
            "unknown",
            "supine",
            "sitting",
            "standing",
            "walking",
            "fallen",
        }:
            session.imu["posture"] = posture
        for key, caster in (
            ("tilt_deg", int),
            ("motion_score", int),
            ("steps", int),
        ):
            value = _safe_number(payload.get(key), caster)
            if value is not None:
                session.imu[key] = value
        if session.imu.get("motion_score") is not None:
            session.imu["motion_artifact"] = bool(
                session.vitals.get("ecg_flags", 0) & protocol.ECG_FLAG_MOTION
            ) or int(session.imu["motion_score"] or 0) >= 60

        for key in ("temp_c", "humi_pct", "press_hpa", "heat_index_c"):
            value = _safe_number(payload.get(key), float)
            if value is not None:
                session.env[key] = value
        for key in ("lux",):
            value = _safe_number(payload.get(key), int)
            if value is not None:
                session.env[key] = value
        for key, allowed in (
            ("press_trend", {"stable", "falling", "rising"}),
            ("light_state", {"day", "dim", "night"}),
            ("env_level", {"comfort", "warn", "danger"}),
        ):
            value = payload.get(key)
            if isinstance(value, str) and value in allowed:
                session.env[key] = value

        csq = _safe_number(payload.get("csq"), int)
        if csq is not None:
            session.link["csq"] = csq if 0 <= csq <= 31 else None

        for key in ("sdram_used_kb", "sdram_total_kb", "sdram_pending_blocks"):
            value = _safe_number(payload.get(key), int)
            if value is not None:
                target = {
                    "sdram_used_kb": "used_kb",
                    "sdram_total_kb": "total_kb",
                    "sdram_pending_blocks": "pending_blocks",
                }[key]
                session.sdram[target] = value
        if not session.backfill.syncing:
            pending = int(session.sdram.get("pending_blocks") or 0)
            session.sdram["syncing"] = pending > 0

        uptime = _safe_number(payload.get("uptime_s"), int)
        if uptime is not None:
            session.uptime_s = uptime

        cfg_ver = _safe_number(payload.get("cfg_ver"), int)
        if cfg_ver is not None:
            reported = dict(session.reported_config or session.desired_config or {})
            if int(reported.get("cfg_ver") or -1) != cfg_ver:
                reported["cfg_ver"] = cfg_ver
                session.reported_config = reported
                try:
                    await asyncio.to_thread(
                        self.store.update_reported_config, session.device_id, reported
                    )
                except Exception:  # pragma: no cover
                    logger.exception("failed to persist reported config")
                self._broadcast_config_shadow(session)

        session.last_telemetry_ms = now
        touch_interval = self.settings.touch_interval_s * 1000
        if now - session.last_touch_ms >= touch_interval:
            session.last_touch_ms = now
            with contextlib.suppress(Exception):
                await asyncio.to_thread(
                    self.store.touch_device,
                    session.device_id,
                    now,
                )
        self._broadcast_telemetry(session)

    # ------------------------------------------------------------------ #
    # edge events
    # ------------------------------------------------------------------ #
    async def handle_event(
        self, session: DeviceSession, payload: dict[str, Any], frame: protocol.Frame
    ) -> None:
        now = self.now_ms()
        session.add_clock_sample(now, frame.tick_ms)
        kind = payload.get("kind")
        state = "off" if str(payload.get("state") or "on") == "off" else "on"
        if isinstance(kind, str) and kind in MUTE_STATE_KINDS:
            self._handle_mute_state(session, payload, state, now)
            return
        if not isinstance(kind, str) or kind not in EDGE_EVENT_KINDS:
            return
        try:
            orig_tick = int(payload.get("orig_tick_ms") or frame.tick_ms) & 0xFFFFFFFF
        except (TypeError, ValueError):
            orig_tick = int(frame.tick_ms) & 0xFFFFFFFF
        t_start = session.wall_ms_for_tick(orig_tick)
        if t_start > now + 2000:
            t_start = now
        meta_raw = payload.get("meta")
        meta = dict(meta_raw) if isinstance(meta_raw, dict) else {}
        acc_mag = meta.pop("acc_mag_g", None)
        acc_fs = meta.pop("acc_fs", None)
        severity = str(payload.get("severity") or default_severity(kind))[:16]
        title = str(payload.get("title") or kind_label(kind))[:255]
        try:
            hr_trigger = int(payload.get("hr")) if payload.get("hr") is not None else None
        except (TypeError, ValueError):
            hr_trigger = None
        event_uid = str(
            payload.get("event_uid")
            or f"{session.boot_id or session.device_id}-{kind}-{int(t_start)}"
        )[:120]

        if state == "off":
            await self._handle_event_off(
                session,
                event_uid,
                kind,
                t_start,
                now,
                severity,
                title,
                meta,
                boot_id=str(session.boot_id or ""),
                orig_tick_ms=orig_tick,
            )
            return

        if kind in INSTANT_KINDS:
            t_end: int | None = t_start
        else:
            t_end = None

        # De-duplicate retransmissions by event_uid.
        existing = await asyncio.to_thread(self.store.get_event_by_uid, event_uid)
        if existing is not None:
            if existing.get("state") == "on" and existing.get("t_end_ms") is None:
                session.active_events[int(existing["id"])] = existing
                session.recompute_alarms()
            if not existing.get("has_wave"):
                # A retransmission is also a chance to repair a wave that was
                # missed on the first delivery.
                await session.start_capture(
                    existing, int(existing.get("t_start_ms") or t_start)
                )
            return

        hr_min, hr_max = session.hr_range(t_start)
        try:
            row = await asyncio.to_thread(
                self.store.insert_event,
                {
                    "event_uid": event_uid,
                    "device_id": session.device_id,
                    "kind": kind,
                    "severity": severity,
                    "title": title,
                    "state": "on",
                    "source": "edge",
                    "t_start_ms": int(t_start),
                    "t_end_ms": t_end,
                    "hr_trigger": hr_trigger,
                    "hr_min": hr_min,
                    "hr_max": hr_max,
                    "meta": meta,
                    "fs": session.fs,
                    "acc_fs": _safe_number(acc_fs, int),
                    "acc_mag_g": acc_mag if isinstance(acc_mag, list) else None,
                    "boot_id": str(session.boot_id or ""),
                    "orig_tick_ms": orig_tick,
                },
            )
        except Exception:  # pragma: no cover
            logger.exception("failed to insert edge event %s", event_uid)
            return

        if t_end is None:
            session.active_events[int(row["id"])] = row
        session.recompute_alarms()
        self._broadcast_event(session, "on", row)
        # Edge detection wins over any cloud duplicate.
        watch = session.cloud.get(kind)
        if watch is not None and watch.event_id is not None:
            await self._stop_cloud_event(session, watch, now, reason="edge_takeover")
        if kind in WAVE_KINDS:
            await session.start_capture(row, t_start)
        await session.evaluator.evaluate(now, event_kind=kind, recent_event=row)
        self._broadcast_telemetry(session)

    def _handle_mute_state(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        state: str,
        now: int,
    ) -> None:
        """Track the device's latest mute-state report without persisting it."""
        meta_raw = payload.get("meta")
        meta = dict(meta_raw) if isinstance(meta_raw, dict) else {}
        source = str(meta.get("source") or payload.get("source") or "device")[:64]
        active = state != "off"
        changed = active != bool(session.mute_active) or (
            active and source != session.mute_source
        )
        session.mute_active = active
        if active:
            if session.mute_since_ms is None:
                session.mute_since_ms = now
            session.mute_source = source
        else:
            session.mute_since_ms = None
            session.mute_source = None
        if changed:
            self._broadcast_telemetry(session)

    async def _handle_event_off(
        self,
        session: DeviceSession,
        event_uid: str,
        kind: str,
        t_start: int,
        now: int,
        severity: str,
        title: str,
        meta: dict[str, Any],
        *,
        boot_id: str = "",
        orig_tick_ms: int | None = None,
    ) -> None:
        if t_start <= 0:
            t_start = int(now)
        row = await asyncio.to_thread(self.store.get_event_by_uid, event_uid)
        if row is None:
            active = sorted(
                (
                    candidate
                    for candidate in session.active_events.values()
                    if candidate.get("kind") == kind
                ),
                key=lambda candidate: int(candidate.get("t_start_ms") or 0),
            )
            row = active[-1] if active else None
        if row is None:
            # An off-only event (the on event was lost or pruned from q_evt)
            # has no known onset; use the off transition itself so the record
            # is not stretched to the reconnect wall clock.
            end_ms = int(t_start)
            try:
                row = await asyncio.to_thread(
                    self.store.insert_event,
                    {
                        "event_uid": event_uid,
                        "device_id": session.device_id,
                        "kind": kind,
                        "severity": severity,
                        "title": title,
                        "state": "off",
                        "source": "edge",
                        "t_start_ms": int(t_start),
                        "t_end_ms": end_ms,
                        "meta": meta,
                        "fs": session.fs,
                        "boot_id": boot_id,
                        "orig_tick_ms": orig_tick_ms,
                    },
                )
            except Exception:  # pragma: no cover
                logger.exception("failed to insert off event %s", event_uid)
                return
        else:
            event_start = int(row.get("t_start_ms") or t_start)
            end_ms = max(event_start, int(t_start))
            await asyncio.to_thread(
                self.store.update_event_fields,
                int(row["id"]),
                state="off",
                t_end_ms=end_ms,
            )
            row = dict(row)
            row["state"] = "off"
            row["t_end_ms"] = end_ms
        session.active_events.pop(int(row["id"]), None)
        session.recompute_alarms()
        if kind in WAVE_KINDS and not row.get("has_wave"):
            # For an on/off pair this centres on the onset; for an off-only
            # row it centres on the off transition.  Historical mode reads
            # the persisted blocks and will not write a partial wave.
            await session.start_capture(
                row, int(row.get("t_start_ms") or t_start)
            )
        self._broadcast_event(session, "off", row)
        self._broadcast_telemetry(session)

    # ------------------------------------------------------------------ #
    # cloud-side alarm re-check
    # ------------------------------------------------------------------ #
    async def _evaluate_cloud_alarms(
        self, session: DeviceSession, wall_ms: int, data: dict[str, Any]
    ) -> None:
        cfg = session.desired_config or default_config()
        try:
            thr_high = int(cfg.get("thr_high") or 120)
            thr_low = int(cfg.get("thr_low") or 50)
        except (TypeError, ValueError):
            thr_high, thr_low = 120, 50
        hr = int(data.get("hr") or 0)
        sqi = int(data.get("sqi") or 0)
        rhythm_code = int(data.get("rhythm_code") or 0)
        flags = int(data.get("ecg_flags") or 0)
        motion = bool(flags & protocol.ECG_FLAG_MOTION)
        valid_hr = hr > 0 and not (flags & protocol.ECG_FLAG_NO_HR) and not motion
        conditions = {
            "tachy": valid_hr and hr > thr_high,
            "brady": valid_hr and 0 < hr < thr_low,
            "lead_off": (not motion)
            and (
                rhythm_code == 5
                or sqi < 20
                or bool(flags & protocol.ECG_FLAG_NO_HR)
            ),
        }
        for kind, condition in conditions.items():
            watch = session.cloud[kind]
            edge_active = any(
                row.get("kind") == kind
                and row.get("source") != "cloud"
                and row.get("state") == "on"
                and row.get("t_end_ms") is None
                for row in session.active_events.values()
            )
            if condition:
                watch.clear = 0
                if watch.count == 0:
                    watch.started_ms = int(wall_ms)
                watch.count += 1
                if (
                    watch.event_id is None
                    and watch.count >= CLOUD_VERIFY_SECONDS
                    and not edge_active
                ):
                    await self._start_cloud_event(
                        session, kind, watch, wall_ms, data, thr_low, thr_high
                    )
                elif watch.event_id is not None and edge_active:
                    await self._stop_cloud_event(
                        session, watch, wall_ms, reason="edge_takeover"
                    )
            else:
                watch.count = 0
                watch.started_ms = None
                if watch.event_id is not None:
                    watch.clear += 1
                    if watch.clear >= CLOUD_CLEAR_SECONDS:
                        await self._stop_cloud_event(
                            session, watch, wall_ms, reason="recovered"
                        )

    async def _start_cloud_event(
        self,
        session: DeviceSession,
        kind: str,
        watch: CloudWatch,
        wall_ms: int,
        data: dict[str, Any],
        thr_low: int,
        thr_high: int,
    ) -> None:
        t_start = int(watch.started_ms or wall_ms)
        severity = "high" if kind in ("tachy", "brady") else "warn"
        if kind == "tachy":
            title = "云端复核心动过速"
            meta = {"thr_high": thr_high, "hr": int(data.get("hr") or 0)}
        elif kind == "brady":
            title = "云端复核心动过缓"
            meta = {"thr_low": thr_low, "hr": int(data.get("hr") or 0)}
        else:
            title = "云端复核导联脱落 / 无信号"
            meta = {
                "sqi": int(data.get("sqi") or 0),
                "rhythm_code": int(data.get("rhythm_code") or 0),
            }
        event_uid = (
            f"{session.boot_id or session.device_id}-cloud-{kind}-{t_start}"
        )[:120]
        existing = await asyncio.to_thread(self.store.get_event_by_uid, event_uid)
        if existing is not None:
            watch.event_id = int(existing["id"])
            return
        hr_min, hr_max = session.hr_range(t_start)
        try:
            row = await asyncio.to_thread(
                self.store.insert_event,
                {
                    "event_uid": event_uid,
                    "device_id": session.device_id,
                    "kind": kind,
                    "severity": severity,
                    "title": title,
                    "state": "on",
                    "source": "cloud",
                    "t_start_ms": t_start,
                    "t_end_ms": None,
                    "hr_trigger": int(data.get("hr") or 0) or None,
                    "hr_min": hr_min,
                    "hr_max": hr_max,
                    "meta": meta,
                    "fs": session.fs,
                },
            )
        except Exception:  # pragma: no cover
            logger.exception("failed to create cloud event %s", kind)
            return
        watch.event_id = int(row["id"])
        session.active_events[int(row["id"])] = row
        session.recompute_alarms()
        self._broadcast_event(session, "on", row)
        await session.start_capture(row, t_start)
        await session.evaluator.evaluate(
            self.now_ms(), event_kind=kind, recent_event=row
        )

    async def _stop_cloud_event(
        self,
        session: DeviceSession,
        watch: CloudWatch,
        t_end_ms: int,
        *,
        reason: str,
    ) -> None:
        event_id = watch.event_id
        watch.event_id = None
        watch.count = 0
        watch.clear = 0
        watch.started_ms = None
        if event_id is None:
            return
        row = session.active_events.pop(int(event_id), None)
        if row is None:
            row = await asyncio.to_thread(self.store.get_event, int(event_id))
        if row is None:
            return
        try:
            await asyncio.to_thread(self.store.close_event, int(event_id), int(t_end_ms), "off")
        except Exception:  # pragma: no cover
            logger.exception("failed to close cloud event %s", event_id)
        new_row = dict(row)
        new_row["state"] = "off"
        new_row["t_end_ms"] = int(t_end_ms)
        session.recompute_alarms()
        self._broadcast_event(session, "off", new_row)
        logger.info(
            "cloud event %s closed for %s (%s)", event_id, session.device_id, reason
        )

    # ------------------------------------------------------------------ #
    # SDRAM backfill
    # ------------------------------------------------------------------ #
    async def handle_backfill(
        self, session: DeviceSession, data: dict[str, Any], frame: protocol.Frame
    ) -> int:
        now = self.now_ms()
        session.add_clock_sample(now, frame.tick_ms)
        batch_id = int(data.get("batch_id") or 0)
        duplicate = batch_id in session.seen_backfill_batches
        samples = [int(value) & 0xFFFF for value in data.get("samples") or []]
        remain = max(0, int(data.get("remain_blocks") or 0))
        orig_tick = int(data.get("orig_tick_ms") or 0) & 0xFFFFFFFF
        if orig_tick == 0:
            # Tick 0 means the firmware did not stamp the block; accepting it
            # would invent a bogus wall/tick anchor for the whole frame.
            raise protocol.ProtocolError(
                "ECG_BACKFILL orig_tick_ms must be non-zero"
            )
        orig_wall = session.wall_ms_for_tick(orig_tick)
        fs = max(1, int(session.fs or 250))
        total_samples = len(samples)
        duration_ms = total_samples * 1000.0 / fs
        first_seq = int(data.get("block_seq") or 0)

        # BACKFILL carries the completion tick of its first block.  Split a
        # multi-block frame back into its original blocks when the payload is
        # an unambiguous multiple of HELLO n (firmware packs at most four
        # 50-sample blocks).  Each row stores the *first sample* wall time.
        per_block = max(1, int(session.n or 50))
        if (
            total_samples > per_block
            and total_samples <= per_block * BACKFILL_MAX_BLOCKS
            and total_samples % per_block == 0
        ):
            block_count = total_samples // per_block
            block_duration_ms = per_block * 1000.0 / fs
        else:
            block_count = 1
            block_duration_ms = duration_ms
        first_wall = orig_wall - int(round(block_duration_ms))
        first_tick = (orig_tick - int(round(block_duration_ms))) & 0xFFFFFFFF
        end_wall = first_wall + int(round(duration_ms))

        block_rows: list[dict[str, Any]] = []
        for index in range(block_count if total_samples else 0):
            if block_count == 1:
                chunk = samples
                wall_ms = first_wall
                block_tick = first_tick
            else:
                chunk = samples[
                    index * per_block : (index + 1) * per_block
                ]
                wall_ms = first_wall + int(round(index * block_duration_ms))
                block_tick = (first_tick + int(round(index * block_duration_ms))) & 0xFFFFFFFF
            block_rows.append(
                {
                    "device_id": session.device_id,
                    "boot_id": session.boot_id or "",
                    "batch_id": batch_id,
                    "block_seq": first_seq + index,
                    "wall_ms": wall_ms,
                    "orig_tick_ms": block_tick,
                    "fs": fs,
                    "samples": samples_to_blob(chunk),
                    "source": "backfill",
                    "created_at_ms": now,
                }
            )

        # Persist before acknowledging.  INSERT OR IGNORE makes retransmitted
        # batches harmless; a database failure must propagate so the gateway
        # withholds BACKFILL_ACK and the device retries.
        if block_rows:
            await asyncio.to_thread(self.store.insert_ecg_blocks, block_rows)

        hr = int(data.get("hr") or 0)
        rr_ms = int(data.get("rr_ms") or 0)
        sqi = int(data.get("sqi") or 0)
        rhythm_code = int(data.get("rhythm_code") or 0)
        second = (first_wall // 1000) * 1000
        vitals = session.vitals_row(
            second,
            "backfill",
            hr=hr,
            rr_ms=rr_ms,
            sqi=sqi,
            rhythm_code=rhythm_code,
        )
        await asyncio.to_thread(self.store.insert_vitals, [vitals])

        if not duplicate:
            session.seen_backfill_batches.add(batch_id)
            session.backfill_batch_order.append(batch_id)
            while len(session.backfill_batch_order) > 8192:
                session.seen_backfill_batches.discard(
                    session.backfill_batch_order.popleft()
                )

            state = session.backfill
            if not state.syncing:
                state.reset()
                state.syncing = True
                state.started_ms = now
                state.synced = 0
                state.filled_from_ms = first_wall
            if not state.logged_start:
                state.logged_start = True
                try:
                    await asyncio.to_thread(
                        self.store.insert_link_log,
                        session.device_id,
                        ts_ms=now,
                        event="backfill_start",
                        batch_id=batch_id,
                        pending_blocks=state.synced + remain + 1,
                        detail={
                            "boot_id": session.boot_id,
                            "first_wall_ms": first_wall,
                        },
                    )
                except Exception:  # pragma: no cover
                    logger.exception("failed to log backfill start")
            state.synced += 1
            state.pending = remain
            state.total = state.synced + remain
            state.last_batch_id = batch_id
            state.sync_pct = (
                round(state.synced * 100.0 / state.total, 1)
                if state.total
                else 100.0
            )
            if state.filled_from_ms is None or first_wall < state.filled_from_ms:
                state.filled_from_ms = first_wall
            if state.filled_to_ms is None or end_wall > state.filled_to_ms:
                state.filled_to_ms = end_wall

            session.sdram["pending_blocks"] = remain
            session.sdram["syncing"] = remain > 0
            session.sdram["sync_pct"] = state.sync_pct if remain > 0 else 100.0

        # Repair every event that overlaps this frame, even for a duplicate
        # batch: the first delivery may have failed after the samples were
        # decoded but before the wave was assembled.  Blocks and vitals are
        # already committed, so a hiccup in these read/assemble helpers must
        # never withhold BACKFILL_ACK (the device would retry forever).
        half_ms = int(self.settings.wave_half_window_s * 1000)
        try:
            await session.ensure_pending_waves(force=True)
            try:
                needing = await asyncio.to_thread(
                    self.store.list_events_needing_wave,
                    session.device_id,
                    first_wall - half_ms - 1000,
                    end_wall + half_ms + 1000,
                )
            except Exception:  # pragma: no cover
                needing = []
            for event_row in needing:
                await session.start_capture(
                    event_row,
                    int(event_row.get("t_start_ms") or 0),
                    force=event_row.get("source") == "rule",
                )
            for block_row in block_rows:
                await session.feed_wave(
                    int(block_row["wall_ms"]),
                    int(block_row["fs"]),
                    samples_from_blob(block_row["samples"]),
                    source="backfill",
                    boot_id=str(block_row.get("boot_id") or ""),
                    orig_tick_ms=int(block_row.get("orig_tick_ms") or 0),
                )
        except Exception:  # pragma: no cover - never withhold an already-safe ACK
            logger.exception(
                "post-persist wave repair failed for %s (batch %s)",
                session.device_id,
                batch_id,
            )

        if not duplicate:
            self._broadcast_backfill_progress(session, done=remain == 0)
        state = session.backfill
        if remain == 0 and (
            not duplicate or state.last_batch_id == batch_id
        ):
            state.syncing = False
            # Backfill is exhausted: make one final pass over every event in
            # the range that this round could possibly cover.  Events outside
            # the received range cannot be repaired by this round and are
            # abandoned rather than filled with a fake flat line.
            try:
                try:
                    missing = await asyncio.to_thread(
                        self.store.list_events_needing_wave,
                        session.device_id,
                        int(state.filled_from_ms or first_wall) - half_ms - 1000,
                        int(state.filled_to_ms or end_wall) + half_ms + 1000,
                        1000,
                    )
                except Exception:  # pragma: no cover
                    missing = []
                for event_row in missing:
                    await session.ensure_event_wave(
                        event_row,
                        force=event_row.get("source") == "rule",
                    )
                await session.finalize_ready_captures(backfill_done=True)
                await session.ensure_pending_waves(force=True)
            except Exception:  # pragma: no cover - never withhold an already-safe ACK
                logger.exception(
                    "final backfill wave repair failed for %s (batch %s)",
                    session.device_id,
                    batch_id,
                )
            try:
                session.abandon_unrecoverable_waves(now=now, final_sweep=True)
            except Exception:  # pragma: no cover - defensive
                logger.exception(
                    "failed to abandon unrecoverable waves for %s",
                    session.device_id,
                )
            if not state.logged_complete:
                state.logged_complete = True
                try:
                    await asyncio.to_thread(
                        self.store.insert_link_log,
                        session.device_id,
                        ts_ms=now,
                        event="backfill_complete",
                        batch_id=batch_id,
                        blocks=state.synced,
                        pending_blocks=0,
                        detail={
                            "boot_id": session.boot_id,
                            "filled_from_ms": state.filled_from_ms,
                            "filled_to_ms": state.filled_to_ms,
                            "sync_pct": 100.0,
                        },
                    )
                except Exception:  # pragma: no cover
                    logger.exception("failed to log backfill completion")
            session.sdram["pending_blocks"] = 0
            session.sdram["sync_pct"] = 100.0
            session.sdram["syncing"] = False
        return batch_id

    # ------------------------------------------------------------------ #
    # ACK flow / command dispatch
    # ------------------------------------------------------------------ #
    @staticmethod
    def _wire_cmd_params(op: str, params: dict[str, Any]) -> dict[str, Any]:
        """Encode non-ASCII ``beep.tts`` text as ``GBKHEX:<HEX>`` on the wire.

        Fibocom L610 ``AT+GTTS`` only accepts GBK bytes; the database / UI still
        store readable UTF-8 in ``cmd_logs``, while the wire payload sent to
        STM32 carries ASCII or ``GBKHEX:`` (capped at 96 GBK bytes = firmware
        ``PAGE_TEXT_MAX``, without splitting multi-byte GBK characters).
        """
        if op != "beep":
            return params
        raw_tts = params.get("tts")
        if not isinstance(raw_tts, str):
            return params
        text = raw_tts.strip()
        if not text:
            wire = dict(params)
            wire.pop("tts", None)
            return wire
        if text.startswith("GBKHEX:"):
            return params
        if len(text) <= 96 and all(
            0x20 <= ord(ch) <= 0x7E and ch != '"' for ch in text
        ):
            return params
        cleaned = text.replace("\r", " ").replace("\n", " ").replace('"', "")
        gbk_chunks: list[bytes] = []
        used = 0
        for ch in cleaned:
            try:
                encoded = ch.encode("gbk")
            except UnicodeEncodeError:
                continue
            if used + len(encoded) > 96:
                break
            gbk_chunks.append(encoded)
            used += len(encoded)
        wire = dict(params)
        if gbk_chunks:
            wire["tts"] = "GBKHEX:" + b"".join(gbk_chunks).hex().upper()
        return wire

    async def send_command(
        self,
        device_id: str,
        op: str,
        params: dict[str, Any] | None = None,
        *,
        operator: str = "system",
        message: str | None = None,
    ) -> dict[str, Any]:
        session = self.sessions.get(device_id)
        if session is None:
            raise KeyError(device_id)
        params = params or {}
        now = self.now_ms()
        online = bool(session.online and session.conn is not None)
        if op in TRANSIENT_COMMANDS:
            return await self._send_transient_command(
                session,
                op,
                params,
                operator=operator,
                now=now,
                online=online,
            )
        status = "pending" if online else "offline"
        row = await asyncio.to_thread(
            self.store.create_cmd,
            device_id,
            op,
            params,
            operator,
            status=status,
            sent_at_ms=now if online else None,
            message=message or ("sent" if online else "device offline"),
        )
        cmd_id = int(row["cmd_id"])
        if not online:
            return cmd_to_item(row)

        session.pending_cmds[cmd_id] = {
            "op": op,
            "params": dict(params),
            "sent_mono": time.monotonic(),
            "row": row,
        }
        wire_params = self._wire_cmd_params(op, params)
        try:
            await session.conn.send_json(
                protocol.CMD, {"cmd_id": cmd_id, "op": op, "params": wire_params}
            )
        except Exception as exc:
            session.pending_cmds.pop(cmd_id, None)
            await asyncio.to_thread(
                self.store.update_cmd,
                cmd_id,
                status="failed",
                message=f"发送失败: {exc}",
            )
            updated = await asyncio.to_thread(self.store.get_cmd, cmd_id)
            item = cmd_to_item(updated or row)
            self._broadcast_cmd_update(session, item)
            return item
        self._start_cmd_timeout(session, cmd_id)
        item = cmd_to_item(row)
        self._broadcast_cmd_update(session, item)
        return item

    async def _send_transient_command(
        self,
        session: DeviceSession,
        op: str,
        params: dict[str, Any],
        *,
        operator: str,
        now: int,
        online: bool,
    ) -> dict[str, Any]:
        """Send a command without writing cmd history or waiting for an ACK.

        Mute is a device-owned state: the cloud only forwards ``mute`` /
        ``unmute`` and reflects whatever the device reports back via ``mute``
        events.
        """
        self._transient_cmd_seq = (self._transient_cmd_seq + 1) % 1_000_000_000
        cmd_id = 0x40000000 + self._transient_cmd_seq
        item = {
            "cmd_id": cmd_id,
            "device_id": session.device_id,
            "op": op,
            "params": dict(params),
            "operator": operator,
            "status": "sent" if online else "offline",
            "rtt_ms": None,
            "sent_at_ms": now if online else None,
            "acked_at_ms": None,
            "message": "已下发（不记录）" if online else "device offline",
        }
        if not online:
            return item
        try:
            await session.conn.send_json(
                protocol.CMD,
                {"cmd_id": cmd_id, "op": op, "params": params},
            )
        except Exception as exc:
            item["status"] = "failed"
            item["message"] = f"发送失败: {exc}"
        return item

    def _start_cmd_timeout(self, session: DeviceSession, cmd_id: int) -> None:
        async def waiter() -> None:
            try:
                await asyncio.sleep(self.settings.cmd_timeout_s)
            except asyncio.CancelledError:
                return
            entry = session.pending_cmds.pop(cmd_id, None)
            self._cmd_tasks.pop((session.device_id, cmd_id), None)
            if entry is None:
                return
            try:
                await asyncio.to_thread(
                    self.store.update_cmd,
                    cmd_id,
                    status="timeout",
                    message="命令响应超时",
                )
                row = await asyncio.to_thread(self.store.get_cmd, cmd_id)
            except Exception:  # pragma: no cover
                logger.exception("failed to mark cmd %s timeout", cmd_id)
                return
            if row is not None:
                self._broadcast_cmd_update(session, cmd_to_item(row))

        task = asyncio.create_task(waiter())
        self._cmd_tasks[(session.device_id, cmd_id)] = task

    async def handle_cmd_ack(
        self, session: DeviceSession, payload: dict[str, Any]
    ) -> None:
        try:
            cmd_id = int(payload.get("cmd_id") or 0)
        except (TypeError, ValueError):
            return
        if cmd_id <= 0:
            return
        entry = session.pending_cmds.pop(cmd_id, None)
        task = self._cmd_tasks.pop((session.device_id, cmd_id), None)
        if task is not None:
            task.cancel()
        now = self.now_ms()
        rtt: int | None = None
        if entry is not None:
            rtt = max(0, int((time.monotonic() - float(entry["sent_mono"])) * 1000))
        ok = bool(payload.get("ok"))
        status = "acked" if ok else "failed"
        cfg_ver = _safe_number(payload.get("cfg_ver"), int)
        saved = payload.get("saved_eeprom")
        saved_int = None if saved is None else (1 if saved else 0)
        message = str(payload.get("message") or ("applied" if ok else "failed"))[:255]
        try:
            await asyncio.to_thread(
                self.store.update_cmd,
                cmd_id,
                status=status,
                rtt_ms=rtt,
                acked_at_ms=now,
                message=message,
                cfg_ver=cfg_ver,
                saved_eeprom=saved_int,
            )
            row = await asyncio.to_thread(self.store.get_cmd, cmd_id)
        except Exception:  # pragma: no cover
            logger.exception("failed to persist cmd ack %s", cmd_id)
            row = None
        if rtt is not None:
            session.link["delay_ms"] = rtt
        if entry is not None and entry.get("op") == "set_cfg" and ok:
            reported = dict(entry.get("params") or session.desired_config or {})
            if cfg_ver is not None:
                reported["cfg_ver"] = cfg_ver
            session.reported_config = reported
            try:
                await asyncio.to_thread(
                    self.store.update_reported_config, session.device_id, reported
                )
            except Exception:  # pragma: no cover
                logger.exception("failed to persist reported config")
            self._broadcast_config_shadow(session)
        if row is not None:
            self._broadcast_cmd_update(session, cmd_to_item(row))

    # ------------------------------------------------------------------ #
    # REST-driven actions
    # ------------------------------------------------------------------ #
    async def ack_event(
        self, event_id: int, ack_by: str, note: str | None
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        row = await asyncio.to_thread(self.store.get_event, int(event_id))
        if row is None:
            return None, None
        now = self.now_ms()
        row = await asyncio.to_thread(
            self.store.ack_event, int(event_id), ack_by, note, now
        )
        if row is None:  # pragma: no cover - defensive
            return None, None
        session = self.sessions.get(str(row.get("device_id")))
        if session is not None and int(event_id) in session.active_events:
            session.active_events[int(event_id)] = row
        if session is not None:
            self._broadcast_event(session, "acked", row)
            self._broadcast_telemetry(session)
        cmd_item = None
        if (
            row.get("kind") == "sos"
            and row.get("state") == "on"
            and row.get("t_end_ms") is None
            and session is not None
        ):
            cmd_item = await self.send_command(
                session.device_id,
                "sos_ack",
                {"ack_by": ack_by, "note": note or "医护已响应"},
                operator=ack_by,
                message="sos acknowledge",
            )
        return row, cmd_item

    async def update_config(
        self, device_id: str, patch: dict[str, Any], operator: str
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        session = self.sessions[device_id]
        current = dict(session.desired_config or default_config())
        reported_ver = int((session.reported_config or {}).get("cfg_ver") or 0)
        base_ver = max(int(current.get("cfg_ver") or 1), reported_ver)
        merged = dict(current)
        for key, value in patch.items():
            if key in merged and value is not None:
                merged[key] = value
        merged["cfg_ver"] = base_ver + 1
        session.desired_config = merged
        await asyncio.to_thread(self.store.update_desired_config, device_id, merged)
        self._broadcast_config_shadow(session)
        cmd_item: dict[str, Any] | None = None
        if session.online and session.conn is not None:
            cmd_item = await self.send_command(
                device_id,
                "set_cfg",
                dict(merged),
                operator=operator,
                message="config update",
            )
        return session.config_shadow(), cmd_item

    async def update_device_names(
        self, device_id: str, bed_name: str | None, patient_note: str | None
    ) -> dict[str, Any]:
        await asyncio.to_thread(
            self.store.set_device_names, device_id, bed_name, patient_note
        )
        session = self.sessions[device_id]
        if bed_name is not None:
            session.bed_name = bed_name
        if patient_note is not None:
            session.patient_note = patient_note
        self._broadcast_telemetry(session)
        return self.build_snapshot(session)

    # ------------------------------------------------------------------ #
    # heartbeat / offline detection
    # ------------------------------------------------------------------ #
    async def heartbeat_tick(self) -> None:
        now = self.now_ms()
        offline_after_ms = int(self.settings.offline_after_s * 1000)
        for session in list(self.sessions.values()):
            with contextlib.suppress(Exception):
                await session.flush_live_blocks()
            with contextlib.suppress(Exception):
                await session.finalize_ready_captures()
            with contextlib.suppress(Exception):
                await session.ensure_pending_waves()
            with contextlib.suppress(Exception):
                session.abandon_unrecoverable_waves(now=now)
            with contextlib.suppress(Exception):
                await session.evaluator.evaluate(now)
            if (
                session.online
                and session.conn is not None
                and session.last_frame_ms
                and now - session.last_frame_ms > offline_after_ms
            ):
                conn = session.conn
                session.conn = None
                session.online = False
                logger.warning("device %s timed out (offline)", session.device_id)
                if conn is not None:
                    with contextlib.suppress(Exception):
                        await conn.close(reason="heartbeat timeout")
                self._broadcast_telemetry(session)
            if session.online:
                if now - session.last_telemetry_broadcast_ms >= int(
                    self.settings.heartbeat_interval_s * 1000
                ):
                    self._broadcast_telemetry(session)
                if now - session.last_touch_ms >= int(
                    self.settings.touch_interval_s * 1000
                ):
                    session.last_touch_ms = now
                    with contextlib.suppress(Exception):
                        await asyncio.to_thread(
                            self.store.touch_device,
                            session.device_id,
                            now,
                        )
        prune_interval_ms = int(self.settings.wave_prune_interval_s * 1000)
        if now - self._last_prune_ms >= prune_interval_ms:
            self._last_prune_ms = now
            try:
                # Keep live blocks per-device: only a device that still has an
                # active pending wave (a capture or a retry) needs its seam
                # history; everyone else is pruned normally.
                for session in list(self.sessions.values()):
                    if not session.online:
                        continue
                    if session.pending_wave_events or session.captures:
                        continue
                    await asyncio.to_thread(
                        self.store.prune_ecg_blocks,
                        now - int(self.settings.wave_live_retention_s * 1000),
                        source="live",
                        device_id=session.device_id,
                    )
                await asyncio.to_thread(
                    self.store.prune_ecg_blocks,
                    now - int(self.settings.wave_block_retention_s * 1000),
                    source="backfill",
                )
            except Exception:  # pragma: no cover - retention must not stop heartbeats
                logger.exception("failed to prune ECG blocks")
        self.broadcaster.publish_ward(
            {"type": "ward_telemetry", "devices": self.snapshots()}
        )

    async def shutdown(self) -> None:
        for pairing in list(self.pairings.values()):
            self._fail_pairing(
                pairing, PairingError(409, "服务正在关闭，配对配置未确认")
            )
        self.pairings.clear()
        for task in list(self._cmd_tasks.values()):
            task.cancel()
        self._cmd_tasks.clear()
        for task in list(self._background):
            task.cancel()
        if self._background:
            await asyncio.gather(*self._background, return_exceptions=True)
        self._background.clear()
        for session in list(self.sessions.values()):
            with contextlib.suppress(Exception):
                await session.flush_live_blocks(force=True)
            with contextlib.suppress(Exception):
                await session.finalize_ready_captures(force=True)
            session.pending_cmds.clear()

    # ------------------------------------------------------------------ #
    # broadcast helpers
    # ------------------------------------------------------------------ #
    def broadcast_event(
        self, session: DeviceSession, action: str, row: dict[str, Any]
    ) -> None:
        """Public alias used by the rule engine."""
        self._broadcast_event(session, action, row)

    def _broadcast_telemetry(self, session: DeviceSession) -> None:
        session.last_telemetry_broadcast_ms = self.now_ms()
        self.broadcaster.publish_device(
            session.device_id,
            {"type": "telemetry", "device": self.build_snapshot(session)},
        )

    def _broadcast_event(
        self, session: DeviceSession, action: str, row: dict[str, Any]
    ) -> None:
        item = event_to_item(row, self.now_ms())
        self.broadcaster.publish_device(
            session.device_id, {"type": "event", "action": action, "event": item}
        )
        self.broadcaster.publish_ward(
            {"type": "ward_event", "action": action, "event": item}
        )

    def _broadcast_cmd_update(
        self, session: DeviceSession, cmd: dict[str, Any]
    ) -> None:
        self.broadcaster.publish_device(
            session.device_id, {"type": "cmd_update", "cmd": cmd}
        )

    def _broadcast_config_shadow(self, session: DeviceSession) -> None:
        self.broadcaster.publish_device(
            session.device_id,
            {
                "type": "config_shadow",
                "device_id": session.device_id,
                "config_shadow": session.config_shadow(),
            },
        )

    def _broadcast_backfill_progress(
        self, session: DeviceSession, *, done: bool
    ) -> None:
        state = session.backfill
        self.broadcaster.publish_device(
            session.device_id,
            {
                "type": "backfill_progress",
                "device_id": session.device_id,
                "syncing": bool(state.syncing and not done),
                "synced_blocks": int(state.synced),
                "pending_blocks": int(state.pending),
                "total_blocks": int(state.total),
                "sync_pct": round(float(state.sync_pct), 1),
                "filled_from_ms": state.filled_from_ms,
                "filled_to_ms": state.filled_to_ms,
                "done": bool(done),
            },
        )


def _safe_number(value: Any, caster: Callable[[Any], Any]) -> Any:
    if value is None or isinstance(value, bool):
        return None
    try:
        return caster(value)
    except (TypeError, ValueError):
        return None
