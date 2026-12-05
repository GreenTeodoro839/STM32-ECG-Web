from __future__ import annotations

import struct

import pytest

from app.models import default_config
from app.store import Store


@pytest.fixture
def db(tmp_path):
    store = Store(f"sqlite:///{(tmp_path / 'store.db').as_posix()}", base_dir=tmp_path)
    store.init_schema()
    yield store
    store.close()


def test_ensure_device_and_names(db: Store):
    row = db.ensure_device("ecg-01", "01床", default_config())
    assert row["device_id"] == "ecg-01"
    assert row["bed_name"] == "01床"
    assert row["desired_json"]
    # idempotent and does not overwrite names
    db.set_device_names("ecg-01", "01床 · 心内监护", "术后观察")
    row = db.ensure_device("ecg-01", "ignored", default_config())
    assert row["bed_name"] == "01床 · 心内监护"
    assert row["patient_note"] == "术后观察"
    assert [item["device_id"] for item in db.list_devices()] == ["ecg-01"]


def test_device_hello_and_config_shadow(db: Store):
    db.ensure_device("ecg-01", "01床", default_config())
    db.update_device_hello(
        "ecg-01",
        boot_id="boot-a",
        fw="2.0.0",
        fs=250,
        n=50,
        capabilities=["ecg", "sos"],
        net="wifi",
        last_seen_ms=123456,
    )
    db.update_desired_config("ecg-01", {**default_config(), "cfg_ver": 3})
    db.update_reported_config("ecg-01", {**default_config(), "cfg_ver": 2})
    row = db.get_device("ecg-01")
    assert row["boot_id"] == "boot-a"
    assert row["last_net"] == "wifi"
    assert row["last_seen_ms"] == 123456
    assert '"cfg_ver":3' in row["desired_json"].replace(" ", "")
    assert '"cfg_ver":2' in row["reported_json"].replace(" ", "")


def test_vitals_insert_dedupe_and_query(db: Store):
    db.ensure_device("ecg-01", "01床", default_config())
    base = {
        "device_id": "ecg-01",
        "t_ms": 10_000,
        "hr": 72,
        "rr_ms": 830,
        "sqi": 95,
        "rhythm_code": 1,
        "posture": "sitting",
        "motion_score": 5,
        "temp_c": 24.5,
        "humi_pct": 51.2,
        "press_hpa": 1013.0,
        "lux": 300,
        "env_level": "comfort",
        "net": "wifi",
        "source": "live",
    }
    assert db.insert_vitals([base]) == 1
    db.insert_vitals([base])  # duplicate (device, t, source) is ignored
    db.insert_vitals([{**base, "t_ms": 11_000, "hr": 75}])
    db.insert_vitals([{**base, "t_ms": 9_000, "hr": 70}])
    db.insert_vitals([{**base, "t_ms": 10_000, "source": "backfill"}])

    rows = db.query_vitals("ecg-01", 0, 20_000, limit=100)
    assert [row["t_ms"] for row in rows] == [9_000, 10_000, 10_000, 11_000]
    assert [row["source"] for row in rows] == ["live", "live", "backfill", "live"]
    assert len(db.query_vitals("ecg-01", 0, 20_000, limit=2)) == 2
    # limit keeps the newest rows
    assert [row["t_ms"] for row in db.query_vitals("ecg-01", 0, 20_000, limit=2)] == [
        10_000,
        11_000,
    ]


def _event(**overrides):
    data = {
        "event_uid": "boot-a-0001",
        "device_id": "ecg-01",
        "kind": "fall",
        "severity": "critical",
        "title": "跌倒",
        "state": "on",
        "source": "edge",
        "t_start_ms": 10_000,
        "t_end_ms": None,
        "hr_trigger": 120,
        "hr_min": 110,
        "hr_max": 130,
        "meta": {"impact_g": 3.4},
        "fs": 250,
        "acc_fs": 25,
        "acc_mag_g": [1.0, 3.4, 1.0],
    }
    data.update(overrides)
    return data


def test_event_crud_filters_and_ack(db: Store):
    db.ensure_device("ecg-01", "01床", default_config())
    fall = db.insert_event(_event())
    brady = db.insert_event(
        _event(
            event_uid="boot-a-0002",
            kind="brady",
            severity="high",
            t_start_ms=20_000,
            meta={},
            acc_fs=None,
            acc_mag_g=None,
        )
    )
    assert fall["has_wave"] in (0, False)
    assert db.get_event(fall["id"])["kind"] == "fall"
    assert db.get_event_by_uid("boot-a-0002")["kind"] == "brady"
    # Duplicate event_uid returns the existing row instead of failing.
    assert db.insert_event(_event())["id"] == fall["id"]

    assert [row["id"] for row in db.list_active_events("ecg-01")] == [
        brady["id"],
        fall["id"],
    ]
    assert [row["id"] for row in db.list_events(kind="brady")] == [brady["id"]]
    assert [row["id"] for row in db.list_events(severity="critical")] == [fall["id"]]
    assert db.list_events(from_ms=15_000, to_ms=25_000)[0]["id"] == brady["id"]

    wave = struct.pack("<4H", 1, 2, 3, 4)
    db.update_event_wave(fall["id"], 250, wave)
    updated = db.get_event(fall["id"])
    assert updated["has_wave"] in (1, True)
    assert db.get_event_wave(fall["id"]) == wave

    db.close_event(fall["id"], 30_000)
    closed = db.get_event(fall["id"])
    assert closed["state"] == "off"
    assert closed["t_end_ms"] == 30_000
    assert [row["id"] for row in db.list_active_events("ecg-01")] == [brady["id"]]

    acked = db.ack_event(brady["id"], "值班护士", "已处理", 25_000)
    assert acked["ack_by"] == "值班护士"
    assert acked["ack_at_ms"] == 25_000
    assert acked["ack_note"] == "已处理"


def test_events_needing_wave_detection(db: Store):
    db.ensure_device("ecg-01", "01床", default_config())
    fall = db.insert_event(_event())
    db.insert_event(
        _event(event_uid="boot-a-0002", kind="symptom", t_start_ms=50_000)
    )
    needing = db.list_events_needing_wave("ecg-01", 5_000, 15_000)
    assert [row["id"] for row in needing] == [fall["id"]]
    assert db.list_events_needing_wave("ecg-01", 5_000, 9_000) == []
    db.update_event_wave(fall["id"], 250, struct.pack("<2H", 1, 2))
    assert db.list_events_needing_wave("ecg-01", 5_000, 15_000) == []


def test_command_audit_roundtrip(db: Store):
    db.ensure_device("ecg-01", "01床", default_config())
    row = db.create_cmd(
        "ecg-01",
        "set_cfg",
        {"cfg_ver": 4},
        "值班护士",
        status="pending",
        sent_at_ms=1000,
    )
    cmd_id = int(row["cmd_id"])
    assert row["status"] == "pending"
    db.update_cmd(
        cmd_id,
        status="acked",
        rtt_ms=76,
        acked_at_ms=1200,
        message="applied",
        cfg_ver=4,
        saved_eeprom=True,
    )
    loaded = db.get_cmd(cmd_id)
    assert loaded["status"] == "acked"
    assert loaded["rtt_ms"] == 76
    assert loaded["saved_eeprom"] == 1
    assert db.list_cmds("ecg-01")[0]["cmd_id"] == cmd_id
    assert db.list_cmds("ecg-02") == []


def test_link_logs_update_and_alias(db: Store):
    db.ensure_device("ecg-01", "01床", default_config())
    log_id = db.insert_link_log(
        "ecg-01",
        ts_ms=1000,
        event="switch",
        net="4g",
        from_net="wifi",
        to_net="4g",
        reason="reconnect",
        detail={"switch_ms": 840},
    )
    assert log_id is not None
    db.update_link_log(log_id, reason="pong_timeout", detail_json='{"x":1}')
    db.insert_link_log(
        "ecg-01",
        ts_ms=2000,
        event="backfill_complete",
        batch_id=12,
        blocks=50,
        pending_blocks=0,
    )
    rows = db.list_link_logs("ecg-01")
    assert [row["event"] for row in rows] == ["backfill_complete", "switch"]
    assert rows[1]["reason"] == "pong_timeout"
    assert rows[1]["from_net"] == "wifi"
    assert rows[1]["to_net"] == "4g"
    assert rows[1]["blocks"] is None


def test_schema_is_idempotent(tmp_path):
    store = Store(f"sqlite:///{(tmp_path / 'x.db').as_posix()}", base_dir=tmp_path)
    store.init_schema()
    store.init_schema()
    store.close()
