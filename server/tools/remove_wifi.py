"""Remove persisted data for the retired Wi-Fi link from an existing database.

Run with the backend stopped and a backup available. Without --apply this
reports the affected rows and columns. The migration can be run again safely.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from typing import Any, Callable

from app.config import Settings
from app.store import Store


OBSOLETE_COLUMNS = {
    "devices": ("last_net",),
    "link_logs": ("net", "from_net", "to_net", "reason"),
}

JSON_ROWS = {
    "devices": (
        "device_id",
        ("capabilities_json", "desired_json", "reported_json"),
        "capabilities_json LIKE ? OR desired_json LIKE ? OR reported_json LIKE ?",
        ('%"wifi"%', '%"net_policy"%', '%"net_policy"%'),
    ),
    "cmd_logs": ("cmd_id", ("params_json",), "params_json LIKE ?", ('%"net_policy"%',)),
    "alarm_rules": (
        "id",
        ("conditions_json", "logic", "enabled", "title_template", "message_template"),
        "conditions_json LIKE ? OR conditions_json LIKE ? OR title_template LIKE ? OR message_template LIKE ?",
        ('%"net"%', '%"net_switch"%', "%#NET#%", "%#NET#%"),
    ),
    "notify_channels": (
        "id",
        ("url", "request_headers_json", "request_body"),
        "url LIKE ? OR request_headers_json LIKE ? OR request_body LIKE ?",
        ("%#NET#%", "%#NET#%", "%#NET#%"),
    ),
    "events": (
        "id", ("meta_json",), "source = 'rule' AND (meta_json LIKE ? OR meta_json LIKE ? OR meta_json LIKE ?)",
        ('%"net"%', '%"net_switch"%', "%#NET#%"),
    ),
}


def _clean_conditions(conditions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    cleaned = []
    for condition in conditions:
        metric = condition.get("metric")
        if metric == "net":
            continue
        if metric == "event_kind":
            value = condition.get("value")
            if condition.get("op") == "in" and isinstance(value, list):
                remaining = [kind for kind in value if kind != "net_switch"]
                if not remaining:
                    continue
                condition = {**condition, "value": remaining}
            elif value == "net_switch":
                continue
        cleaned.append(condition)
    return cleaned


def _rewrite_json(raw: str | None, transform: Callable[[Any], Any]) -> str | None:
    if raw is None:
        return None
    value = json.loads(raw)
    if value is None:
        return raw
    cleaned = transform(value)
    return raw if cleaned == value else json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))


def _remove_policy(value: dict[str, Any]) -> dict[str, Any]:
    return {key: item for key, item in value.items() if key != "net_policy"}


def _clean_rule_event(meta: dict[str, Any]) -> dict[str, Any]:
    cleaned = dict(meta)
    if isinstance(meta.get("conditions"), list):
        cleaned["conditions"] = _clean_conditions(meta["conditions"])
    if isinstance(meta.get("metrics"), dict):
        cleaned["metrics"] = {key: value for key, value in meta["metrics"].items() if key != "net"}
    if isinstance(meta.get("message"), str):
        cleaned["message"] = _replace_token(meta["message"])
    return cleaned


def _replace_token(text: str | None) -> str | None:
    return text.replace("#NET#", "4G") if text is not None else None


def _changes(table: str, row: dict[str, Any]) -> dict[str, Any] | None:
    if table == "devices":
        cleaned = {
            "capabilities_json": _rewrite_json(row["capabilities_json"], lambda caps: [c for c in caps if c != "wifi"]),
            "desired_json": _rewrite_json(row["desired_json"], _remove_policy),
            "reported_json": _rewrite_json(row["reported_json"], _remove_policy),
        }
    elif table == "cmd_logs":
        cleaned = {"params_json": _rewrite_json(row["params_json"], _remove_policy)}
    elif table == "alarm_rules":
        conditions = json.loads(row["conditions_json"] or "[]")
        valid = _clean_conditions(conditions)
        if conditions and not valid:
            return None
        cleaned = {
            "conditions_json": _rewrite_json(row["conditions_json"], _clean_conditions),
            "title_template": _replace_token(row["title_template"]),
            "message_template": _replace_token(row["message_template"]),
        }
        # Removing a required condition could broaden the trigger. Keep the
        # remaining rule available for review, with automatic firing disabled.
        if row["logic"] == "AND" and len(valid) < len(conditions):
            cleaned["enabled"] = 0
    elif table == "notify_channels":
        cleaned = {key: _replace_token(row[key]) for key in ("url", "request_headers_json", "request_body")}
    else:
        cleaned = {"meta_json": _rewrite_json(row["meta_json"], _clean_rule_event)}
    return {key: value for key, value in cleaned.items() if row[key] != value}


def migrate(store: Store, *, apply: bool = False) -> dict[str, int]:
    """Scope updates to old link data and leave the associated measurements intact."""
    conn = store._conn
    cursor = conn.cursor()
    report: Counter[str] = Counter()

    def run(sql: str, params: tuple[Any, ...] = ()) -> None:
        cursor.execute(store._adapt(sql), params)

    def rows(sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        run(sql, params)
        return [dict(row) for row in cursor.fetchall()]

    try:
        if store.dialect == "mysql":
            run("START TRANSACTION" if apply else "START TRANSACTION READ ONLY")
        else:
            run("BEGIN IMMEDIATE" if apply else "BEGIN")
        for table, predicate, params, update in (
            ("events", "kind = ?", ("net_switch",), "DELETE FROM events"),
            ("cmd_logs", "op = ?", ("set_net",), "DELETE FROM cmd_logs"),
            ("link_logs", "event_type IN (?, ?)", ("switch", "net_switch"), "DELETE FROM link_logs"),
            ("vitals_ts", "net <> ?", ("4g",), "UPDATE vitals_ts SET net = NULL"),
        ):
            if apply:
                run(f"{update} WHERE {predicate}", params)
                report[table] += cursor.rowcount
            else:
                report[table] += rows(f"SELECT COUNT(*) AS count FROM {table} WHERE {predicate}", params)[0]["count"]

        for table, (key, fields, predicate, params) in JSON_ROWS.items():
            for row in rows(f"SELECT {key}, {', '.join(fields)} FROM {table} WHERE {predicate}", params):
                changes = _changes(table, row)
                if changes is None:
                    if apply:
                        run(f"DELETE FROM {table} WHERE {key} = ?", (row[key],))
                    report["rules_deleted"] += 1
                elif changes:
                    if apply:
                        assignments = ", ".join(f"{field} = ?" for field in changes)
                        run(f"UPDATE {table} SET {assignments} WHERE {key} = ?", (*changes.values(), row[key]))
                    report[table] += 1

        for table, obsolete in OBSOLETE_COLUMNS.items():
            if store.dialect == "mysql":
                columns = {row["Field"] for row in rows(f"SHOW COLUMNS FROM {table}")}
            else:
                columns = {row["name"] for row in rows(f"PRAGMA table_info({table})")}
            for column in obsolete:
                if column not in columns:
                    continue
                if apply and store.dialect == "sqlite":
                    run(f"ALTER TABLE {table} DROP COLUMN {column}")
                report["columns"] += 1
        conn.commit()

        # MariaDB/MySQL implicitly commits DDL. Apply it after the data
        # transaction, one table at a time, and skip already removed columns.
        if apply and store.dialect == "mysql":
            for table, obsolete in OBSOLETE_COLUMNS.items():
                columns = {row["Field"] for row in rows(f"SHOW COLUMNS FROM {table}")}
                drops = ", ".join(f"DROP COLUMN {column}" for column in obsolete if column in columns)
                if drops:
                    run(f"ALTER TABLE {table} {drops}")
        return dict(report)
    except Exception:
        conn.rollback()
        raise
    finally:
        cursor.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="apply the migration")
    args = parser.parse_args()
    settings = Settings.load()
    store = Store(settings.db_url, base_dir=settings.base_dir)
    try:
        print(json.dumps(migrate(store, apply=args.apply), sort_keys=True))
    finally:
        store.close()


if __name__ == "__main__":
    main()
