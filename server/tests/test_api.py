from __future__ import annotations

import struct

from tests.support import wait_until


async def test_health_and_status(client, auth_headers):
    health = await client.get("/api/health")
    assert health.status_code == 200
    body = health.json()
    assert body["ok"] is True
    assert body["devices_total"] == 2
    assert body["devices_online"] == 0
    assert body["ts_ms"] > 1_700_000_000_000

    status = await client.get("/api/status", headers=auth_headers)
    devices = status.json()["devices"]
    assert [item["device_id"] for item in devices] == ["ecg-01", "ecg-02"]
    assert devices[0]["online"] is False
    assert devices[0]["config_shadow"]["sync_state"] == "offline"

    single = await client.get(
        "/api/status", params={"device": "ecg-01"}, headers=auth_headers
    )
    assert single.status_code == 200
    assert single.json()["device_id"] == "ecg-01"

    missing = await client.get(
        "/api/status", params={"device": "missing"}, headers=auth_headers
    )
    assert missing.status_code == 404
    assert missing.json()["detail"] == "设备不存在"


async def test_device_detail_and_patch(client, auth_headers):
    detail = await client.get("/api/devices/ecg-01", headers=auth_headers)
    assert detail.status_code == 200
    body = detail.json()
    assert body["device_id"] == "ecg-01"
    assert body["active_events"] == []
    assert body["vitals"]["rhythm_label"] == "未知"
    assert body["imu"]["posture_label"] == "未知"
    for key in (
        "bed_name",
        "patient_note",
        "boot_id",
        "fw",
        "fs",
        "n",
        "capabilities",
        "link",
        "env",
        "sdram",
        "sos_active",
        "mute_active",
        "mute_since_ms",
        "mute_source",
        "active_alarm_count",
        "highest_severity",
        "config_shadow",
        "iotda_configured",
        "uptime_s",
    ):
        assert key in body

    patched = await client.patch(
        "/api/devices/ecg-01",
        json={"bed_name": "01床 · 心内监护", "patient_note": "术后观察"},
        headers=auth_headers,
    )
    assert patched.status_code == 200
    assert patched.json()["bed_name"] == "01床 · 心内监护"
    assert patched.json()["patient_note"] == "术后观察"

    fetched = await client.get("/api/devices/ecg-01", headers=auth_headers)
    assert fetched.json()["bed_name"] == "01床 · 心内监护"

    empty = await client.patch("/api/devices/ecg-01", json={}, headers=auth_headers)
    assert empty.status_code == 422


async def test_config_shadow_put_and_validation(client, auth_headers):
    config = await client.get("/api/devices/ecg-01/config", headers=auth_headers)
    assert config.status_code == 200
    shadow = config.json()
    assert shadow["desired"]["cfg_ver"] == 1
    assert shadow["desired"]["thr_high"] == 120
    assert shadow["reported"] is None
    assert shadow["sync_state"] == "offline"

    updated = await client.put(
        "/api/devices/ecg-01/config",
        json={"thr_high": 135, "notch_50hz": False},
        headers=auth_headers,
    )
    assert updated.status_code == 200
    body = updated.json()
    assert body["cmd"] is None  # device is offline
    assert body["config_shadow"]["desired"]["cfg_ver"] == 2
    assert body["config_shadow"]["desired"]["thr_high"] == 135
    assert body["config_shadow"]["desired"]["thr_low"] == 50
    assert body["config_shadow"]["desired"]["notch_50hz"] is False
    assert body["config_shadow"]["sync_state"] == "offline"

    invalid = await client.put(
        "/api/devices/ecg-01/config",
        json={"thr_low": 150, "thr_high": 130},
        headers=auth_headers,
    )
    assert invalid.status_code == 422
    assert "thr_low" in invalid.json()["detail"]

    bad_enum = await client.put(
        "/api/devices/ecg-01/config",
        json={"fall_sens": "extreme"},
        headers=auth_headers,
    )
    assert bad_enum.status_code == 422

    retired = await client.put(
        "/api/devices/ecg-01/config",
        json={"net_policy": "wifi_only"},
        headers=auth_headers,
    )
    assert retired.status_code == 422

    # cfg_ver is server-authoritative and keeps increasing.
    again = await client.put(
        "/api/devices/ecg-01/config",
        json={"notch_50hz": False},
        headers=auth_headers,
    )
    assert again.json()["config_shadow"]["desired"]["cfg_ver"] == 3
    assert again.json()["config_shadow"]["desired"]["thr_high"] == 135


async def test_emergency_phone_config_roundtrip_and_isolation(client, auth_headers):
    # Defaults for a device that never configured emergency numbers.
    initial = await client.get("/api/devices/ecg-01/config", headers=auth_headers)
    assert initial.status_code == 200
    assert initial.json()["desired"]["emergency_phone_1"] == ""
    assert initial.json()["desired"]["emergency_phone_2"] == ""

    # Surrounding whitespace is stripped before validation and storage.
    saved = await client.put(
        "/api/devices/ecg-01/config",
        json={
            "emergency_phone_1": " 13800138000 ",
            "emergency_phone_2": "120",
        },
        headers=auth_headers,
    )
    assert saved.status_code == 200
    desired = saved.json()["config_shadow"]["desired"]
    assert desired["emergency_phone_1"] == "13800138000"
    assert desired["emergency_phone_2"] == "120"
    assert desired["cfg_ver"] == 2
    assert desired["thr_low"] == 50 and desired["thr_high"] == 120

    # Changing only acquisition thresholds keeps both phone numbers.
    thresholds = await client.put(
        "/api/devices/ecg-01/config",
        json={"thr_low": 46, "thr_high": 132},
        headers=auth_headers,
    )
    assert thresholds.status_code == 200
    desired = thresholds.json()["config_shadow"]["desired"]
    assert desired["thr_low"] == 46 and desired["thr_high"] == 132
    assert desired["emergency_phone_1"] == "13800138000"
    assert desired["emergency_phone_2"] == "120"

    # Changing only a phone number keeps the acquisition configuration.
    phone_only = await client.put(
        "/api/devices/ecg-01/config",
        json={"emergency_phone_2": "119"},
        headers=auth_headers,
    )
    assert phone_only.status_code == 200
    desired = phone_only.json()["config_shadow"]["desired"]
    assert desired["emergency_phone_2"] == "119"
    assert desired["emergency_phone_1"] == "13800138000"
    assert desired["thr_low"] == 46 and desired["thr_high"] == 132
    assert desired["fs"] == 250 and desired["fall_sens"] == "medium"

    # An empty string clears the number instead of being ignored.
    cleared = await client.put(
        "/api/devices/ecg-01/config",
        json={"emergency_phone_1": "", "emergency_phone_2": "  "},
        headers=auth_headers,
    )
    assert cleared.status_code == 200
    desired = cleared.json()["config_shadow"]["desired"]
    assert desired["emergency_phone_1"] == ""
    assert desired["emergency_phone_2"] == ""
    assert desired["thr_low"] == 46

    # Invalid formats are rejected without advancing cfg_ver.
    version_before = desired["cfg_ver"]
    for bad in (
        "12",
        "138-0013-8000",
        "abc",
        "1234567890123",
        "138 0013 8000",
        "１３８００１３８０００",  # full-width digits are not ASCII
    ):
        rejected = await client.put(
            "/api/devices/ecg-01/config",
            json={"emergency_phone_1": bad},
            headers=auth_headers,
        )
        assert rejected.status_code == 422, bad
        assert "紧急联系人手机号须为空或 3~12 位纯数字" in str(
            rejected.json().get("detail")
        ), bad
    unchanged = await client.get("/api/devices/ecg-01/config", headers=auth_headers)
    assert unchanged.json()["desired"]["cfg_ver"] == version_before
    assert unchanged.json()["desired"]["emergency_phone_1"] == ""


async def test_legacy_desired_config_without_phone_keys_is_normalized(
    client, manager, auth_headers
):
    # A row persisted before the emergency-phone feature lacks both keys.
    session = manager.get("ecg-01")
    session.desired_config = {
        "cfg_ver": 3,
        "thr_low": 44,
        "thr_high": 118,
        "notch_50hz": True,
        "fs": 250,
        "fall_sens": "medium",
        "temp_high": 33.0,
        "temp_low": 12.0,
        "humi_high": 70.0,
    }
    shadow = await client.get("/api/devices/ecg-01/config", headers=auth_headers)
    assert shadow.status_code == 200
    assert shadow.json()["desired"]["emergency_phone_1"] == ""
    assert shadow.json()["desired"]["emergency_phone_2"] == ""

    updated = await client.put(
        "/api/devices/ecg-01/config",
        json={"emergency_phone_1": "120"},
        headers=auth_headers,
    )
    assert updated.status_code == 200
    desired = updated.json()["config_shadow"]["desired"]
    assert desired["emergency_phone_1"] == "120"
    assert desired["emergency_phone_2"] == ""
    assert desired["thr_low"] == 44 and desired["thr_high"] == 118
    assert desired["cfg_ver"] == 4


async def test_command_offline_and_audit(client, auth_headers):
    retired = await client.post(
        "/api/devices/ecg-01/cmd",
        json={"op": "set_net", "params": {"policy": "wifi_only"}},
        headers=auth_headers,
    )
    assert retired.status_code == 422

    response = await client.post(
        "/api/devices/ecg-01/cmd",
        json={"op": "beep", "params": {"pattern": "alert", "duration_ms": 500}},
        headers=auth_headers,
    )
    assert response.status_code == 200
    cmd = response.json()
    assert cmd["device_id"] == "ecg-01"
    assert cmd["op"] == "beep"
    assert cmd["params"]["pattern"] == "alert"
    assert cmd["status"] == "offline"
    assert cmd["operator"] == "爱丽丝"
    assert cmd["cmd_id"] > 0

    invalid = await client.post(
        "/api/devices/ecg-01/cmd",
        json={"op": "set_cfg", "params": {}},
        headers=auth_headers,
    )
    assert invalid.status_code == 422

    audit = await client.get("/api/devices/ecg-01/cmds", headers=auth_headers)
    assert audit.status_code == 200
    items = audit.json()
    assert items[0]["cmd_id"] == cmd["cmd_id"]
    for key in (
        "cmd_id",
        "device_id",
        "op",
        "params",
        "operator",
        "status",
        "rtt_ms",
        "sent_at_ms",
        "acked_at_ms",
        "message",
    ):
        assert key in items[0]


async def test_vitals_events_replay_and_ack(client, auth_headers, store):
    base = 1_700_000_000_000
    rows = [
        {
            "device_id": "ecg-01",
            "t_ms": base + index * 1000,
            "hr": 70 + index,
            "rr_ms": 850,
            "sqi": 95,
            "rhythm_code": 1,
            "posture": "sitting",
            "motion_score": 5,
            "temp_c": 24.5,
            "humi_pct": 51.2,
            "press_hpa": 1013.0,
            "lux": 300,
            "env_level": "comfort",
            "net": "4g",
            "source": "live" if index < 2 else "backfill",
        }
        for index in range(3)
    ]
    store.insert_vitals(rows)

    vitals = await client.get(
        "/api/devices/ecg-01/vitals",
        params={"from": (base // 1000) - 1, "to": (base + 10_000) // 1000},
        headers=auth_headers,
    )
    assert vitals.status_code == 200
    items = vitals.json()
    assert [item["t_ms"] for item in items] == [row["t_ms"] for row in rows]
    assert items[2]["source"] == "backfill"
    for key in (
        "t_ms",
        "hr",
        "rr_ms",
        "sqi",
        "rhythm_code",
        "posture",
        "motion_score",
        "temp_c",
        "humi_pct",
        "press_hpa",
        "lux",
        "env_level",
        "net",
        "source",
    ):
        assert key in items[0]

    wave = struct.pack("<4H", 2048, 2100, 1900, 2048)
    event = store.insert_event(
        {
            "event_uid": "boot-api-0001",
            "device_id": "ecg-01",
            "kind": "fall",
            "severity": "critical",
            "title": "跌倒",
            "state": "on",
            "source": "edge",
            "t_start_ms": base,
            "meta": {"impact_g": 3.42},
            "fs": 250,
            "acc_fs": 25,
            "acc_mag_g": [1.0, 3.42, 1.0],
        }
    )
    store.update_event_wave(event["id"], 250, wave)

    device_events = await client.get(
        "/api/devices/ecg-01/events", params={"kind": "fall"}, headers=auth_headers
    )
    assert device_events.status_code == 200
    assert device_events.json()[0]["id"] == event["id"]
    assert device_events.json()[0]["has_wave"] is True
    assert device_events.json()[0]["has_acc"] is True
    assert device_events.json()[0]["label"] == "跌倒告警"

    global_events = await client.get(
        "/api/events", params={"device": "ecg-01"}, headers=auth_headers
    )
    assert global_events.status_code == 200
    assert len(global_events.json()) == 1

    replay = await client.get(
        f"/api/events/{event['id']}/replay", headers=auth_headers
    )
    assert replay.status_code == 200
    body = replay.json()
    assert body["samples"] == [2048, 2100, 1900, 2048]
    assert body["acc_fs"] == 25
    assert body["acc_mag_g"] == [1.0, 3.42, 1.0]
    assert body["label"] == "跌倒告警"
    assert body["meta"]["impact_g"] == 3.42

    ack = await client.post(
        f"/api/events/{event['id']}/ack",
        json={"ack_by": "王医生", "note": "已到床旁"},
        headers=auth_headers,
    )
    assert ack.status_code == 200
    ack_body = ack.json()
    assert ack_body["event"]["ack_by"] == "王医生"
    assert ack_body["event"]["ack_note"] == "已到床旁"
    assert ack_body["event"]["ack_latency_s"] is not None
    assert ack_body["cmd"] is None  # not an SOS


async def test_replay_assembles_missing_wave_on_demand(client, store, manager, auth_headers):
    """GET replay must be able to build a wave from persisted ecg_blocks."""
    t_start = manager.now_ms() - 60_000
    event = store.insert_event(
        {
            "event_uid": "replay-on-demand",
            "device_id": "ecg-01",
            "kind": "tachy",
            "severity": "high",
            "title": "心动过速",
            "state": "off",
            "source": "edge",
            "t_start_ms": t_start,
            "t_end_ms": t_start + 5_000,
            "fs": 250,
        }
    )
    start = t_start - 5_000
    rows = []
    for index in range(10):
        rows.append(
            {
                "device_id": "ecg-01",
                "boot_id": "boot-replay",
                "batch_id": 7000 + index,
                "block_seq": 700 + index,
                "wall_ms": start + index * 1_000,
                "fs": 250,
                "samples": struct.pack("<250H", *([3200] * 250)),
                "source": "backfill",
                "created_at_ms": manager.now_ms(),
            }
        )
    store.insert_ecg_blocks(rows)
    assert store.get_event_wave(event["id"]) is None

    response = await client.get(
        f"/api/events/{event['id']}/replay", headers=auth_headers
    )
    assert response.status_code == 200
    body = response.json()
    assert len(body["samples"]) == 2500
    assert body["samples"] == [3200] * 2500
    assert store.get_event_wave(event["id"]) is not None


async def test_events_time_filters_and_state(client, store, auth_headers):
    base = 1_700_000_000_000
    store.insert_event(
        {
            "event_uid": "filter-1",
            "device_id": "ecg-01",
            "kind": "tachy",
            "severity": "high",
            "state": "off",
            "source": "offline",
            "t_start_ms": base,
            "t_end_ms": base + 5_000,
        }
    )
    store.insert_event(
        {
            "event_uid": "filter-2",
            "device_id": "ecg-02",
            "kind": "sos",
            "severity": "critical",
            "state": "on",
            "source": "edge",
            "t_start_ms": base + 60_000,
        }
    )
    overlap = await client.get(
        "/api/devices/ecg-01/events",
        params={"from": (base + 4_000) // 1000, "to": (base + 6_000) // 1000},
        headers=auth_headers,
    )
    assert [item["event_uid"] for item in overlap.json()] == ["filter-1"]

    outside = await client.get(
        "/api/devices/ecg-01/events",
        params={"from": (base + 10_000) // 1000, "to": (base + 20_000) // 1000},
        headers=auth_headers,
    )
    assert outside.json() == []

    state = await client.get(
        "/api/events",
        params={"state": "on", "from": base // 1000 - 10, "to": base // 1000 + 120},
        headers=auth_headers,
    )
    assert [item["event_uid"] for item in state.json()] == ["filter-2"]

    severity = await client.get(
        "/api/events",
        params={"severity": "high", "from": base // 1000 - 10, "to": base // 1000 + 120},
        headers=auth_headers,
    )
    assert [item["event_uid"] for item in severity.json()] == ["filter-1"]


async def test_csv_export_bom_and_fields(client, store, auth_headers):
    base = 1_700_000_000_000
    store.insert_vitals(
        [
            {
                "device_id": "ecg-01",
                "t_ms": base,
                "hr": 74,
                "rr_ms": 810,
                "sqi": 96,
                "rhythm_code": 1,
                "posture": "sitting",
                "motion_score": 8,
                "temp_c": 24.6,
                "humi_pct": 52.3,
                "press_hpa": 1013.2,
                "lux": 320,
                "env_level": "comfort",
                "net": "4g",
                "source": "live",
            }
        ]
    )
    response = await client.get(
        "/api/devices/ecg-01/export.csv",
        params={"from": (base // 1000) - 1, "to": (base // 1000) + 1},
        headers=auth_headers,
    )
    assert response.status_code == 200
    assert response.content.startswith(b"\xef\xbb\xbf")
    text = response.content.decode("utf-8-sig")
    lines = text.strip().splitlines()
    assert lines[0] == (
        "timestamp_ms,iso_time,device,hr_bpm,rr_ms,sqi,posture,motion_score,"
        "temp_c,humi_pct,press_hpa,lux,env_level,net,source"
    )
    assert str(base) in lines[1]
    assert "ecg-01" in lines[1]
    assert "live" in lines[1]
    assert "attachment" in response.headers["content-disposition"]


async def test_links_endpoint_returns_backfill_records(
    client, store, auth_headers
):
    store.insert_link_log(
        "ecg-01",
        ts_ms=1000,
        event="backfill_start",
        batch_id=7,
        pending_blocks=50,
    )
    store.insert_link_log(
        "ecg-01",
        ts_ms=2000,
        event="backfill_complete",
        batch_id=7,
        blocks=50,
        pending_blocks=0,
        detail={"sync_pct": 100.0},
    )
    response = await client.get(
        "/api/devices/ecg-01/links", headers=auth_headers
    )
    assert response.status_code == 200
    rows = response.json()
    assert [row["event"] for row in rows] == ["backfill_complete", "backfill_start"]
    assert rows[0]["blocks"] == 50
    assert rows[0]["detail"]["sync_pct"] == 100.0
    assert rows[1]["pending_blocks"] == 50
    for key in (
        "id",
        "device_id",
        "ts_ms",
        "event",
        "batch_id",
        "blocks",
        "pending_blocks",
        "detail",
    ):
        assert key in rows[0]


async def test_unknown_devices_and_events_404(client, auth_headers):
    for path in (
        "/api/devices/nope",
        "/api/devices/nope/vitals",
        "/api/devices/nope/events",
        "/api/devices/nope/config",
        "/api/devices/nope/cmds",
        "/api/devices/nope/links",
        "/api/devices/nope/export.csv",
    ):
        response = await client.get(path, headers=auth_headers)
        assert response.status_code == 404, path

    missing_replay = await client.get(
        "/api/events/999999/replay", headers=auth_headers
    )
    assert missing_replay.status_code == 404


async def test_active_events_in_snapshot(client, manager, store, auth_headers):
    base = 1_700_000_000_000
    event = store.insert_event(
        {
            "event_uid": "active-1",
            "device_id": "ecg-01",
            "kind": "brady",
            "severity": "high",
            "state": "on",
            "source": "edge",
            "t_start_ms": base,
        }
    )
    session = manager.get("ecg-01")
    session.active_events[event["id"]] = event
    session.recompute_alarms()

    detail = await client.get("/api/devices/ecg-01", headers=auth_headers)
    assert detail.json()["active_alarm_count"] == 1
    assert detail.json()["highest_severity"] == "high"
    assert detail.json()["active_events"][0]["event_uid"] == "active-1"

    status = await client.get(
        "/api/status", params={"device": "ecg-01"}, headers=auth_headers
    )
    assert status.json()["active_alarm_count"] == 1
