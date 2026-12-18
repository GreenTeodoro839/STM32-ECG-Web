"""On-device AI PVC episodes share ``kind="arrhythmia"`` with R-R screening.

The server marks them with ``meta.source="ai"`` and derives a distinct label,
title fallback and WeChat phrase so Web / Mini Program / push messages never
lump PVC into generic "心律不齐".
"""

from __future__ import annotations

import json
import struct

from app.models import event_label, event_phrase_label, event_to_item, is_ai_pvc

AI_META = {
    "source": "ai",
    "ai_model": "ecg_beat_1dcnn_int8",
    "ai_class": "V",
    "confidence": 0.87,
    "infer_ms": 12.4,
    "rr_prev_ms": 520,
    "rr_next_ms": 980,
    "ectopic_beats": 3,
    "window_beats": 30,
}


def test_ai_pvc_helpers_distinguish_from_rr_screening():
    assert is_ai_pvc("arrhythmia", AI_META) is True
    assert is_ai_pvc("arrhythmia", {"rr_prev_ms": 800, "rr_curr_ms": 560}) is False
    assert is_ai_pvc("sos", AI_META) is False
    assert is_ai_pvc("arrhythmia", None) is False
    assert event_label("arrhythmia", AI_META) == "室性早搏（AI）"
    assert event_label("arrhythmia", {}) == "心律不齐"
    assert event_phrase_label("arrhythmia", AI_META) == "室性早搏"
    assert event_phrase_label("arrhythmia", {}) == "心律不齐"


def test_event_to_item_uses_ai_label_and_keeps_firmware_title():
    row = {
        "id": 1,
        "event_uid": "boot-aiarr-0001",
        "device_id": "ecg-01",
        "kind": "arrhythmia",
        "severity": "warn",
        "title": "端侧 AI：频发室性早搏（PVC）",
        "state": "on",
        "source": "edge",
        "t_start_ms": 1000,
        "meta_json": json.dumps(AI_META),
        "fs": 250,
    }
    item = event_to_item(row, 5000)
    assert item["label"] == "室性早搏（AI）"
    assert item["title"] == "端侧 AI：频发室性早搏（PVC）"
    assert item["meta"]["source"] == "ai"
    assert item["meta"]["confidence"] == 0.87

    rr = event_to_item(
        {
            **row,
            "title": "端侧初筛心律不齐",
            "meta_json": json.dumps(
                {"rr_prev_ms": 800, "rr_curr_ms": 560, "delta_pct": 30.0}
            ),
        },
        5000,
    )
    assert rr["label"] == "心律不齐"
    assert rr["title"] == "端侧初筛心律不齐"

    fallback = event_to_item({**row, "title": None}, 5000)
    assert fallback["title"] == "室性早搏（AI）"


async def test_events_and_replay_expose_ai_pvc(client, store, manager, auth_headers):
    base = manager.now_ms() - 30_000
    event = store.insert_event(
        {
            "event_uid": "boot-aiarr-0001",
            "device_id": "ecg-01",
            "kind": "arrhythmia",
            "severity": "warn",
            "title": "端侧 AI：频发室性早搏（PVC）",
            "state": "off",
            "source": "edge",
            "t_start_ms": base,
            "t_end_ms": base + 8_000,
            "hr_trigger": 88,
            "meta": AI_META,
            "fs": 250,
        }
    )
    store.update_event_wave(
        event["id"], 250, struct.pack("<4H", 2048, 2100, 1900, 2048)
    )

    response = await client.get("/api/devices/ecg-01/events", headers=auth_headers)
    assert response.status_code == 200
    item = next(row for row in response.json() if row["id"] == event["id"])
    assert item["label"] == "室性早搏（AI）"
    assert item["title"] == "端侧 AI：频发室性早搏（PVC）"
    assert item["meta"]["ai_class"] == "V"
    assert item["meta"]["confidence"] == 0.87

    replay = await client.get(f"/api/events/{event['id']}/replay", headers=auth_headers)
    assert replay.status_code == 200
    body = replay.json()
    assert body["label"] == "室性早搏（AI）"
    assert body["title"] == "端侧 AI：频发室性早搏（PVC）"
    assert body["meta"]["ai_class"] == "V"
    assert body["event"]["label"] == "室性早搏（AI）"
