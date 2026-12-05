from __future__ import annotations

import struct

import pytest

from app import protocol


def test_crc16_ccitt_false_known_vectors():
    assert protocol.crc16_ccitt_false(b"123456789") == 0x29B1
    assert protocol.crc16_ccitt_false(b"") == 0xFFFF


def test_build_frame_layout_and_crc():
    payload = b'{"a":1}'
    data = protocol.build_frame(
        protocol.HELLO, payload, seq=7, tick_ms=1234, flags=1
    )
    assert len(data) == 15 + len(payload) + 2
    assert data[0:2] == b"\xaa\x55"
    assert data[2] == 1
    assert data[3] == protocol.HELLO
    assert data[4] == 1
    (length,) = struct.unpack_from("<H", data, 5)
    (seq,) = struct.unpack_from("<I", data, 7)
    (tick,) = struct.unpack_from("<I", data, 11)
    assert length == len(payload)
    assert seq == 7
    assert tick == 1234
    (stored_crc,) = struct.unpack_from("<H", data, 15 + len(payload))
    assert stored_crc == protocol.crc16_ccitt_false(data[:-2])


def test_parser_roundtrip_sticky_packets():
    frames = [
        protocol.build_frame(protocol.PING, b"", seq=i, tick_ms=i * 10)
        for i in range(3)
    ]
    parser = protocol.FrameParser()
    parsed = parser.feed(b"".join(frames))
    assert [frame.seq for frame in parsed] == [0, 1, 2]
    assert all(frame.type == protocol.PING for frame in parsed)
    assert parser.frames_ok == 3
    assert parser.buffered_bytes == 0


def test_parser_split_frame_one_byte_at_a_time():
    data = protocol.build_frame(
        protocol.TELEMETRY,
        protocol.build_json_payload({"posture": "sitting"}),
        seq=11,
        tick_ms=100,
    )
    parser = protocol.FrameParser()
    received: list[protocol.Frame] = []
    for byte in data:
        received.extend(parser.feed(bytes([byte])))
    assert len(received) == 1
    assert received[0].seq == 11
    assert received[0].json == {"posture": "sitting"}


def test_parser_garbage_before_frame_resyncs():
    parser = protocol.FrameParser()
    good = protocol.build_frame(protocol.PING, b"", seq=3)
    parsed = parser.feed(b"noise\x00\x11\x22" + good)
    assert len(parsed) == 1
    assert parsed[0].seq == 3
    assert parser.dropped_bytes >= 5


def test_parser_bad_crc_discards_and_recovers():
    bad = bytearray(protocol.build_frame(protocol.TELEMETRY, b'{"x":1}', seq=1))
    bad[-1] ^= 0xFF
    good = protocol.build_frame(protocol.TELEMETRY, b'{"x":2}', seq=2)
    parser = protocol.FrameParser()
    parsed = parser.feed(bytes(bad) + good)
    assert parser.crc_errors == 1
    assert len(parsed) == 1
    assert parsed[0].json == {"x": 2}
    assert parsed[0].seq == 2


def test_parser_rejects_invalid_version_type_and_length():
    def crafted(ver=1, ftype=protocol.PING, length=0, payload=b""):
        header = protocol.HEADER_STRUCT.pack(
            protocol.MAGIC, ver, ftype, 0, length, 1, 2
        )
        body = header + payload
        return body + struct.pack("<H", protocol.crc16_ccitt_false(body))

    good = protocol.build_frame(protocol.PING, b"", seq=9)
    parser = protocol.FrameParser()
    parsed = parser.feed(
        crafted(ver=2) + crafted(ftype=0x77) + crafted(length=4097) + good
    )
    assert len(parsed) == 1
    assert parsed[0].seq == 9
    assert parser.resyncs >= 3


def test_parser_handles_magic_split_between_reads():
    frame = protocol.build_frame(protocol.PING, b"", seq=5)
    parser = protocol.FrameParser()
    assert parser.feed(b"junk\xaa") == []
    parsed = parser.feed(frame[1:])
    assert len(parsed) == 1
    assert parsed[0].seq == 5


def test_parser_waits_for_incomplete_payload():
    frame = protocol.build_frame(protocol.TELEMETRY, b'{"a":12345}', seq=4)
    parser = protocol.FrameParser()
    assert parser.feed(frame[:20]) == []
    assert parser.buffered_bytes == 20
    parsed = parser.feed(frame[20:])
    assert len(parsed) == 1


def test_ecg_live_roundtrip():
    samples = [0, 1, 2048, 4095, 1800, 3000]
    payload = protocol.encode_ecg_live(
        block_seq=1024,
        hr=74,
        rhythm_code=1,
        sqi=96,
        ecg_flags=0x04,
        rr_ms=810,
        beat_count=1218,
        samples=samples,
    )
    assert len(payload) == 14 + 2 * len(samples)
    decoded = protocol.decode_ecg_live(payload)
    assert decoded == {
        "block_seq": 1024,
        "hr": 74,
        "rhythm_code": 1,
        "sqi": 96,
        "ecg_flags": 0x04,
        "rr_ms": 810,
        "beat_count": 1218,
        "sample_count": len(samples),
        "samples": samples,
    }


def test_ecg_live_decode_rejects_length_mismatch():
    payload = protocol.encode_ecg_live(
        block_seq=1,
        hr=70,
        rhythm_code=1,
        sqi=90,
        ecg_flags=0,
        rr_ms=850,
        beat_count=2,
        samples=[1, 2, 3],
    )
    with pytest.raises(protocol.ProtocolError):
        protocol.decode_ecg_live(payload[:-2])
    with pytest.raises(protocol.ProtocolError):
        protocol.decode_ecg_live(b"\x00" * 4)


def test_ecg_backfill_roundtrip():
    samples = list(range(50))
    payload = protocol.encode_ecg_backfill(
        batch_id=42,
        block_seq=77,
        orig_tick_ms=1842300,
        remain_blocks=9,
        hr=134,
        rhythm_code=3,
        sqi=55,
        ecg_flags=0x11,
        rr_ms=600,
        beat_count=444,
        samples=samples,
    )
    assert len(payload) == 26 + 100
    decoded = protocol.decode_ecg_backfill(payload)
    assert decoded["batch_id"] == 42
    assert decoded["block_seq"] == 77
    assert decoded["orig_tick_ms"] == 1842300
    assert decoded["remain_blocks"] == 9
    assert decoded["sample_count"] == 50
    assert decoded["samples"] == samples
    assert decoded["ecg_flags"] == 0x11


def test_json_frame_helpers_roundtrip():
    hello_ack = protocol.build_hello_ack(
        ok=True, server_ts_ms=1796372400123, cfg_ver=3, resume_block_seq=1024
    )
    parser = protocol.FrameParser()
    (frame,) = parser.feed(hello_ack)
    assert frame.type == protocol.HELLO_ACK
    assert frame.json == {
        "ok": True,
        "server_ts_ms": 1796372400123,
        "cfg_ver": 3,
        "resume_block_seq": 1024,
    }

    (ack,) = parser.feed(protocol.build_backfill_ack(42))
    assert ack.type == protocol.BACKFILL_ACK
    assert ack.json == {"batch_id": 42, "ok": True}

    (cmd,) = parser.feed(protocol.build_cmd(7, "sos_ack", {"ack_by": "护士"}))
    assert cmd.type == protocol.CMD
    assert cmd.json["cmd_id"] == 7
    assert cmd.json["params"]["ack_by"] == "护士"


def test_pong_echoes_sequence_and_tick():
    pong = protocol.build_pong(seq=1234, tick_ms=987654, flags=0)
    (frame,) = protocol.FrameParser().feed(pong)
    assert frame.type == protocol.PONG
    assert frame.seq == 1234
    assert frame.tick_ms == 987654
    assert frame.flags == 0
    assert frame.payload == b""
    assert frame.is_wifi is False


def test_build_frame_rejects_oversized_payload():
    with pytest.raises(protocol.ProtocolError):
        protocol.build_frame(protocol.TELEMETRY, b"x" * (protocol.MAX_PAYLOAD + 1))


def test_json_payload_rejects_non_finite_numbers():
    with pytest.raises(protocol.ProtocolError):
        protocol.parse_json_payload(b'{"x": NaN}')
    with pytest.raises(protocol.ProtocolError):
        protocol.parse_json_payload(b"not-json")
    with pytest.raises(protocol.ProtocolError):
        protocol.parse_json_payload(b"[1, 2, 3]")


def test_ecg_flags_and_link_helpers():
    assert protocol.link_flags("wifi") == protocol.FLAG_LINK_WIFI
    assert protocol.link_flags("4g") == 0
    assert protocol.ECG_FLAG_MOTION == 0x10
    assert protocol.ECG_FLAG_SOS == 0x20
    assert protocol.ECG_FLAG_SDRAM_PENDING == 0x40
