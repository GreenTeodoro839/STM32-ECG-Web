from __future__ import annotations

import struct

from app import protocol
from tools import mock_device as mock


async def test_send_frame_uses_reserved_zero_flags(monkeypatch):
    device = mock.MockDevice()
    parser = protocol.FrameParser()
    frames = []

    async def capture(data):
        frames.extend(parser.feed(data))

    monkeypatch.setattr(device, "_send_bytes", capture)
    await device._send_frame(mock.HELLO, b"{}")
    assert len(frames) == 1
    assert frames[0].flags == 0
    assert frames[0].seq == 0


def test_synthesizer_normal_blocks_are_valid_ecg():
    synth = mock.EcgSynthesizer(fs=250, n=50, seed=1)
    for _ in range(20):
        block = synth.next_block()
        assert len(block["samples"]) == 50
        assert all(0 <= value <= 4095 for value in block["samples"])
        assert 60 <= block["hr"] <= 85
        assert block["rhythm_code"] == 1
        assert block["ecg_flags"] & 0x04  # notch on
        assert block["ecg_flags"] & 0x01 == 0
        assert block["sqi"] > 80
    assert synth.beat_count >= 2
    assert any(value != 2048 for value in block["samples"])


def test_synthesizer_modes_and_flags():
    synth = mock.EcgSynthesizer(seed=2)
    synth.set_mode("tachy")
    block = synth.next_block()
    assert block["rhythm_code"] == 2
    assert block["hr"] >= 130

    synth.set_mode("brady")
    block = synth.next_block()
    assert block["rhythm_code"] == 3
    assert block["hr"] <= 50

    synth.set_mode("arrhythmia")
    blocks = [synth.next_block() for _ in range(5)]
    assert all(block["rhythm_code"] == 4 for block in blocks)
    rr_values = {block["rr_ms"] for block in blocks if block["rr_ms"]}
    assert len(rr_values) >= 2

    synth.set_mode("leadoff")
    block = synth.next_block()
    assert block["rhythm_code"] == 5
    assert block["ecg_flags"] & 0x01
    assert block["sqi"] <= 10
    assert block["hr"] == 0

    synth.set_mode("normal")
    synth.set_notch(False)
    block = synth.next_block()
    assert block["ecg_flags"] & 0x04 == 0
    synth.set_notch(True)
    block = synth.next_block()
    assert block["ecg_flags"] & 0x04

    synth.set_dac(True)
    block = synth.next_block()
    assert block["ecg_flags"] & 0x08


def test_fall_envelope_has_25hz_four_second_peak():
    device = mock.MockDevice(seed=3)
    envelope = device._fall_envelope()
    assert len(envelope) == 100
    assert max(envelope) == 3.42
    assert min(envelope) >= 0.7


def test_live_payload_matches_server_decoder():
    block = {
        "block_seq": 3,
        "hr": 80,
        "rhythm_code": 1,
        "sqi": 95,
        "ecg_flags": 0x04,
        "rr_ms": 750,
        "beat_count": 2,
        "samples": [2000, 2048, 3000, 4095],
    }
    payload = mock.build_live_payload(block, 0x24)
    assert len(payload) == 14 + 8
    decoded = protocol.decode_ecg_live(payload)
    assert decoded["block_seq"] == 3
    assert decoded["ecg_flags"] == 0x24
    assert decoded["sample_count"] == 4
    assert decoded["samples"] == block["samples"]


def test_backfill_payload_matches_server_decoder():
    block = {
        "block_seq": 70,
        "hr": 66,
        "rhythm_code": 1,
        "sqi": 88,
        "ecg_flags": 0x44,
        "rr_ms": 900,
        "beat_count": 12,
        "samples": list(range(50)),
    }
    payload = mock.build_backfill_payload(
        batch_id=17, block=block, orig_tick_ms=1842300, remain_blocks=9
    )
    assert len(payload) == 26 + 100
    decoded = protocol.decode_ecg_backfill(payload)
    assert decoded["batch_id"] == 17
    assert decoded["block_seq"] == 70
    assert decoded["orig_tick_ms"] == 1842300
    assert decoded["remain_blocks"] == 9
    assert decoded["samples"] == list(range(50))


def test_mock_parser_reads_server_frames():
    frame = protocol.build_json_frame(
        protocol.HELLO_ACK,
        {"ok": True, "server_ts_ms": 1, "cfg_ver": 2, "resume_block_seq": 0},
        seq=5,
        tick_ms=77,
        flags=0,
    )
    parser = mock.FrameParser()
    parsed = parser.feed(frame[:7])
    assert parsed == []
    parsed = parser.feed(frame[7:])
    assert len(parsed) == 1
    ftype, flags, seq, tick, payload = parsed[0]
    assert ftype == mock.HELLO_ACK
    assert flags == 0
    assert seq == 5
    assert tick == 77
    assert b"cfg_ver" in payload


def test_mock_frame_builder_is_protocol_compliant():
    raw = mock.build_frame(mock.HELLO, b'{"id":"x"}', seq=9, tick_ms=123, flags=1)
    (frame,) = protocol.FrameParser().feed(raw)
    assert frame.type == protocol.HELLO
    assert frame.seq == 9
    assert frame.tick_ms == 123
    assert frame.flags == 1
    assert frame.json == {"id": "x"}
    (length,) = struct.unpack_from("<H", raw, 5)
    assert length == 10
