from __future__ import annotations

import json

from app.models import default_config
from tools.remove_wifi import migrate


def test_remove_wifi_data_preserves_monitoring_records(store):
    store.ensure_device("ecg-migration", "Migration bed", default_config())
    for table, columns in {
        "devices": ("last_net",),
        "link_logs": ("net", "from_net", "to_net", "reason"),
    }.items():
        for column in columns:
            store._execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT")

    config = {**default_config(), "cfg_ver": 3, "net_policy": "auto"}
    store._execute(
        """UPDATE devices SET last_net = ?, capabilities_json = ?, desired_json = ?,
           reported_json = ? WHERE device_id = ?""",
        ("wifi", '["ecg","wifi","4g"]', json.dumps(config), json.dumps(config), "ecg-migration"),
    )
    store._execute(
        """INSERT INTO vitals_ts (device_id, t_ms, hr, net) VALUES
           ('ecg-migration', 1000, 72, 'wifi'), ('ecg-migration', 2000, 74, '4g')"""
    )
    store._execute(
        """INSERT INTO events (device_id, kind, severity, t_start_ms) VALUES
           ('ecg-migration', 'net_switch', 'info', 1000), ('ecg-migration', 'sos', 'critical', 2000)"""
    )
    store._execute(
        """INSERT INTO cmd_logs (device_id, op, params_json) VALUES
           ('ecg-migration', 'set_net', '{}'), ('ecg-migration', 'set_cfg', ?)""",
        (json.dumps(config),),
    )
    store.insert_link_log("ecg-migration", ts_ms=1000, event="switch")
    store.insert_link_log("ecg-migration", ts_ms=2000, event="backfill_complete", blocks=10)

    preview = migrate(store)
    assert preview == {
        "events": 1, "cmd_logs": 2, "link_logs": 1, "vitals_ts": 1,
        "devices": 1, "columns": 5,
    }
    assert store.get_device("ecg-migration")["last_net"] == "wifi"
    assert migrate(store, apply=True) == preview
    assert not any(migrate(store, apply=True).values())

    device = store.get_device("ecg-migration")
    assert "last_net" not in device
    assert json.loads(device["capabilities_json"]) == ["ecg", "4g"]
    assert json.loads(device["desired_json"]) == json.loads(device["reported_json"]) == {
        **default_config(), "cfg_ver": 3,
    }
    vitals = store._query("SELECT hr, net FROM vitals_ts ORDER BY t_ms")
    assert vitals == [{"hr": 72, "net": None}, {"hr": 74, "net": "4g"}]
    assert store._query("SELECT kind FROM events") == [{"kind": "sos"}]
    assert [row["op"] for row in store.list_cmds("ecg-migration")] == ["set_cfg"]
    assert store.list_link_logs("ecg-migration")[0]["blocks"] == 10
