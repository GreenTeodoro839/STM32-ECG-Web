"""Binary wire protocol for the ECG-IoT gateway.

Implements PROTOCOL.md v1 exactly:

    15-byte little-endian envelope:
        magic[2]=AA 55, ver u8, type u8, flags u8, len u16, seq u32, tick_ms u32
    followed by ``len`` payload bytes and a little-endian CRC-16/CCITT-FALSE
    over the 15+len bytes that precede it.

The :class:`FrameParser` is an incremental, resynchronising byte-stream parser
able to survive sticky packets, split packets, garbage bytes and CRC errors.
"""

from __future__ import annotations

import json
import re
import struct
from dataclasses import dataclass
from typing import Any, Iterable

MAGIC = b"\xaa\x55"
VERSION = 1
HEADER_SIZE = 15
CRC_SIZE = 2
MAX_PAYLOAD = 4096

# frame types ---------------------------------------------------------------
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
PAIR_REQ = 0x04
PAIR_ACK = 0x05
PAIR_CODE = 0x84
PAIR_CFG = 0x85

TYPE_NAMES: dict[int, str] = {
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
    PAIR_REQ: "PAIR_REQ",
    PAIR_ACK: "PAIR_ACK",
    PAIR_CODE: "PAIR_CODE",
    PAIR_CFG: "PAIR_CFG",
}
VALID_TYPES = frozenset(TYPE_NAMES)

# pairing fields are constrained by the STM32 ``'P4'`` EEPROM record (192 B)
PAIR_CODE_TTL_S = 300
PAIR_DEVICE_ID_MAX = 32
PAIR_TOKEN_MAX = 64
PAIR_IOTDA_HOST_MAX = 120
PAIR_IOTDA_DEVICE_ID_MAX = 64
PAIR_IOTDA_SECRET_MAX = 32
PAIR_TOTAL_BYTES_MAX = 181
PAIR_CODE_RE = re.compile(r"^[0-9]{6}$")

# flag bits ----------------------------------------------------------------
CAPABILITIES = ("ecg", "imu", "env", "sos", "sdram", "4g", "cmd", "eeprom")

# ecg_flags bits -----------------------------------------------------------
ECG_FLAG_NO_HR = 0x01
ECG_FLAG_LOCAL_ALARM = 0x02
ECG_FLAG_NOTCH = 0x04
ECG_FLAG_DAC = 0x08
ECG_FLAG_MOTION = 0x10
ECG_FLAG_SOS = 0x20
ECG_FLAG_SDRAM_PENDING = 0x40

HEADER_STRUCT = struct.Struct("<2sBBBHII")
ECG_LIVE_STRUCT = struct.Struct("<I4B3H")
ECG_BACKFILL_STRUCT = struct.Struct("<IIII4B3H")


class ProtocolError(ValueError):
    """Raised when a frame payload cannot be decoded."""


# ---------------------------------------------------------------------------
# CRC-16 / CCITT-FALSE
# ---------------------------------------------------------------------------
def _build_crc_table() -> tuple[int, ...]:
    table: list[int] = []
    for value in range(256):
        crc = value << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
        table.append(crc)
    return tuple(table)


_CRC_TABLE = _build_crc_table()


def crc16_ccitt_false(data: bytes | bytearray | memoryview) -> int:
    """CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection."""
    crc = 0xFFFF
    for byte in data:
        crc = ((crc << 8) & 0xFFFF) ^ _CRC_TABLE[((crc >> 8) ^ byte) & 0xFF]
    return crc


# ---------------------------------------------------------------------------
# Frames
# ---------------------------------------------------------------------------
@dataclass(slots=True)
class Frame:
    type: int
    flags: int
    seq: int
    tick_ms: int
    payload: bytes

    @property
    def type_name(self) -> str:
        return TYPE_NAMES.get(self.type, f"0x{self.type:02X}")

    @property
    def json(self) -> dict[str, Any]:
        return parse_json_payload(self.payload)


def build_frame(
    frame_type: int,
    payload: bytes | bytearray | str = b"",
    *,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    """Build a complete envelope (header + payload + CRC)."""
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    payload = bytes(payload)
    if len(payload) > MAX_PAYLOAD:
        raise ProtocolError(
            f"payload too large: {len(payload)} > {MAX_PAYLOAD} bytes"
        )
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


def build_json_payload(obj: Any) -> bytes:
    return json.dumps(
        obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def build_json_frame(
    frame_type: int,
    obj: Any,
    *,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_frame(
        frame_type, build_json_payload(obj), seq=seq, tick_ms=tick_ms, flags=flags
    )


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON number is not allowed: {value}")


def parse_json_payload(payload: bytes | bytearray) -> dict[str, Any]:
    try:
        data = json.loads(
            bytes(payload).decode("utf-8"),
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError) as exc:
        raise ProtocolError(f"invalid UTF-8 JSON payload: {exc}") from exc
    if not isinstance(data, dict):
        raise ProtocolError("JSON payload must be an object")
    return data


# ---------------------------------------------------------------------------
# Incremental parser
# ---------------------------------------------------------------------------
class FrameParser:
    """Resynchronising incremental envelope parser."""

    __slots__ = ("_buf", "max_payload", "frames_ok", "crc_errors", "dropped_bytes", "resyncs")

    def __init__(self, max_payload: int = MAX_PAYLOAD) -> None:
        self._buf = bytearray()
        self.max_payload = max_payload
        self.frames_ok = 0
        self.crc_errors = 0
        self.dropped_bytes = 0
        self.resyncs = 0

    @property
    def buffered_bytes(self) -> int:
        return len(self._buf)

    def reset(self) -> None:
        self._buf.clear()

    def feed(self, data: bytes | bytearray | memoryview) -> list[Frame]:
        if data:
            self._buf.extend(data)
        out: list[Frame] = []
        buf = self._buf
        while buf:
            idx = buf.find(MAGIC)
            if idx < 0:
                # Keep a trailing 0xAA: the second magic byte may arrive next.
                keep = 1 if buf[-1] == 0xAA else 0
                self.dropped_bytes += len(buf) - keep
                if keep:
                    del buf[: len(buf) - 1]
                else:
                    buf.clear()
                break
            if idx > 0:
                self.dropped_bytes += idx
                self.resyncs += 1
                del buf[:idx]

            if len(buf) < HEADER_SIZE:
                break

            _magic, ver, frame_type, flags, length, seq, tick_ms = (
                HEADER_STRUCT.unpack_from(buf, 0)
            )
            if ver != VERSION or frame_type not in VALID_TYPES or length > self.max_payload:
                self.dropped_bytes += 1
                self.resyncs += 1
                del buf[0]
                continue

            total = HEADER_SIZE + length + CRC_SIZE
            if len(buf) < total:
                break

            body = buf[: HEADER_SIZE + length]
            (expected_crc,) = struct.unpack_from("<H", buf, HEADER_SIZE + length)
            if crc16_ccitt_false(body) != expected_crc:
                self.crc_errors += 1
                self.dropped_bytes += 1
                self.resyncs += 1
                del buf[0]
                continue

            payload = bytes(buf[HEADER_SIZE : HEADER_SIZE + length])
            del buf[:total]
            self.frames_ok += 1
            out.append(Frame(frame_type, flags, seq, tick_ms, payload))
        return out


# ---------------------------------------------------------------------------
# ECG_LIVE (0x10) — 14-byte sub-header + uint16 samples
# ---------------------------------------------------------------------------
def encode_ecg_live(
    *,
    block_seq: int,
    hr: int,
    rhythm_code: int,
    sqi: int,
    ecg_flags: int,
    rr_ms: int,
    beat_count: int,
    samples: Iterable[int],
) -> bytes:
    values = [int(value) & 0xFFFF for value in samples]
    if len(values) > 2000:
        raise ProtocolError("ECG_LIVE sample count too large")
    header = ECG_LIVE_STRUCT.pack(
        block_seq & 0xFFFFFFFF,
        hr & 0xFF,
        rhythm_code & 0xFF,
        sqi & 0xFF,
        ecg_flags & 0xFF,
        rr_ms & 0xFFFF,
        beat_count & 0xFFFF,
        len(values),
    )
    return header + struct.pack(f"<{len(values)}H", *values)


def decode_ecg_live(payload: bytes | bytearray) -> dict[str, Any]:
    payload = bytes(payload)
    if len(payload) < ECG_LIVE_STRUCT.size:
        raise ProtocolError("ECG_LIVE payload shorter than 14-byte header")
    (
        block_seq,
        hr,
        rhythm_code,
        sqi,
        ecg_flags,
        rr_ms,
        beat_count,
        sample_count,
    ) = ECG_LIVE_STRUCT.unpack_from(payload, 0)
    expected = ECG_LIVE_STRUCT.size + 2 * sample_count
    if len(payload) != expected:
        raise ProtocolError(
            f"ECG_LIVE length mismatch: got {len(payload)}, expected {expected}"
        )
    samples = list(
        struct.unpack_from(f"<{sample_count}H", payload, ECG_LIVE_STRUCT.size)
    )
    return {
        "block_seq": block_seq,
        "hr": hr,
        "rhythm_code": rhythm_code,
        "sqi": sqi,
        "ecg_flags": ecg_flags,
        "rr_ms": rr_ms,
        "beat_count": beat_count,
        "sample_count": sample_count,
        "samples": samples,
    }


# ---------------------------------------------------------------------------
# ECG_BACKFILL (0x11) — 26-byte sub-header + uint16 samples
# ---------------------------------------------------------------------------
def encode_ecg_backfill(
    *,
    batch_id: int,
    block_seq: int,
    orig_tick_ms: int,
    remain_blocks: int,
    hr: int,
    rhythm_code: int,
    sqi: int,
    ecg_flags: int,
    rr_ms: int,
    beat_count: int,
    samples: Iterable[int],
) -> bytes:
    values = [int(value) & 0xFFFF for value in samples]
    if len(values) > 1800:
        raise ProtocolError("ECG_BACKFILL sample count too large")
    header = ECG_BACKFILL_STRUCT.pack(
        batch_id & 0xFFFFFFFF,
        block_seq & 0xFFFFFFFF,
        orig_tick_ms & 0xFFFFFFFF,
        remain_blocks & 0xFFFFFFFF,
        hr & 0xFF,
        rhythm_code & 0xFF,
        sqi & 0xFF,
        ecg_flags & 0xFF,
        rr_ms & 0xFFFF,
        beat_count & 0xFFFF,
        len(values),
    )
    return header + struct.pack(f"<{len(values)}H", *values)


def decode_ecg_backfill(payload: bytes | bytearray) -> dict[str, Any]:
    payload = bytes(payload)
    if len(payload) < ECG_BACKFILL_STRUCT.size:
        raise ProtocolError("ECG_BACKFILL payload shorter than 26-byte header")
    (
        batch_id,
        block_seq,
        orig_tick_ms,
        remain_blocks,
        hr,
        rhythm_code,
        sqi,
        ecg_flags,
        rr_ms,
        beat_count,
        sample_count,
    ) = ECG_BACKFILL_STRUCT.unpack_from(payload, 0)
    expected = ECG_BACKFILL_STRUCT.size + 2 * sample_count
    if len(payload) != expected:
        raise ProtocolError(
            f"ECG_BACKFILL length mismatch: got {len(payload)}, expected {expected}"
        )
    samples = list(
        struct.unpack_from(f"<{sample_count}H", payload, ECG_BACKFILL_STRUCT.size)
    )
    return {
        "batch_id": batch_id,
        "block_seq": block_seq,
        "orig_tick_ms": orig_tick_ms,
        "remain_blocks": remain_blocks,
        "hr": hr,
        "rhythm_code": rhythm_code,
        "sqi": sqi,
        "ecg_flags": ecg_flags,
        "rr_ms": rr_ms,
        "beat_count": beat_count,
        "sample_count": sample_count,
        "samples": samples,
    }


# ---------------------------------------------------------------------------
# Pairing payload validation ('P4' EEPROM layout)
# ---------------------------------------------------------------------------
def _pair_string(value: Any, field: str, max_bytes: int, *, required: bool) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ProtocolError(f"{field} 必须是字符串")
    if required and not value:
        raise ProtocolError(f"{field} 不能为空")
    if len(value.encode("utf-8")) > max_bytes:
        raise ProtocolError(f"{field} 超过 {max_bytes} 字节")
    for char in value:
        code = ord(char)
        if code < 0x20 or code > 0x7E or char in ('"', "\\"):
            raise ProtocolError(
                f"{field} 只允许可见 ASCII 字符（0x20..0x7E），"
                "且不能包含双引号或反斜杠"
            )
    return value


def normalize_iotda_config(
    *,
    host: Any = "",
    port: Any = 0,
    device_id: Any = "",
    secret: Any = "",
) -> dict[str, Any]:
    """Validate and normalise the optional Huawei IoTDA fields.

    All four fields empty (or the UI's default port 1883) means IoTDA is
    disabled: the device receives ``""``/``0`` and clears its EEPROM section.
    Any other combination requires host/device_id/secret together and a port
    in ``1..65535`` (default 1883).
    """
    host = _pair_string(host, "iotda_host", PAIR_IOTDA_HOST_MAX, required=False)
    device_id = _pair_string(
        device_id, "iotda_device_id", PAIR_IOTDA_DEVICE_ID_MAX, required=False
    )
    secret = _pair_string(
        secret, "iotda_secret", PAIR_IOTDA_SECRET_MAX, required=False
    )
    if port is None or port == "":
        port = 0
    if isinstance(port, bool):
        raise ProtocolError("iotda_port 必须为 1..65535 的整数")
    if isinstance(port, float) and not port.is_integer():
        raise ProtocolError("iotda_port 必须为 1..65535 的整数")
    try:
        port = int(port)
    except (TypeError, ValueError) as exc:
        raise ProtocolError("iotda_port 必须为 1..65535 的整数") from exc
    enabled = bool(host or device_id or secret) or port not in (0, 1883)
    if not enabled:
        return {
            "iotda_host": "",
            "iotda_port": 0,
            "iotda_device_id": "",
            "iotda_secret": "",
        }
    if not host or not device_id or not secret:
        raise ProtocolError(
            "启用华为云时 iotda_host、iotda_device_id、iotda_secret 必须全部填写"
        )
    if not 1 <= port <= 65535:
        raise ProtocolError("iotda_port 必须为 1..65535 的整数")
    return {
        "iotda_host": host,
        "iotda_port": 1883 if port == 0 else port,
        "iotda_device_id": device_id,
        "iotda_secret": secret,
    }


def validate_pair_config(
    *,
    device_id: Any,
    token: Any,
    iotda_host: Any = "",
    iotda_port: Any = 0,
    iotda_device_id: Any = "",
    iotda_secret: Any = "",
) -> dict[str, Any]:
    """Validate a PAIR_CFG payload against the STM32 ``'P4'`` record."""
    device_id = _pair_string(
        device_id, "device_id", PAIR_DEVICE_ID_MAX, required=True
    )
    token = _pair_string(token, "token", PAIR_TOKEN_MAX, required=True)
    iotda = normalize_iotda_config(
        host=iotda_host,
        port=iotda_port,
        device_id=iotda_device_id,
        secret=iotda_secret,
    )
    strings = (
        device_id,
        token,
        iotda["iotda_host"],
        iotda["iotda_device_id"],
        iotda["iotda_secret"],
    )
    total = sum(len(value.encode("utf-8")) for value in strings)
    if total > PAIR_TOTAL_BYTES_MAX:
        raise ProtocolError(
            f"配对配置总长度 {total} B 超过 {PAIR_TOTAL_BYTES_MAX} B，"
            "无法写入设备 EEPROM"
        )
    return {"device_id": device_id, "token": token, **iotda}


def validate_pair_code(code: Any) -> str:
    if not isinstance(code, str):
        code = "" if code is None else str(code)
    code = code.strip()
    if not PAIR_CODE_RE.match(code):
        raise ProtocolError("配对码必须为 6 位数字")
    return code


# ---------------------------------------------------------------------------
# Small cloud-side frame builders
# ---------------------------------------------------------------------------
def build_hello_ack(
    *,
    ok: bool,
    server_ts_ms: int,
    cfg_ver: int,
    resume_block_seq: int = 0,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(
        HELLO_ACK,
        {
            "ok": bool(ok),
            "server_ts_ms": int(server_ts_ms),
            "cfg_ver": int(cfg_ver),
            "resume_block_seq": int(resume_block_seq),
        },
        seq=seq,
        tick_ms=tick_ms,
        flags=flags,
    )


def build_pong(
    *,
    seq: int,
    tick_ms: int,
    flags: int = 0,
) -> bytes:
    # PONG echoes the PING seq and tick_ms exactly, with a zero-length payload.
    return build_frame(PONG, b"", seq=seq, tick_ms=tick_ms, flags=flags)


def build_ping(
    *,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_frame(PING, b"", seq=seq, tick_ms=tick_ms, flags=flags)


def build_telemetry(
    obj: dict[str, Any],
    *,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(
        TELEMETRY, obj, seq=seq, tick_ms=tick_ms, flags=flags
    )


def build_event(
    obj: dict[str, Any],
    *,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(EVENT, obj, seq=seq, tick_ms=tick_ms, flags=flags)


def build_backfill_ack(
    batch_id: int,
    *,
    ok: bool = True,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(
        BACKFILL_ACK,
        {"batch_id": int(batch_id), "ok": bool(ok)},
        seq=seq,
        tick_ms=tick_ms,
        flags=flags,
    )


def build_cmd(
    cmd_id: int,
    op: str,
    params: dict[str, Any] | None = None,
    *,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(
        CMD,
        {"cmd_id": int(cmd_id), "op": op, "params": params or {}},
        seq=seq,
        tick_ms=tick_ms,
        flags=flags,
    )


def build_cmd_ack(
    cmd_id: int,
    *,
    ok: bool = True,
    cfg_ver: int | None = None,
    saved_eeprom: bool | None = None,
    message: str = "applied",
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    body: dict[str, Any] = {"cmd_id": int(cmd_id), "ok": bool(ok)}
    if cfg_ver is not None:
        body["cfg_ver"] = int(cfg_ver)
    if saved_eeprom is not None:
        body["saved_eeprom"] = bool(saved_eeprom)
    body["message"] = message
    return build_json_frame(CMD_ACK, body, seq=seq, tick_ms=tick_ms, flags=flags)


def build_pair_req(
    hw_uid: str,
    fw: str = "2.0.0",
    *,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(
        PAIR_REQ,
        {"hw_uid": str(hw_uid)[:64], "fw": str(fw)[:32]},
        seq=seq,
        tick_ms=tick_ms,
        flags=flags,
    )


def build_pair_ack(
    *,
    ok: bool = True,
    message: str = "saved",
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(
        PAIR_ACK,
        {"ok": bool(ok), "message": str(message)[:255]},
        seq=seq,
        tick_ms=tick_ms,
        flags=flags,
    )


def build_pair_code(
    code: str,
    *,
    ok: bool = True,
    expires_s: int = PAIR_CODE_TTL_S,
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    return build_json_frame(
        PAIR_CODE,
        {
            "ok": bool(ok),
            "code": validate_pair_code(code) if ok else str(code)[:6],
            "expires_s": int(expires_s),
        },
        seq=seq,
        tick_ms=tick_ms,
        flags=flags,
    )


def build_pair_cfg(
    *,
    device_id: str,
    token: str,
    iotda_host: str = "",
    iotda_port: int = 0,
    iotda_device_id: str = "",
    iotda_secret: str = "",
    seq: int = 0,
    tick_ms: int = 0,
    flags: int = 0,
) -> bytes:
    body = validate_pair_config(
        device_id=device_id,
        token=token,
        iotda_host=iotda_host,
        iotda_port=iotda_port,
        iotda_device_id=iotda_device_id,
        iotda_secret=iotda_secret,
    )
    return build_json_frame(PAIR_CFG, body, seq=seq, tick_ms=tick_ms, flags=flags)


def build_hello(
    *,
    device_id: str,
    token: str,
    boot_id: str,
    fs: int = 250,
    n: int = 50,
    fw: str = "2.0.0",
    cfg_ver: int = 1,
    sdram_pending_blocks: int = 0,
    capabilities: list[str] | None = None,
    seq: int = 0,
    tick_ms: int = 0,
) -> bytes:
    return build_json_frame(
        HELLO,
        {
            "id": device_id,
            "token": token,
            "boot_id": boot_id,
            "net": "4g",
            "fs": fs,
            "n": n,
            "fw": fw,
            "cfg_ver": cfg_ver,
            "sdram_pending_blocks": sdram_pending_blocks,
            "cap": list(CAPABILITIES) if capabilities is None else capabilities,
        },
        seq=seq,
        tick_ms=tick_ms,
    )


def parse_json_frame(
    frame: Frame, expected_type: int | None = None
) -> dict[str, Any]:
    """Parse a JSON frame, optionally asserting its frame type."""
    if expected_type is not None and frame.type != expected_type:
        raise ProtocolError(
            f"expected {TYPE_NAMES.get(expected_type, expected_type)}, "
            f"got {frame.type_name}"
        )
    return frame.json
