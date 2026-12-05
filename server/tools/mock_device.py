#!/usr/bin/env python3
"""ECG-IoT all-in-one mock device (Python standard library only).

Implements the PROTOCOL.md v1 binary framing independently and simulates the
STM32F429 edge behaviour: P-QRS-T synthesis, 50 Hz notch, motion artefacts,
falls with a 25 Hz acceleration envelope, SOS, WiFi/4G switching and SDRAM
backfill after ``offline_sdram``.

Examples
--------
    python tools/mock_device.py -i
    python tools/mock_device.py --multi 4
    python tools/mock_device.py --demo --duration 18
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import math
import random
import struct
import sys
import threading
import time
from typing import Any, Iterable

MAGIC = b"\xaa\x55"
VERSION = 1
HEADER_SIZE = 15
CRC_SIZE = 2
MAX_PAYLOAD = 4096

HELLO = 0x01
HELLO_ACK = 0x81
PING = 0x02
PONG = 0x82
ECG_LIVE = 0x10
ECG_BACKFILL = 0x11
BACKFILL_ACK = 0x91
TELEMETRY = 0x12
EVENT = 0x13
CMD = 0x83
CMD_ACK = 0x03

TYPE_NAMES = {
    HELLO: "HELLO",
    HELLO_ACK: "HELLO_ACK",
    PING: "PING",
    PONG: "PONG",
    ECG_LIVE: "ECG_LIVE",
    ECG_BACKFILL: "ECG_BACKFILL",
    BACKFILL_ACK: "BACKFILL_ACK",
    TELEMETRY: "TELEMETRY",
    EVENT: "EVENT",
    CMD: "CMD",
    CMD_ACK: "CMD_ACK",
}
VALID_TYPES = frozenset(TYPE_NAMES)
HEADER_STRUCT = struct.Struct("<2sBBBHII")
LIVE_STRUCT = struct.Struct("<I4B3H")
BACKFILL_STRUCT = struct.Struct("<IIII4B3H")

CAPABILITIES = ["ecg", "imu", "env", "sos", "sdram", "wifi", "4g", "cmd", "eeprom"]

DEFAULT_CONFIG = {
    "cfg_ver": 1,
    "thr_low": 50,
    "thr_high": 120,
    "notch_50hz": True,
    "fs": 250,
    "fall_sens": "medium",
    "temp_high": 32.0,
    "temp_low": 14.0,
    "humi_high": 80.0,
    "net_policy": "auto",
}


# ---------------------------------------------------------------------------
# wire helpers (kept dependency-free and independent from the server package)
# ---------------------------------------------------------------------------
def _build_crc_table() -> tuple[int, ...]:
    table = []
    for value in range(256):
        crc = value << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
        table.append(crc)
    return tuple(table)


_CRC_TABLE = _build_crc_table()


def crc16_ccitt_false(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc = ((crc << 8) & 0xFFFF) ^ _CRC_TABLE[((crc >> 8) ^ byte) & 0xFF]
    return crc


def build_frame(
    frame_type: int, payload: bytes = b"", *, seq: int, tick_ms: int, flags: int
) -> bytes:
    header = HEADER_STRUCT.pack(
        MAGIC,
        VERSION,
        frame_type & 0xFF,
        flags & 0xFF,
        len(payload),
        seq & 0xFFFFFFFF,
        tick_ms & 0xFFFFFFFF,
    )
    body = header + payload
    return body + struct.pack("<H", crc16_ccitt_false(body))


def json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class FrameParser:
    def __init__(self) -> None:
        self.buf = bytearray()

    def feed(self, data: bytes) -> list[tuple[int, int, int, int, bytes]]:
        self.buf.extend(data)
        out = []
        while self.buf:
            idx = self.buf.find(MAGIC)
            if idx < 0:
                keep = 1 if self.buf[-1] == 0xAA else 0
                del self.buf[: len(self.buf) - keep]
                break
            if idx:
                del self.buf[:idx]
            if len(self.buf) < HEADER_SIZE:
                break
            _magic, ver, ftype, flags, length, seq, tick = HEADER_STRUCT.unpack_from(
                self.buf, 0
            )
            if ver != VERSION or ftype not in VALID_TYPES or length > MAX_PAYLOAD:
                del self.buf[0]
                continue
            total = HEADER_SIZE + length + CRC_SIZE
            if len(self.buf) < total:
                break
            body = bytes(self.buf[: HEADER_SIZE + length])
            (expected,) = struct.unpack_from("<H", self.buf, HEADER_SIZE + length)
            if crc16_ccitt_false(body) != expected:
                del self.buf[0]
                continue
            payload = bytes(self.buf[HEADER_SIZE : HEADER_SIZE + length])
            del self.buf[:total]
            out.append((ftype, flags, seq, tick, payload))
        return out


# ---------------------------------------------------------------------------
# ECG synthesis
# ---------------------------------------------------------------------------
class EcgSynthesizer:
    """A reasonably realistic P-QRS-T generator with edge modes."""

    def __init__(self, fs: int = 250, n: int = 50, seed: int | None = None) -> None:
        self.fs = fs
        self.n = n
        self.rng = random.Random(seed)
        self.mode = "normal"
        self.notch = True
        self.dac = False

        self.block_seq = 0
        self.sample_index = 0
        self.beat_count = 0
        self.phase = 0.0
        self.rr_s = 60.0 / 72.0
        self.rr_ms = int(self.rr_s * 1000)
        self.hr = 72
        self._motion_until = 0.0
        self._next_rr()

    # ------------------------------------------------------------------ #
    def _target_hr(self) -> float:
        if self.mode == "tachy":
            return 136.0 + self.rng.uniform(-2.0, 2.0)
        if self.mode == "brady":
            return 46.0 + self.rng.uniform(-1.5, 1.5)
        if self.mode == "arrhythmia":
            return 78.0 + self.rng.uniform(-4.0, 4.0)
        return 72.0 + math.sin(time.monotonic() / 37.0) * 2.5

    def _next_rr(self) -> None:
        if self.mode == "arrhythmia":
            # Irregular R-R: most beats near 0.8 s with occasional premature ones.
            if self.rng.random() < 0.28:
                rr = self.rng.uniform(0.48, 0.66)
            else:
                rr = self.rng.uniform(0.82, 1.02)
        else:
            rr = 60.0 / max(20.0, self._target_hr())
        self.rr_s = rr
        self.hr = int(round(60.0 / rr))

    def set_mode(self, mode: str) -> None:
        if mode not in ("normal", "tachy", "brady", "arrhythmia", "leadoff"):
            raise ValueError(mode)
        self.mode = mode
        self._next_rr()
        if mode == "leadoff":
            self.hr = 0
        elif mode == "tachy":
            self.hr = 136
        elif mode == "brady":
            self.hr = 46
        elif mode == "arrhythmia":
            self.hr = 78
        else:
            self.hr = 72

    def set_notch(self, enabled: bool) -> None:
        self.notch = bool(enabled)

    def set_dac(self, enabled: bool) -> None:
        self.dac = bool(enabled)

    def start_motion(self, duration_s: float = 8.0) -> None:
        self._motion_until = time.monotonic() + max(0.5, duration_s)

    def motion_active(self) -> bool:
        return time.monotonic() < self._motion_until

    # ------------------------------------------------------------------ #
    def _ecg_sample(self, t_global: float, t_cycle: float, rr: float) -> float:
        value = 0.0
        # P wave
        value += 110 * math.exp(-(((t_cycle - 0.12 * rr) / 0.028) ** 2))
        # Q
        value -= 95 * math.exp(-(((t_cycle - 0.175 * rr) / 0.010) ** 2))
        # R
        value += 950 * math.exp(-(((t_cycle - 0.20 * rr) / 0.0085) ** 2))
        # S
        value -= 230 * math.exp(-(((t_cycle - 0.235 * rr) / 0.014) ** 2))
        # T
        value += 235 * math.exp(-(((t_cycle - 0.46 * rr) / 0.062) ** 2))
        # baseline wander + respiration
        value += 16 * math.sin(2 * math.pi * 0.25 * t_global)
        value += 7 * math.sin(2 * math.pi * 0.05 * t_global)
        return value

    # ------------------------------------------------------------------ #
    def next_block(self) -> dict[str, Any]:
        samples: list[int] = []
        motion = self.motion_active()
        dt = 1.0 / self.fs
        for _ in range(self.n):
            t_global = self.sample_index / self.fs
            self.sample_index += 1
            if self.mode == "leadoff":
                value = self.rng.gauss(0, 13.0)
                if not self.notch:
                    value += 120 * math.sin(2 * math.pi * 50 * t_global)
                samples.append(int(max(0, min(4095, 2048 + value))))
                continue
            cycle_t = self.phase * self.rr_s
            if self.dac:
                value = 1000 * math.sin(2 * math.pi * 1.1 * t_global)
            else:
                value = self._ecg_sample(t_global, cycle_t, self.rr_s)
            # 50 Hz mains interference is only visible when the notch is OFF.
            if not self.notch:
                value += 135 * math.sin(2 * math.pi * 50 * t_global) + self.rng.gauss(0, 8)
            else:
                value += self.rng.gauss(0, 3.5)
            if motion:
                value += (
                    260 * math.sin(2 * math.pi * 0.85 * t_global)
                    + self.rng.uniform(-110, 110)
                )
            samples.append(int(max(0, min(4095, 2048 + value))))
            self.phase += dt / self.rr_s
            if self.phase >= 1.0:
                self.phase -= 1.0
                self.beat_count = (self.beat_count + 1) & 0xFFFF
                self.rr_ms = int(round(self.rr_s * 1000))
                self._next_rr()

        flags = 0
        if self.notch:
            flags |= 0x04
        if self.dac:
            flags |= 0x08
        if motion:
            flags |= 0x10
        if self.mode == "leadoff":
            flags |= 0x01
        rhythm = {
            "normal": 1,
            "tachy": 2,
            "brady": 3,
            "arrhythmia": 4,
            "leadoff": 5,
        }[self.mode]
        sqi = {
            "normal": 96,
            "tachy": 93,
            "brady": 90,
            "arrhythmia": 84,
            "leadoff": 5,
        }[self.mode]
        if motion:
            sqi = min(sqi, 45)
        if not self.notch:
            sqi = min(sqi, 88)
        hr = 0 if self.mode == "leadoff" else self.hr
        block = {
            "block_seq": self.block_seq,
            "hr": hr,
            "rhythm_code": rhythm,
            "sqi": sqi,
            "ecg_flags": flags,
            "rr_ms": 0 if self.mode == "leadoff" else self.rr_ms,
            "beat_count": self.beat_count,
            "samples": samples,
        }
        self.block_seq = (self.block_seq + 1) & 0xFFFFFFFF
        return block


# ---------------------------------------------------------------------------
# Mock device
# ---------------------------------------------------------------------------
class MockDevice:
    def __init__(
        self,
        device_id: str = "ecg-01",
        token: str = "ecg-dev-token-1",
        host: str = "127.0.0.1",
        port: int = 9000,
        *,
        fs: int = 250,
        n: int = 50,
        fw: str = "2.0.0",
        profile: str = "normal",
        net: str = "wifi",
        env_temp: float = 24.6,
        env_humi: float = 52.3,
        seed: int | None = None,
    ) -> None:
        self.device_id = device_id
        self.token = token
        self.host = host
        self.port = port
        self.fs = fs
        self.n = n
        self.fw = fw
        self.net = net
        self.boot_id = f"boot-{random.SystemRandom().getrandbits(32):08x}"
        self.boot_mono = time.monotonic()
        self.seq = 0
        self.uptime_s = 0

        self.synth = EcgSynthesizer(fs=fs, n=n, seed=seed)
        try:
            self.synth.set_mode(profile)
        except ValueError:
            self.synth.set_mode("normal")
        self.config = dict(DEFAULT_CONFIG)
        self.cfg_ver = int(self.config["cfg_ver"])
        self.net_policy = self.config["net_policy"]

        self.reader: asyncio.StreamReader | None = None
        self.writer: asyncio.StreamWriter | None = None
        self.parser = FrameParser()
        self.connected = False
        self.ready = False
        self.hello_ack = asyncio.Event()
        self.read_task: asyncio.Task | None = None
        self.live_task: asyncio.Task | None = None
        self.telemetry_task: asyncio.Task | None = None
        self.ping_task: asyncio.Task | None = None
        self.backfill_task: asyncio.Task | None = None
        self.reconnect_task: asyncio.Task | None = None
        self.demo_task: asyncio.Task | None = None
        self.command_task: asyncio.Task | None = None
        self.stop_event = asyncio.Event()
        self._send_lock = asyncio.Lock()
        self._reconnect_lock = asyncio.Lock()
        self._switching = False
        self.simulated_offline = False
        self._manual_connecting = False

        self.server_cfg_ver: int | None = None
        self.last_rtt_ms: int | None = None
        self.last_pong_seq: int | None = None

        self.sdram_buffer: list[dict[str, Any]] = []
        self.backfill_batch = 0
        self._backfill_waiters: dict[int, asyncio.Event] = {}
        self._backfill_last_report = -1

        self.sos_active = False
        self.posture = "supine" if profile == "brady" else "sitting"
        self.tilt_deg = 8 if profile == "brady" else 12
        self.steps = 1420 + (abs(hash(device_id)) % 900)
        self.env_base = {
            "temp_c": env_temp,
            "humi_pct": env_humi,
            "press_hpa": 1013.2,
            "lux": 320,
        }
        self.env_hot = False
        self.mute_until = 0.0
        self.env_event_active = False
        self.event_counter = 0
        self.active_event_uids: dict[str, str] = {}
        self.pending_link_event: dict[str, Any] | None = None
        self._status_last = 0.0
        self._interactive = False
        self._input_queue: asyncio.Queue[str] = asyncio.Queue()
        self._stdin_started = False

    # ------------------------------------------------------------------ #
    # low level transport
    # ------------------------------------------------------------------ #
    def tick_ms(self) -> int:
        return int((time.monotonic() - self.boot_mono) * 1000) & 0xFFFFFFFF

    def uptime(self) -> int:
        return int(time.monotonic() - self.boot_mono)

    def _flags(self) -> int:
        return 1 if self.net == "wifi" else 0

    async def _send_bytes(self, data: bytes) -> None:
        if not self.connected or self.writer is None or self.writer.is_closing():
            raise ConnectionError("not connected")
        async with self._send_lock:
            assert self.writer is not None
            self.writer.write(data)
            await self.writer.drain()

    async def _send_frame(self, frame_type: int, payload: bytes = b"") -> None:
        seq = self.seq
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        frame = build_frame(
            frame_type,
            payload,
            seq=seq,
            tick_ms=self.tick_ms(),
            flags=self._flags(),
        )
        await self._send_bytes(frame)

    async def _send_json(self, frame_type: int, obj: dict[str, Any]) -> None:
        await self._send_frame(frame_type, json_bytes(obj))

    # ------------------------------------------------------------------ #
    # connection lifecycle
    # ------------------------------------------------------------------ #
    async def _hello_payload(self) -> dict[str, Any]:
        return {
            "id": self.device_id,
            "token": self.token,
            "boot_id": self.boot_id,
            "net": self.net,
            "fs": self.fs,
            "n": self.n,
            "fw": self.fw,
            "cfg_ver": self.cfg_ver,
            "sdram_pending_blocks": len(self.sdram_buffer),
            "cap": CAPABILITIES,
        }

    async def _open_and_hello(self) -> None:
        self._manual_connecting = True
        try:
            reader, writer = await asyncio.wait_for(
                asyncio.open_connection(self.host, self.port), timeout=5.0
            )
            self.reader = reader
            self.writer = writer
            self.connected = True
            self.ready = False
            self.parser = FrameParser()
            self.hello_ack.clear()
            self.read_task = asyncio.create_task(self._read_loop(reader, writer))
            await self._send_json(HELLO, await self._hello_payload())
            await asyncio.wait_for(self.hello_ack.wait(), timeout=5.0)
            self.ready = True
        except Exception:
            await self._drop_connection()
            raise
        finally:
            self._manual_connecting = False

    async def _drop_connection(self) -> None:
        self.ready = False
        self.connected = False
        task = self.read_task
        self.read_task = None
        writer = self.writer
        self.writer = None
        self.reader = None
        if writer is not None:
            with contextlib.suppress(Exception):
                writer.close()
                await asyncio.wait_for(writer.wait_closed(), timeout=1.0)
        if task is not None and task is not asyncio.current_task():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    async def _read_loop(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            while True:
                data = await reader.read(4096)
                if not data:
                    break
                for frame in self.parser.feed(data):
                    with contextlib.suppress(Exception):
                        await self._handle_server_frame(frame)
        except (ConnectionError, OSError):
            pass
        except asyncio.CancelledError:
            raise
        finally:
            if self.writer is writer:
                self.connected = False
                self.ready = False
                self.writer = None
                self.reader = None
                with contextlib.suppress(Exception):
                    writer.close()
                if (
                    not self.stop_event.is_set()
                    and not self.simulated_offline
                    and not self._switching
                    and not self._manual_connecting
                ):
                    self._schedule_reconnect()

    def _schedule_reconnect(self) -> None:
        if self.stop_event.is_set() or self.simulated_offline or self._switching:
            return
        if self.reconnect_task is not None and not self.reconnect_task.done():
            return
        self.reconnect_task = asyncio.create_task(self._auto_reconnect())

    async def _auto_reconnect(self) -> None:
        while not self.stop_event.is_set() and not self.connected:
            if self.simulated_offline or self._switching:
                return
            try:
                await self._open_and_hello()
                print(f"[{self.device_id}] auto-reconnected")
                return
            except Exception:
                await asyncio.sleep(2.0)

    async def reconnect(self) -> None:
        async with self._reconnect_lock:
            if self.ready:
                return
            while not self.stop_event.is_set():
                try:
                    await self._open_and_hello()
                    print(f"[{self.device_id}] connected net={self.net} boot={self.boot_id}")
                    return
                except Exception as exc:
                    print(f"[{self.device_id}] connect failed: {exc}; retrying in 2s")
                    await asyncio.sleep(2.0)

    # ------------------------------------------------------------------ #
    # server frame handling
    # ------------------------------------------------------------------ #
    async def _handle_server_frame(
        self, frame: tuple[int, int, int, int, bytes]
    ) -> None:
        ftype, _flags, _seq, tick, payload = frame
        if ftype == PONG:
            if payload:
                return
            self.last_pong_seq = _seq
            self.last_rtt_ms = (self.tick_ms() - tick) & 0xFFFFFFFF
            return
        if ftype == HELLO_ACK:
            data = json.loads(payload.decode("utf-8"))
            if not data.get("ok", True):
                print(f"[{self.device_id}] HELLO rejected")
                await self._drop_connection()
                return
            self.server_cfg_ver = data.get("cfg_ver")
            self.ready = True
            self.hello_ack.set()
            if self.pending_link_event is not None:
                await self._send_pending_link_event()
            # SDRAM backfill is kicked off by the live loop only after the first
            # real-time frame, so live traffic always gets priority (PROTOCOL §4.3).
            return
        if ftype == BACKFILL_ACK:
            data = json.loads(payload.decode("utf-8"))
            batch_id = int(data.get("batch_id") or 0)
            waiter = self._backfill_waiters.get(batch_id)
            if waiter is not None:
                waiter.set()
            return
        if ftype == CMD:
            data = json.loads(payload.decode("utf-8"))
            await self._handle_cmd(data)
            return

    async def _handle_cmd(self, data: dict[str, Any]) -> None:
        cmd_id = int(data.get("cmd_id") or 0)
        op = str(data.get("op") or "")
        params = data.get("params") if isinstance(data.get("params"), dict) else {}
        ok = True
        saved = False
        message = "applied"
        if op == "set_cfg":
            for key, value in (params or {}).items():
                if key in DEFAULT_CONFIG:
                    self.config[key] = value
            try:
                self.cfg_ver = int(params.get("cfg_ver") or self.cfg_ver)
            except (TypeError, ValueError):
                pass
            self.config["cfg_ver"] = self.cfg_ver
            self.synth.set_notch(bool(self.config.get("notch_50hz", True)))
            self.net_policy = str(self.config.get("net_policy") or self.net_policy)
            saved = True
            message = "applied"
            print(f"[{self.device_id}] CMD set_cfg cfg_ver={self.cfg_ver} eeprom=ok")
        elif op == "sos_ack":
            if self.sos_active:
                await self.stop_event_kind("sos")
                self.sos_active = False
            message = "sos cleared"
            print(f"[{self.device_id}] SOS acknowledged by {params.get('ack_by')}")
        elif op == "beep":
            message = f"beep {params.get('pattern', 'short')}"
            print(f"[{self.device_id}] beep pattern={params.get('pattern')} "
                  f"tts={params.get('tts')}")
        elif op == "mute":
            with contextlib.suppress(TypeError, ValueError):
                self.mute_until = time.monotonic() + float(params.get("duration_s", 60))
            message = "muted"
        elif op == "set_dac":
            self.synth.set_dac(bool(params.get("enabled")))
            message = f"dac={'on' if self.synth.dac else 'off'}"
        elif op == "set_net":
            self.net_policy = str(params.get("policy") or "auto")
            message = f"net_policy={self.net_policy}"
        else:
            ok = False
            message = "unsupported op"
        ack = {
            "cmd_id": cmd_id,
            "ok": ok,
            "cfg_ver": self.cfg_ver,
            "saved_eeprom": saved,
            "message": message,
        }
        with contextlib.suppress(ConnectionError, OSError):
            await self._send_json(CMD_ACK, ack)

    async def _send_pending_link_event(self) -> None:
        pending = self.pending_link_event
        if pending is None:
            return
        self.pending_link_event = None
        switch_ms = int((time.monotonic() - pending.get("start_mono", time.monotonic())) * 1000)
        meta = {
            "from": pending.get("from"),
            "to": pending.get("to"),
            "reason": pending.get("reason", "manual"),
            "switch_ms": switch_ms,
        }
        with contextlib.suppress(ConnectionError, OSError):
            await self.send_instant_event(
                "net_switch", "info", "双网链路切换完成", meta
            )

    # ------------------------------------------------------------------ #
    # periodic outbound loops
    # ------------------------------------------------------------------ #
    async def _live_loop(self) -> None:
        interval = self.n / float(self.fs)
        next_at = time.monotonic()
        while not self.stop_event.is_set():
            block = self.synth.next_block()
            flags = int(block["ecg_flags"])
            if self.sos_active:
                flags |= 0x20 | 0x02
            if self.sdram_buffer:
                flags |= 0x40
            if self.mute_until > time.monotonic():
                flags &= ~0x02
            block_flags = flags
            if not self.ready or not self.connected:
                self.sdram_buffer.append(
                    {
                        "block": dict(block, ecg_flags=block_flags),
                        "tick": self.tick_ms(),
                    }
                )
            else:
                payload = build_live_payload(block, block_flags)
                try:
                    await self._send_frame(ECG_LIVE, payload)
                    if self.sdram_buffer:
                        self._ensure_backfill()
                except (ConnectionError, OSError):
                    self.sdram_buffer.append(
                        {
                            "block": dict(block, ecg_flags=block_flags),
                            "tick": self.tick_ms(),
                        }
                    )
            next_at += interval
            await asyncio.sleep(max(0.0, next_at - time.monotonic()))

    async def _telemetry_loop(self) -> None:
        while not self.stop_event.is_set():
            if self.ready and self.connected:
                try:
                    await self._send_json(TELEMETRY, self.telemetry_payload())
                except (ConnectionError, OSError):
                    pass
                now = time.monotonic()
                if now - self._status_last >= 5.0:
                    self._status_last = now
                    print(
                        f"[{self.device_id}] net={self.net} hr={self.synth.hr} "
                        f"rhythm={self.synth.mode} pending={len(self.sdram_buffer)} "
                        f"rtt={self.last_rtt_ms}ms"
                    )
            await asyncio.sleep(1.0)

    async def _ping_loop(self) -> None:
        while not self.stop_event.is_set():
            if self.ready and self.connected:
                try:
                    await self._send_frame(PING, b"")
                except (ConnectionError, OSError):
                    pass
            await asyncio.sleep(2.0)

    # ------------------------------------------------------------------ #
    # telemetry / events
    # ------------------------------------------------------------------ #
    def telemetry_payload(self) -> dict[str, Any]:
        t = self.uptime()
        temp = self.env_base["temp_c"] + 0.7 * math.sin(t / 130.0)
        humi = self.env_base["humi_pct"] + 1.8 * math.sin(t / 210.0)
        press = self.env_base["press_hpa"] + 0.6 * math.sin(t / 600.0)
        lux = 120 + int(220 * (0.5 + 0.5 * math.sin(t / 900.0)))
        if self.env_hot:
            temp = 34.2 + 0.2 * math.sin(t / 30.0)
            humi = min(92.0, 62.0 + 12 * math.sin(t / 50.0))
        heat_index = round(temp + 0.06 * humi, 1)
        if temp >= 32.0 or humi >= 80.0:
            env_level = "danger" if temp >= 34.0 else "warn"
        else:
            env_level = "comfort"
        motion = self.synth.motion_active()
        motion_score = 78 if motion else (6 if self.posture in ("supine", "sitting") else 24)
        rssi = -56 + int(2 * math.sin(t / 17.0)) if self.net == "wifi" else -71
        used_kb = 128 + len(self.sdram_buffer) * 2
        return {
            "posture": self.posture,
            "tilt_deg": self.tilt_deg,
            "motion_score": motion_score,
            "steps": self.steps + t // 20,
            "temp_c": round(temp, 1),
            "humi_pct": round(humi, 1),
            "press_hpa": round(press, 1),
            "press_trend": "stable",
            "lux": lux,
            "light_state": "day" if lux > 260 else ("dim" if lux > 90 else "night"),
            "env_level": env_level,
            "heat_index_c": heat_index,
            "net": self.net,
            "wifi_rssi": rssi,
            "csq": 24,
            "sdram_used_kb": used_kb,
            "sdram_total_kb": 32768,
            "sdram_pending_blocks": len(self.sdram_buffer),
            "cfg_ver": self.cfg_ver,
            "uptime_s": t,
        }

    def _next_event_uid(self) -> str:
        self.event_counter += 1
        return f"{self.boot_id}-{self.event_counter:04d}"

    async def send_instant_event(
        self,
        kind: str,
        severity: str,
        title: str,
        meta: dict[str, Any] | None = None,
        hr: int | None = None,
    ) -> None:
        if not self.ready:
            print(f"[{self.device_id}] event {kind} skipped (offline)")
            return
        payload = {
            "event_uid": self._next_event_uid(),
            "kind": kind,
            "severity": severity,
            "state": "on",
            "orig_tick_ms": self.tick_ms(),
            "hr": int(hr if hr is not None else self.synth.hr),
            "title": title,
            "meta": meta or {},
        }
        with contextlib.suppress(ConnectionError, OSError):
            await self._send_json(EVENT, payload)
        print(f"[{self.device_id}] EVENT {kind} ({severity})")

    async def start_event_kind(
        self,
        kind: str,
        severity: str,
        title: str,
        meta: dict[str, Any] | None = None,
        hr: int | None = None,
    ) -> str:
        if not self.ready:
            print(f"[{self.device_id}] event {kind} skipped (offline)")
            return ""
        uid = self._next_event_uid()
        self.active_event_uids[kind] = uid
        payload = {
            "event_uid": uid,
            "kind": kind,
            "severity": severity,
            "state": "on",
            "orig_tick_ms": self.tick_ms(),
            "hr": int(hr if hr is not None else self.synth.hr),
            "title": title,
            "meta": meta or {},
        }
        with contextlib.suppress(ConnectionError, OSError):
            await self._send_json(EVENT, payload)
        print(f"[{self.device_id}] EVENT {kind} on")
        return uid

    async def stop_event_kind(self, kind: str) -> None:
        uid = self.active_event_uids.pop(kind, None)
        if not uid or not self.ready:
            return
        payload = {
            "event_uid": uid,
            "kind": kind,
            "severity": "info",
            "state": "off",
            "orig_tick_ms": self.tick_ms(),
            "hr": int(self.synth.hr),
            "title": "事件解除",
            "meta": {},
        }
        with contextlib.suppress(ConnectionError, OSError):
            await self._send_json(EVENT, payload)
        print(f"[{self.device_id}] EVENT {kind} off")

    # ------------------------------------------------------------------ #
    # SDRAM offline buffering + backfill
    # ------------------------------------------------------------------ #
    async def offline_sdram(self, seconds: float) -> None:
        seconds = max(0.5, float(seconds))
        print(f"[{self.device_id}] simulated network loss for {seconds:.1f}s "
              f"(buffering to SDRAM)")
        self.simulated_offline = True
        await self._drop_connection()
        try:
            await asyncio.sleep(seconds)
        finally:
            self.simulated_offline = False
        if not self.stop_event.is_set():
            await self.reconnect()
            print(f"[{self.device_id}] reconnected with "
                  f"{len(self.sdram_buffer)} SDRAM blocks pending")

    def _ensure_backfill(self) -> None:
        if not self.sdram_buffer:
            return
        if self.backfill_task is not None and not self.backfill_task.done():
            return
        self.backfill_task = asyncio.create_task(self._backfill_loop())

    async def _backfill_loop(self) -> None:
        while (
            self.sdram_buffer
            and not self.stop_event.is_set()
            and self.ready
        ):
            entry = self.sdram_buffer[0]
            block = entry["block"]
            batch_id = self.backfill_batch + 1
            self.backfill_batch = batch_id
            waiter = asyncio.Event()
            self._backfill_waiters[batch_id] = waiter
            remain = len(self.sdram_buffer) - 1
            payload = build_backfill_payload(
                batch_id=batch_id,
                block=block,
                orig_tick_ms=int(entry["tick"]),
                remain_blocks=remain,
            )
            try:
                await self._send_frame(ECG_BACKFILL, payload)
            except (ConnectionError, OSError):
                self._backfill_waiters.pop(batch_id, None)
                await asyncio.sleep(0.5)
                continue
            try:
                await asyncio.wait_for(waiter.wait(), timeout=3.0)
            except asyncio.TimeoutError:
                print(f"[{self.device_id}] BACKFILL_ACK timeout batch={batch_id}, retry")
                self._backfill_waiters.pop(batch_id, None)
                continue
            self._backfill_waiters.pop(batch_id, None)
            if self.sdram_buffer and self.sdram_buffer[0] is entry:
                self.sdram_buffer.pop(0)
            if remain % 10 == 0 or remain == 0:
                print(f"[{self.device_id}] backfill batch={batch_id} "
                      f"remain={remain}")
        if not self.sdram_buffer:
            print(f"[{self.device_id}] SDRAM backfill complete")

    # ------------------------------------------------------------------ #
    # interactive actions
    # ------------------------------------------------------------------ #
    def _fall_envelope(self) -> list[float]:
        values: list[float] = []
        for index in range(100):  # 25 Hz × 4 s
            if index < 9:
                value = 1.0 + 0.03 * math.sin(index / 3.0)
            elif index == 9:
                value = 1.4
            elif index == 10:
                value = 2.6
            elif index == 11:
                value = 3.42
            elif index == 12:
                value = 1.85
            else:
                tau = index - 12
                value = 1.0 + 0.22 * math.exp(-tau / 9.0) * math.cos(tau / 2.2)
            values.append(round(value, 2))
        return values

    async def do_normal(self) -> None:
        self.synth.set_mode("normal")
        self.posture = "sitting"
        self.tilt_deg = 12
        self.env_hot = False
        await self.stop_event_kind("lead_off")
        print(f"[{self.device_id}] mode=normal")

    async def do_tachy(self) -> None:
        self.synth.set_mode("tachy")
        await self.stop_event_kind("lead_off")
        print(f"[{self.device_id}] mode=tachy hr~136")

    async def do_brady(self) -> None:
        self.synth.set_mode("brady")
        await self.stop_event_kind("lead_off")
        print(f"[{self.device_id}] mode=brady hr~46")

    async def do_arrhythmia(self) -> None:
        self.synth.set_mode("arrhythmia")
        await self.stop_event_kind("lead_off")
        print(f"[{self.device_id}] mode=arrhythmia")

    async def do_leadoff(self) -> None:
        self.synth.set_mode("leadoff")
        await self.start_event_kind(
            "lead_off", "warn", "导联脱落 / 无有效信号", {"sqi": 5}, hr=0
        )
        print(f"[{self.device_id}] mode=leadoff")

    async def do_motion(self) -> None:
        self.synth.start_motion(8.0)
        print(f"[{self.device_id}] motion artefact for 8s")

    async def do_fall(self) -> None:
        self.posture = "fallen"
        self.tilt_deg = 81
        self.synth.start_motion(2.5)
        envelope = self._fall_envelope()
        meta = {
            "impact_g": 3.42,
            "tilt_before_deg": 8,
            "tilt_after_deg": 81,
            "still_sec": 2.4,
            "confidence": 0.94,
            "acc_fs": 25,
            "acc_mag_g": envelope,
        }
        await self.start_event_kind(
            "fall", "critical", "端侧检测到跌倒冲击并静止", meta
        )

    async def do_sos(self) -> None:
        self.sos_active = True
        await self.start_event_kind(
            "sos", "critical", "患者长按 SOS 急呼", {"trigger": "key1_long"}
        )

    async def do_symptom(self) -> None:
        await self.send_instant_event(
            "symptom", "info", "患者短按 KEY2 标记不适",
            {"note": "患者标记胸闷/心悸"},
        )

    async def do_env_hot(self) -> None:
        self.env_hot = True
        await self.send_instant_event(
            "env_temp",
            "warn",
            "环境温度超限 / 热应激预警",
            {"temp_c": 34.2, "heat_index_c": 38.5},
        )
        print(f"[{self.device_id}] environment heated to ~34C")

    async def switch_net(self, target: str) -> None:
        if target not in ("wifi", "4g"):
            raise ValueError(target)
        if target == self.net:
            print(f"[{self.device_id}] already on {target}")
            return
        from_net = self.net
        print(f"[{self.device_id}] switching {from_net} -> {target}")
        self._switching = True
        self.pending_link_event = {
            "from": from_net,
            "to": target,
            "reason": "manual_switch",
            "start_mono": time.monotonic(),
        }
        await self._drop_connection()
        self.net = target
        try:
            await self.reconnect()
        finally:
            self._switching = False

    # ------------------------------------------------------------------ #
    # command loop
    # ------------------------------------------------------------------ #
    def _start_stdin_thread(self) -> None:
        if self._stdin_started:
            return
        self._stdin_started = True
        loop = asyncio.get_running_loop()

        def reader() -> None:
            try:
                for line in sys.stdin:
                    loop.call_soon_threadsafe(self._input_queue.put_nowait, line)
            except Exception:
                return

        threading.Thread(target=reader, daemon=True).start()
        print("interactive commands: normal tachy brady arrhythmia leadoff motion "
              "fall sos symptom env_hot wifi_to_4g 4g_to_wifi offline_sdram <s> q")

    async def _command_loop(self) -> None:
        self._start_stdin_thread()
        while not self.stop_event.is_set():
            line = await self._input_queue.get()
            parts = line.strip().split()
            if not parts:
                continue
            command = parts[0].lower()
            try:
                if command in ("q", "quit", "exit"):
                    self.request_stop()
                    return
                if command == "normal":
                    await self.do_normal()
                elif command == "tachy":
                    await self.do_tachy()
                elif command == "brady":
                    await self.do_brady()
                elif command == "arrhythmia":
                    await self.do_arrhythmia()
                elif command == "leadoff":
                    await self.do_leadoff()
                elif command == "motion":
                    await self.do_motion()
                elif command == "fall":
                    await self.do_fall()
                elif command == "sos":
                    await self.do_sos()
                elif command == "symptom":
                    await self.do_symptom()
                elif command == "env_hot":
                    await self.do_env_hot()
                elif command == "wifi_to_4g":
                    await self.switch_net("4g")
                elif command == "4g_to_wifi":
                    await self.switch_net("wifi")
                elif command == "offline_sdram":
                    seconds = float(parts[1]) if len(parts) > 1 else 5.0
                    await self.offline_sdram(seconds)
                elif command in ("help", "?"):
                    print("normal tachy brady arrhythmia leadoff motion fall sos "
                          "symptom env_hot wifi_to_4g 4g_to_wifi offline_sdram <s> q")
                elif command == "status":
                    print(json.dumps(self.telemetry_payload(), ensure_ascii=False))
                else:
                    print(f"unknown command: {command}")
            except (ValueError, IndexError) as exc:
                print(f"command error: {exc}")

    # ------------------------------------------------------------------ #
    async def _demo_sequence(self) -> None:
        try:
            await asyncio.sleep(1.2)
            await self.do_symptom()
            await asyncio.sleep(0.6)
            await self.do_fall()
            await asyncio.sleep(0.8)
            await self.do_sos()
            await asyncio.sleep(1.2)
            await self.offline_sdram(3.0)
            await asyncio.sleep(2.0)
            await self.switch_net("4g")
            await asyncio.sleep(1.5)
            await self.switch_net("wifi")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # pragma: no cover - demo resilience
            print(f"[{self.device_id}] demo error: {exc}")

    def request_stop(self) -> None:
        self.stop_event.set()

    async def _duration_guard(self, seconds: float) -> None:
        try:
            await asyncio.sleep(seconds)
        finally:
            self.request_stop()

    # ------------------------------------------------------------------ #
    async def run(
        self,
        *,
        duration: float | None = None,
        interactive: bool = False,
        demo: bool = False,
    ) -> None:
        self._interactive = interactive
        await self.reconnect()
        tasks = [
            asyncio.create_task(self._live_loop()),
            asyncio.create_task(self._telemetry_loop()),
            asyncio.create_task(self._ping_loop()),
        ]
        if interactive:
            tasks.append(asyncio.create_task(self._command_loop()))
        if demo:
            self.demo_task = asyncio.create_task(self._demo_sequence())
            tasks.append(self.demo_task)
        if duration is not None:
            tasks.append(asyncio.create_task(self._duration_guard(duration)))
        try:
            await self.stop_event.wait()
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if self.backfill_task is not None and not self.backfill_task.done():
                self.backfill_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await self.backfill_task
            if self.reconnect_task is not None and not self.reconnect_task.done():
                self.reconnect_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await self.reconnect_task
            await self._drop_connection()
            print(f"[{self.device_id}] stopped")


# ---------------------------------------------------------------------------
# payload encoders
# ---------------------------------------------------------------------------
def build_live_payload(block: dict[str, Any], flags: int) -> bytes:
    samples = [int(value) & 0xFFFF for value in block["samples"]]
    header = LIVE_STRUCT.pack(
        int(block["block_seq"]) & 0xFFFFFFFF,
        int(block["hr"]) & 0xFF,
        int(block["rhythm_code"]) & 0xFF,
        int(block["sqi"]) & 0xFF,
        flags & 0xFF,
        int(block["rr_ms"]) & 0xFFFF,
        int(block["beat_count"]) & 0xFFFF,
        len(samples),
    )
    return header + struct.pack(f"<{len(samples)}H", *samples)


def build_backfill_payload(
    *,
    batch_id: int,
    block: dict[str, Any],
    orig_tick_ms: int,
    remain_blocks: int,
) -> bytes:
    samples = [int(value) & 0xFFFF for value in block["samples"]]
    header = BACKFILL_STRUCT.pack(
        batch_id & 0xFFFFFFFF,
        int(block["block_seq"]) & 0xFFFFFFFF,
        orig_tick_ms & 0xFFFFFFFF,
        remain_blocks & 0xFFFFFFFF,
        int(block["hr"]) & 0xFF,
        int(block["rhythm_code"]) & 0xFF,
        int(block["sqi"]) & 0xFF,
        int(block["ecg_flags"]) & 0xFF,
        int(block["rr_ms"]) & 0xFFFF,
        int(block["beat_count"]) & 0xFFFF,
        len(samples),
    )
    return header + struct.pack(f"<{len(samples)}H", *samples)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def make_multi_devices(count: int, host: str, port: int, fw: str) -> list[MockDevice]:
    profiles = ["normal", "tachy", "brady", "arrhythmia"]
    envs = [
        (24.6, 52.3),
        (25.2, 55.0),
        (23.8, 48.5),
        (26.1, 58.2),
    ]
    devices = []
    for index in range(1, count + 1):
        profile = profiles[(index - 1) % len(profiles)]
        temperature, humidity = envs[(index - 1) % len(envs)]
        devices.append(
            MockDevice(
                device_id=f"ecg-{index:02d}",
                token=f"ecg-dev-token-{index}",
                host=host,
                port=port,
                fw=fw,
                profile=profile,
                env_temp=temperature,
                env_humi=humidity,
                seed=1000 + index,
            )
        )
    return devices


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="ECG-IoT STM32F429 mock device (PROTOCOL v1)"
    )
    parser.add_argument("--host", default="127.0.0.1", help="gateway host")
    parser.add_argument("--port", type=int, default=9000, help="gateway TCP port")
    parser.add_argument("--id", default="ecg-01", help="device id (single mode)")
    parser.add_argument("--token", default=None, help="device token (single mode)")
    parser.add_argument("--fw", default="2.0.0", help="reported firmware version")
    parser.add_argument(
        "--multi", type=int, default=0, metavar="N",
        help="simulate N beds concurrently (ecg-01..ecg-0N)",
    )
    parser.add_argument("-i", "--interactive", action="store_true", help="stdin commands")
    parser.add_argument(
        "--demo", action="store_true",
        help="run an automated demo: symptom, fall, sos, offline backfill, net switches",
    )
    parser.add_argument(
        "--duration", type=float, default=None,
        help="stop automatically after N seconds",
    )
    return parser.parse_args(argv)


async def async_main(args: argparse.Namespace) -> None:
    if args.multi and args.multi > 0:
        devices = make_multi_devices(args.multi, args.host, args.port, args.fw)
        await asyncio.gather(
            *(
                device.run(
                    duration=args.duration,
                    interactive=False,
                    demo=args.demo,
                )
                for device in devices
            )
        )
        return
    token = args.token
    if token is None:
        suffix = args.id.split("-")[-1]
        token = f"ecg-dev-token-{int(suffix) if suffix.isdigit() else 1}"
    device = MockDevice(
        device_id=args.id,
        token=token,
        host=args.host,
        port=args.port,
        fw=args.fw,
        profile="normal",
        seed=42,
    )
    await device.run(
        duration=args.duration,
        interactive=args.interactive,
        demo=args.demo,
    )


def main(argv: list[str] | None = None) -> None:
    if hasattr(sys.stdout, "reconfigure"):
        with contextlib.suppress(Exception):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    args = parse_args(argv)
    try:
        asyncio.run(async_main(args))
    except KeyboardInterrupt:
        print("\ninterrupted")


if __name__ == "__main__":
    main()
