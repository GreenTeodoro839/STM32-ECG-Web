"""Synchronous, thread-safe persistence layer (SQLite / MySQL-MariaDB).

All methods are intentionally synchronous so the asyncio layer can call them
through ``asyncio.to_thread`` without blocking the event loop.  A re-entrant
lock serialises access to the underlying connection; MySQL connections are
health-checked with ``ping(reconnect=True)`` before every operation.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import unquote, urlsplit

from .models import WAVE_KINDS

__all__ = ["Store", "DatabaseError", "DuplicateError", "iotda_configured"]


class DatabaseError(RuntimeError):
    pass


class DuplicateError(DatabaseError):
    """Raised when a UNIQUE constraint (username / membership / token) collides."""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def iotda_configured(row: dict[str, Any]) -> bool:
    """A device only counts as IoTDA-enabled when the whole triple is stored."""
    return bool(
        row.get("iotda_host")
        and row.get("iotda_device_id")
        and row.get("iotda_secret")
    )


EVENT_COLUMNS = (
    "id, event_uid, device_id, kind, severity, title, state, source, "
    "t_start_ms, t_end_ms, hr_trigger, hr_min, hr_max, meta_json, fs, "
    "acc_fs, acc_json, ack_by, ack_at_ms, ack_note, boot_id, orig_tick_ms, "
    "created_at_ms, updated_at_ms, (wave IS NOT NULL) AS has_wave"
)

VITAL_COLUMNS = (
    "device_id, t_ms, hr, rr_ms, sqi, rhythm_code, posture, motion_score, "
    "temp_c, humi_pct, press_hpa, lux, env_level, net, source, created_at_ms"
)


class Store:
    """A tiny cross-dialect DAO used by the session/API layers."""

    def __init__(self, db_url: str, base_dir: str | Path | None = None) -> None:
        self.db_url = db_url
        self.base_dir = Path(base_dir) if base_dir is not None else Path.cwd()
        self.dialect = "sqlite"
        self._lock = threading.RLock()
        self._conn: Any = None
        self._connect()

    # ------------------------------------------------------------------ #
    # connection handling
    # ------------------------------------------------------------------ #
    def _connect(self) -> None:
        url = self.db_url.strip()
        if url.startswith("sqlite"):
            self.dialect = "sqlite"
            raw = url
            for prefix in ("sqlite:///", "sqlite://"):
                if raw.startswith(prefix):
                    raw = raw[len(prefix) :]
                    break
            if raw in ("", ":memory:"):
                path = ":memory:"
            else:
                candidate = Path(raw)
                if not candidate.is_absolute():
                    candidate = self.base_dir / candidate
                candidate.parent.mkdir(parents=True, exist_ok=True)
                path = str(candidate)
            conn = sqlite3.connect(
                path, check_same_thread=False, timeout=30.0
            )
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys=ON")
            try:
                if path != ":memory:":
                    conn.execute("PRAGMA journal_mode=WAL")
            except sqlite3.DatabaseError:
                pass
            # WAL + synchronous=NORMAL is crash-safe at the database level and
            # avoids an fsync per commit; at 5 Hz live block commits that
            # matters far more than the theoretical last-transaction loss.
            try:
                conn.execute("PRAGMA synchronous=NORMAL")
            except sqlite3.DatabaseError:
                pass
            self._conn = conn
            return

        if url.startswith(("mysql://", "mysql+pymysql://", "mariadb://")):
            try:
                import pymysql
                from pymysql.cursors import DictCursor
            except ImportError as exc:  # pragma: no cover - dependency installed
                raise DatabaseError(
                    "PyMySQL is required for MySQL/MariaDB databases"
                ) from exc
            normalized = (
                url.replace("mysql+pymysql://", "mysql://").replace(
                    "mariadb://", "mysql://"
                )
            )
            parts = urlsplit(normalized)
            if not parts.hostname:
                raise DatabaseError(f"invalid MySQL URL: {url!r}")
            database = unquote(parts.path.lstrip("/"))
            if not database:
                raise DatabaseError("MySQL URL must include a database name")
            self.dialect = "mysql"
            self._pymysql = pymysql
            self._conn = pymysql.connect(
                host=parts.hostname,
                port=parts.port or 3306,
                user=unquote(parts.username or ""),
                password=unquote(parts.password or ""),
                database=database,
                charset="utf8mb4",
                autocommit=True,
                cursorclass=DictCursor,
                connect_timeout=10,
                read_timeout=30,
                write_timeout=30,
            )
            return

        raise DatabaseError(
            "ECG_DB_URL must start with sqlite:/// or mysql:// "
            f"(got {self.db_url!r})"
        )

    def _ensure_alive(self) -> None:
        if self.dialect == "mysql":
            self._conn.ping(reconnect=True)

    def _adapt(self, sql: str) -> str:
        return sql.replace("?", "%s") if self.dialect == "mysql" else sql

    def _execute(self, sql: str, params: Iterable[Any] = ()) -> int | None:
        with self._lock:
            self._ensure_alive()
            cursor = self._conn.cursor()
            try:
                cursor.execute(self._adapt(sql), tuple(params))
                last_id = getattr(cursor, "lastrowid", None)
                if self.dialect == "sqlite":
                    self._conn.commit()
                return last_id
            except Exception:
                if self.dialect == "sqlite":
                    self._conn.rollback()
                raise
            finally:
                try:
                    cursor.close()
                except Exception:
                    pass

    def _executemany(self, sql: str, rows: Iterable[Iterable[Any]]) -> None:
        with self._lock:
            self._ensure_alive()
            cursor = self._conn.cursor()
            try:
                cursor.executemany(self._adapt(sql), [tuple(r) for r in rows])
                if self.dialect == "sqlite":
                    self._conn.commit()
            except Exception:
                if self.dialect == "sqlite":
                    self._conn.rollback()
                raise
            finally:
                try:
                    cursor.close()
                except Exception:
                    pass

    def _execute_rowcount(self, sql: str, params: Iterable[Any] = ()) -> int:
        """Execute a statement and return the number of affected rows."""
        with self._lock:
            self._ensure_alive()
            cursor = self._conn.cursor()
            try:
                cursor.execute(self._adapt(sql), tuple(params))
                count = int(getattr(cursor, "rowcount", 0) or 0)
                if self.dialect == "sqlite":
                    self._conn.commit()
                return count
            except Exception:
                if self.dialect == "sqlite":
                    self._conn.rollback()
                raise
            finally:
                try:
                    cursor.close()
                except Exception:
                    pass

    def _query(self, sql: str, params: Iterable[Any] = ()) -> list[dict[str, Any]]:
        with self._lock:
            self._ensure_alive()
            cursor = self._conn.cursor()
            try:
                cursor.execute(self._adapt(sql), tuple(params))
                rows = cursor.fetchall()
            finally:
                try:
                    cursor.close()
                except Exception:
                    pass
        return [dict(row) for row in rows]

    def _query_one(self, sql: str, params: Iterable[Any] = ()) -> dict[str, Any] | None:
        rows = self._query(sql, params)
        return rows[0] if rows else None

    @property
    def _ignore(self) -> str:
        return "INSERT IGNORE" if self.dialect == "mysql" else "INSERT OR IGNORE"

    @property
    def _pk(self) -> str:
        if self.dialect == "mysql":
            return "BIGINT PRIMARY KEY AUTO_INCREMENT"
        return "INTEGER PRIMARY KEY AUTOINCREMENT"

    @property
    def _suffix(self) -> str:
        return " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4" if self.dialect == "mysql" else ""

    # ------------------------------------------------------------------ #
    # schema
    # ------------------------------------------------------------------ #
    def init_schema(self) -> None:
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS devices (
                device_id VARCHAR(64) NOT NULL PRIMARY KEY,
                bed_name VARCHAR(128) NOT NULL DEFAULT '',
                patient_note VARCHAR(512) NOT NULL DEFAULT '',
                device_token VARCHAR(64),
                owner_user_id BIGINT,
                fw VARCHAR(32),
                fs INTEGER,
                n INTEGER,
                boot_id VARCHAR(64),
                capabilities_json TEXT,
                desired_json TEXT,
                reported_json TEXT,
                iotda_host VARCHAR(128) NOT NULL DEFAULT '',
                iotda_port INTEGER NOT NULL DEFAULT 1883,
                iotda_device_id VARCHAR(128) NOT NULL DEFAULT '',
                iotda_secret VARCHAR(128) NOT NULL DEFAULT '',
                last_seen_ms BIGINT NOT NULL DEFAULT 0,
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                updated_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        self._ensure_device_columns()
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS vitals_ts (
                id {self._pk},
                device_id VARCHAR(64) NOT NULL,
                t_ms BIGINT NOT NULL,
                hr INTEGER,
                rr_ms INTEGER,
                sqi INTEGER,
                rhythm_code INTEGER,
                posture VARCHAR(16),
                motion_score INTEGER,
                temp_c DOUBLE,
                humi_pct DOUBLE,
                press_hpa DOUBLE,
                lux INTEGER,
                env_level VARCHAR(16),
                net VARCHAR(8),
                source VARCHAR(16) NOT NULL DEFAULT 'live',
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                UNIQUE (device_id, t_ms, source)
            ){self._suffix}
            """
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS events (
                id {self._pk},
                event_uid VARCHAR(128) UNIQUE,
                device_id VARCHAR(64) NOT NULL,
                kind VARCHAR(32) NOT NULL,
                severity VARCHAR(16) NOT NULL,
                title VARCHAR(255),
                state VARCHAR(8) NOT NULL DEFAULT 'on',
                source VARCHAR(16) NOT NULL DEFAULT 'edge',
                t_start_ms BIGINT NOT NULL,
                t_end_ms BIGINT,
                hr_trigger INTEGER,
                hr_min INTEGER,
                hr_max INTEGER,
                meta_json TEXT,
                fs INTEGER,
                wave BLOB,
                acc_fs INTEGER,
                acc_json TEXT,
                ack_by VARCHAR(64),
                ack_at_ms BIGINT,
                ack_note VARCHAR(512),
                boot_id VARCHAR(64) NOT NULL DEFAULT '',
                orig_tick_ms BIGINT,
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                updated_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS ecg_blocks (
                id {self._pk},
                device_id VARCHAR(64) NOT NULL,
                boot_id VARCHAR(64) NOT NULL DEFAULT '',
                batch_id BIGINT NOT NULL DEFAULT 0,
                block_seq BIGINT NOT NULL,
                wall_ms BIGINT NOT NULL,
                orig_tick_ms BIGINT NOT NULL DEFAULT 0,
                fs INTEGER NOT NULL,
                samples BLOB NOT NULL,
                source VARCHAR(16) NOT NULL DEFAULT 'live',
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                UNIQUE (device_id, boot_id, block_seq)
            ){self._suffix}
            """
        )
        # Databases created before the tick-axis release can be upgraded in
        # place; a rebuilt database gets the columns from CREATE TABLE above.
        self._ensure_columns(
            "events",
            (
                ("boot_id", "VARCHAR(64) NOT NULL DEFAULT ''"),
                ("orig_tick_ms", "BIGINT"),
            ),
        )
        self._ensure_columns(
            "ecg_blocks",
            (("orig_tick_ms", "BIGINT NOT NULL DEFAULT 0"),),
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS cmd_logs (
                cmd_id {self._pk},
                device_id VARCHAR(64) NOT NULL,
                op VARCHAR(24) NOT NULL,
                params_json TEXT,
                `operator` VARCHAR(64),
                status VARCHAR(16) NOT NULL DEFAULT 'pending',
                rtt_ms INTEGER,
                sent_at_ms BIGINT,
                acked_at_ms BIGINT,
                message VARCHAR(255),
                cfg_ver INTEGER,
                saved_eeprom INTEGER,
                created_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS link_logs (
                id {self._pk},
                device_id VARCHAR(64) NOT NULL,
                ts_ms BIGINT NOT NULL,
                event_type VARCHAR(24) NOT NULL,
                batch_id BIGINT,
                blocks INTEGER,
                pending_blocks INTEGER,
                detail_json TEXT,
                created_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        # -- accounts & per-device RBAC -------------------------------- #
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS users (
                id {self._pk},
                username VARCHAR(32) NOT NULL UNIQUE,
                password_hash VARCHAR(255) NOT NULL,
                display_name VARCHAR(64) NOT NULL DEFAULT '',
                is_admin INTEGER NOT NULL DEFAULT 0,
                created_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS device_members (
                device_id VARCHAR(64) NOT NULL,
                user_id BIGINT NOT NULL,
                `role` VARCHAR(16) NOT NULL DEFAULT 'viewer',
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                PRIMARY KEY (device_id, user_id)
            ){self._suffix}
            """
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS device_shares (
                id {self._pk},
                device_id VARCHAR(64) NOT NULL,
                token VARCHAR(64) NOT NULL UNIQUE,
                label VARCHAR(128) NOT NULL DEFAULT '',
                created_by VARCHAR(32),
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                expires_at_ms BIGINT,
                revoked INTEGER NOT NULL DEFAULT 0,
                view_count INTEGER NOT NULL DEFAULT 0,
                last_viewed_at_ms BIGINT
            ){self._suffix}
            """
        )
        # -- alarm rules (event push / offline guard) & notification channels #
        # The rule engine no longer evaluates metric conditions.  A database
        # created by an older release is rebuilt per the no-compatibility
        # policy: dropping the table is safe because rules are pure
        # notification policy and can be re-created from the presets.
        self._drop_legacy_alarm_rules()
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS alarm_rules (
                id {self._pk},
                device_id VARCHAR(64) NOT NULL,
                name VARCHAR(128) NOT NULL,
                preset_key VARCHAR(64),
                enabled INTEGER NOT NULL DEFAULT 1,
                severity VARCHAR(16) NOT NULL DEFAULT 'warn',
                trigger_type VARCHAR(16) NOT NULL DEFAULT 'event',
                event_kinds_json TEXT,
                offline_s INTEGER,
                cooldown_s INTEGER NOT NULL DEFAULT 60,
                notify_on_recover INTEGER NOT NULL DEFAULT 0,
                title_template VARCHAR(255),
                message_template TEXT,
                channel_ids_json TEXT,
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                updated_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS notify_channels (
                id {self._pk},
                owner_user_id BIGINT NOT NULL,
                name VARCHAR(128) NOT NULL,
                preset_key VARCHAR(64),
                enabled INTEGER NOT NULL DEFAULT 1,
                url VARCHAR(1024) NOT NULL,
                request_method VARCHAR(8) NOT NULL DEFAULT 'POST',
                request_type VARCHAR(8) NOT NULL DEFAULT 'json',
                request_headers_json TEXT,
                request_body TEXT,
                verify_tls INTEGER NOT NULL DEFAULT 1,
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                updated_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS notify_logs (
                id {self._pk},
                channel_id BIGINT NOT NULL,
                channel_name VARCHAR(128),
                owner_user_id BIGINT NOT NULL,
                device_id VARCHAR(64),
                rule_name VARCHAR(128),
                title VARCHAR(255),
                ok INTEGER NOT NULL DEFAULT 0,
                status_code INTEGER,
                latency_ms INTEGER,
                response_preview TEXT,
                error TEXT,
                created_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )
        # -- WeChat Mini Program account bindings --------------------------- #
        self._execute(
            f"""
            CREATE TABLE IF NOT EXISTS wechat_bindings (
                id {self._pk},
                user_id BIGINT NOT NULL UNIQUE,
                openid VARCHAR(128) NOT NULL UNIQUE,
                unionid VARCHAR(128),
                push_enabled INTEGER NOT NULL DEFAULT 1,
                last_push_at_ms BIGINT,
                last_push_ok INTEGER,
                last_push_errcode INTEGER,
                last_push_error VARCHAR(255),
                created_at_ms BIGINT NOT NULL DEFAULT 0,
                updated_at_ms BIGINT NOT NULL DEFAULT 0
            ){self._suffix}
            """
        )

        for name, table, cols in (
            ("idx_vitals_device_t", "vitals_ts", "device_id, t_ms"),
            ("idx_events_device_t", "events", "device_id, t_start_ms"),
            ("idx_events_active", "events", "device_id, state, t_end_ms"),
            ("idx_ecg_blocks_device_wall", "ecg_blocks", "device_id, wall_ms"),
            ("idx_ecg_blocks_tick", "ecg_blocks", "device_id, boot_id, orig_tick_ms"),
            ("idx_ecg_blocks_prune", "ecg_blocks", "source, created_at_ms"),
            ("idx_cmd_device", "cmd_logs", "device_id, cmd_id"),
            ("idx_link_device", "link_logs", "device_id, ts_ms"),
            ("idx_devices_owner", "devices", "owner_user_id"),
            ("idx_members_user", "device_members", "user_id"),
            ("idx_shares_device", "device_shares", "device_id"),
            ("idx_rules_device", "alarm_rules", "device_id"),
            ("idx_channels_owner", "notify_channels", "owner_user_id"),
            ("idx_notify_logs_owner", "notify_logs", "owner_user_id, id"),
        ):
            self._create_index(name, table, cols)

    def _drop_legacy_alarm_rules(self) -> None:
        """Drop an ``alarm_rules`` table left by the retired condition engine."""
        try:
            if self.dialect == "mysql":
                rows = self._query("SHOW COLUMNS FROM alarm_rules")
                existing = {str(row.get("Field")) for row in rows}
            else:
                rows = self._query("PRAGMA table_info(alarm_rules)")
                existing = {str(row.get("name")) for row in rows}
        except Exception:
            return
        if existing and "conditions_json" in existing:
            self._execute("DROP TABLE alarm_rules")

    def _ensure_device_columns(self) -> None:
        """Add v2 device columns to databases created by an older release."""
        if self.dialect == "mysql":
            rows = self._query("SHOW COLUMNS FROM devices")
            existing = {str(row.get("Field")) for row in rows}
            additions = {
                "device_token": "VARCHAR(64) NULL",
                "owner_user_id": "BIGINT NULL",
                "iotda_host": "VARCHAR(128) NOT NULL DEFAULT ''",
                "iotda_port": "INTEGER NOT NULL DEFAULT 1883",
                "iotda_device_id": "VARCHAR(128) NOT NULL DEFAULT ''",
                "iotda_secret": "VARCHAR(128) NOT NULL DEFAULT ''",
            }
            for name, ddl in additions.items():
                if name in existing:
                    continue
                try:
                    self._execute(f"ALTER TABLE devices ADD COLUMN {name} {ddl}")
                except Exception as exc:  # MySQL duplicate column 1060
                    message = str(exc).lower()
                    if "1060" in message or "duplicate column" in message:
                        continue
                    raise
            return

        rows = self._query("PRAGMA table_info(devices)")
        existing = {str(row.get("name")) for row in rows}
        for name, ddl in (
            ("device_token", "VARCHAR(64)"),
            ("owner_user_id", "BIGINT"),
            ("iotda_host", "VARCHAR(128) NOT NULL DEFAULT ''"),
            ("iotda_port", "INTEGER NOT NULL DEFAULT 1883"),
            ("iotda_device_id", "VARCHAR(128) NOT NULL DEFAULT ''"),
            ("iotda_secret", "VARCHAR(128) NOT NULL DEFAULT ''"),
        ):
            if name not in existing:
                self._execute(f"ALTER TABLE devices ADD COLUMN {name} {ddl}")

    def _ensure_columns(
        self, table: str, additions: Iterable[tuple[str, str]]
    ) -> None:
        """Add missing columns to ``table`` (no-op on a fresh schema)."""
        if self.dialect == "mysql":
            existing = {
                str(row.get("Field")) for row in self._query(f"SHOW COLUMNS FROM {table}")
            }
        else:
            existing = {
                str(row.get("name"))
                for row in self._query(f"PRAGMA table_info({table})")
            }
        for name, ddl in additions:
            if name in existing:
                continue
            try:
                self._execute(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}")
            except Exception as exc:  # MySQL duplicate column 1060
                message = str(exc).lower()
                if "1060" in message or "duplicate column" in message:
                    continue
                raise

    def _create_index(self, name: str, table: str, columns: str) -> None:
        if self.dialect == "mysql":
            sql = f"CREATE INDEX {name} ON {table} ({columns})"
        else:
            sql = f"CREATE INDEX IF NOT EXISTS {name} ON {table} ({columns})"
        try:
            self._execute(sql)
        except Exception as exc:  # MySQL duplicate index error 1061
            message = str(exc).lower()
            if "already exists" in message or "1061" in message or "duplicate" in message:
                return
            raise

    # ------------------------------------------------------------------ #
    # devices / config shadow
    # ------------------------------------------------------------------ #
    def ensure_device(
        self,
        device_id: str,
        bed_name: str,
        default_config: dict[str, Any],
        *,
        device_token: str | None = None,
        owner_user_id: int | None = None,
    ) -> dict[str, Any]:
        now = _now_ms()
        self._execute(
            f"""
            {self._ignore} INTO devices
                (device_id, bed_name, patient_note, device_token, owner_user_id,
                 capabilities_json, desired_json, reported_json,
                 created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                device_id,
                bed_name,
                "",
                device_token,
                owner_user_id,
                "[]",
                _dumps(default_config),
                None,
                now,
                now,
            ),
        )
        row = self.get_device(device_id)
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError(f"failed to create device {device_id}")
        if not row.get("desired_json"):
            self.update_device_fields(device_id, desired_json=_dumps(default_config))
            row = self.get_device(device_id) or row
        if device_token and not row.get("device_token"):
            self.update_device_fields(device_id, device_token=device_token)
            row = self.get_device(device_id) or row
        return row

    def create_device(
        self,
        device_id: str,
        bed_name: str,
        patient_note: str,
        *,
        default_config: dict[str, Any],
        device_token: str | None = None,
        owner_user_id: int | None = None,
        iotda_host: str = "",
        iotda_port: int = 1883,
        iotda_device_id: str = "",
        iotda_secret: str = "",
    ) -> dict[str, Any]:
        """Insert a brand-new device; raises :class:`DatabaseError` on duplicate."""
        now = _now_ms()
        try:
            last_id = self._execute(
                """
                INSERT INTO devices
                    (device_id, bed_name, patient_note, device_token,
                     owner_user_id, capabilities_json, desired_json,
                     reported_json, iotda_host, iotda_port, iotda_device_id,
                     iotda_secret, created_at_ms, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    device_id,
                    bed_name,
                    patient_note,
                    device_token,
                    owner_user_id,
                    "[]",
                    _dumps(default_config),
                    None,
                    iotda_host,
                    int(iotda_port or 1883),
                    iotda_device_id,
                    iotda_secret,
                    now,
                    now,
                ),
            )
        except Exception as exc:
            raise DatabaseError(f"device {device_id} already exists") from exc
        del last_id  # devices are keyed by device_id, not an auto-increment id
        row = self.get_device(device_id)
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError(f"failed to create device {device_id}")
        return row

    def get_device(self, device_id: str) -> dict[str, Any] | None:
        return self._query_one("SELECT * FROM devices WHERE device_id = ?", (device_id,))

    def list_devices(self) -> list[dict[str, Any]]:
        return self._query("SELECT * FROM devices ORDER BY device_id ASC")

    def update_device_fields(self, device_id: str, **fields: Any) -> None:
        allowed = {
            "bed_name",
            "patient_note",
            "device_token",
            "owner_user_id",
            "fw",
            "fs",
            "n",
            "boot_id",
            "capabilities_json",
            "desired_json",
            "reported_json",
            "last_seen_ms",
            "iotda_host",
            "iotda_port",
            "iotda_device_id",
            "iotda_secret",
        }
        updates = {k: v for k, v in fields.items() if k in allowed}
        if "capabilities" in fields:
            updates["capabilities_json"] = _dumps(fields["capabilities"])
        if not updates:
            return
        updates["updated_at_ms"] = _now_ms()
        assignments = ", ".join(f"{key} = ?" for key in updates)
        params = list(updates.values()) + [device_id]
        self._execute(
            f"UPDATE devices SET {assignments} WHERE device_id = ?", params
        )

    def update_device_hello(
        self,
        device_id: str,
        *,
        boot_id: str,
        fw: str | None,
        fs: int | None,
        n: int | None,
        capabilities: list[str] | None,
        last_seen_ms: int,
    ) -> None:
        fields: dict[str, Any] = {
            "boot_id": boot_id,
            "fw": fw,
            "fs": fs,
            "n": n,
            "last_seen_ms": last_seen_ms,
        }
        if capabilities is not None:
            fields["capabilities"] = capabilities
        self.update_device_fields(device_id, **fields)

    def touch_device(self, device_id: str, last_seen_ms: int) -> None:
        self.update_device_fields(device_id, last_seen_ms=last_seen_ms)

    def set_device_names(
        self, device_id: str, bed_name: str | None, patient_note: str | None
    ) -> None:
        fields: dict[str, Any] = {}
        if bed_name is not None:
            fields["bed_name"] = bed_name
        if patient_note is not None:
            fields["patient_note"] = patient_note
        self.update_device_fields(device_id, **fields)

    def update_desired_config(self, device_id: str, config: dict[str, Any]) -> None:
        self.update_device_fields(device_id, desired_json=_dumps(config))

    def update_reported_config(self, device_id: str, config: dict[str, Any]) -> None:
        self.update_device_fields(device_id, reported_json=_dumps(config))

    # ------------------------------------------------------------------ #
    # vitals time-series
    # ------------------------------------------------------------------ #
    def insert_vitals(self, rows: Iterable[dict[str, Any]]) -> int:
        now = _now_ms()
        values = []
        for row in rows:
            values.append(
                (
                    row.get("device_id"),
                    int(row.get("t_ms") or 0),
                    row.get("hr"),
                    row.get("rr_ms"),
                    row.get("sqi"),
                    row.get("rhythm_code"),
                    row.get("posture"),
                    row.get("motion_score"),
                    row.get("temp_c"),
                    row.get("humi_pct"),
                    row.get("press_hpa"),
                    row.get("lux"),
                    row.get("env_level"),
                    row.get("net"),
                    row.get("source") or "live",
                    int(row.get("created_at_ms") or now),
                )
            )
        if not values:
            return 0
        col_csv = ", ".join(part.strip() for part in VITAL_COLUMNS.split(","))
        sql = (
            f"{self._ignore} INTO vitals_ts ({col_csv}) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        self._executemany(sql, values)
        return len(values)

    def heart_rate_buckets(
        self, device_id: str, start_ms: int, end_ms: int, step_ms: int
    ) -> list[dict[str, Any]]:
        """Group positive readings in [start_ms, end_ms) without loading raw rows."""
        division = "DIV" if self.dialect == "mysql" else "/"
        return self._query(
            f"""
            SELECT (t_ms - ?) {division} ? AS bucket_no, COUNT(*) AS n,
                   SUM(hr) AS total, MIN(hr) AS low_hr, MAX(hr) AS high_hr
            FROM vitals_ts
            WHERE device_id = ? AND t_ms >= ? AND t_ms < ? AND hr > 0
            GROUP BY bucket_no ORDER BY bucket_no
            """,
            (start_ms, step_ms, device_id, start_ms, end_ms),
        )

    def query_vitals(
        self,
        device_id: str,
        from_ms: int,
        to_ms: int,
        limit: int = 3600,
    ) -> list[dict[str, Any]]:
        limit = max(1, int(limit))
        rows = self._query(
            """
            SELECT t_ms, hr, rr_ms, sqi, rhythm_code, posture, motion_score,
                   temp_c, humi_pct, press_hpa, lux, env_level, net, source
            FROM vitals_ts
            WHERE device_id = ? AND t_ms >= ? AND t_ms <= ?
            ORDER BY t_ms DESC, id DESC
            LIMIT ?
            """,
            (device_id, int(from_ms), int(to_ms), limit),
        )
        rows.reverse()
        return rows

    # ------------------------------------------------------------------ #
    # ECG waveform blocks
    # ------------------------------------------------------------------ #
    def insert_ecg_blocks(self, rows: Iterable[dict[str, Any]]) -> int:
        """Persist decoded ECG blocks idempotently.

        ``samples`` is the uint16 little-endian payload stored as a BLOB.
        ``(device_id, boot_id, block_seq)`` is the idempotency key: a
        retransmitted BACKFILL frame or a duplicate live block is ignored
        rather than appended twice.
        """
        now = _now_ms()
        values = []
        for row in rows:
            samples = row.get("samples") or b""
            if isinstance(samples, memoryview):
                samples = samples.tobytes()
            elif isinstance(samples, bytearray):
                samples = bytes(samples)
            if not isinstance(samples, bytes):
                raise TypeError("ecg block samples must be bytes")
            if len(samples) % 2:
                raise ValueError("ecg block samples must contain uint16 values")
            values.append(
                (
                    str(row.get("device_id") or ""),
                    str(row.get("boot_id") or ""),
                    int(row.get("batch_id") or 0),
                    int(row.get("block_seq") or 0),
                    int(row.get("wall_ms") or 0),
                    int(row.get("orig_tick_ms") or 0) & 0xFFFFFFFF,
                    int(row.get("fs") or 250),
                    samples,
                    str(row.get("source") or "backfill"),
                    int(row.get("created_at_ms") or now),
                )
            )
        if not values:
            return 0
        sql = (
            f"{self._ignore} INTO ecg_blocks "
            "(device_id, boot_id, batch_id, block_seq, wall_ms, orig_tick_ms, "
            "fs, samples, source, created_at_ms) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        self._executemany(sql, values)
        return len(values)

    def list_ecg_blocks(
        self, device_id: str, start_ms: int, end_ms: int
    ) -> list[dict[str, Any]]:
        """Return blocks that can contribute samples to ``[start_ms, end_ms]``.

        A block is anchored at its first sample; one block may start before
        ``start_ms`` but still overlap the requested window.  ``LOOKBACK_MS``
        is deliberately larger than the longest supported frame (four
        200 ms blocks at 250 Hz) so the assembler never loses an edge.
        """
        lookback_ms = 5_000
        rows = self._query(
            """
            SELECT device_id, boot_id, batch_id, block_seq, wall_ms,
                   orig_tick_ms, fs, samples, source, created_at_ms
            FROM ecg_blocks
            WHERE device_id = ? AND wall_ms >= ? AND wall_ms <= ?
            ORDER BY wall_ms ASC, id ASC
            """,
            (device_id, int(start_ms) - lookback_ms, int(end_ms)),
        )
        for row in rows:
            samples = row.get("samples")
            if isinstance(samples, memoryview):
                samples = samples.tobytes()
            elif isinstance(samples, bytearray):
                samples = bytes(samples)
            row["samples"] = bytes(samples or b"")
        return rows

    def list_ecg_blocks_by_tick(
        self,
        device_id: str,
        boot_id: str,
        start_tick_ms: int,
        end_tick_ms: int,
    ) -> list[dict[str, Any]]:
        """Return blocks anchored on the device's monotonic tick axis.

        ``orig_tick_ms`` is the first sample's ``HAL_GetTick()`` value, so a
        window is expressed directly in device tick space and is immune to
        cross-session 4G offset jitter.  ``LOOKBACK`` covers a block that
        starts before the window but still contributes samples; the tick
        space is 32-bit wrapping, so a wrapped window becomes two ranges.
        """
        lookback_ms = 5_000
        start = (int(start_tick_ms) - lookback_ms) & 0xFFFFFFFF
        end = int(end_tick_ms) & 0xFFFFFFFF
        if start <= end:
            window = "orig_tick_ms >= ? AND orig_tick_ms <= ?"
        else:
            window = "(orig_tick_ms >= ? OR orig_tick_ms <= ?)"
        rows = self._query(
            f"""
            SELECT device_id, boot_id, batch_id, block_seq, wall_ms,
                   orig_tick_ms, fs, samples, source, created_at_ms
            FROM ecg_blocks
            WHERE device_id = ? AND boot_id = ? AND orig_tick_ms > 0
              AND {window}
            ORDER BY orig_tick_ms ASC, id ASC
            """,
            (device_id, str(boot_id), start, end),
        )
        for row in rows:
            samples = row.get("samples")
            if isinstance(samples, memoryview):
                samples = samples.tobytes()
            elif isinstance(samples, bytearray):
                samples = bytes(samples)
            row["samples"] = bytes(samples or b"")
        return rows

    def prune_ecg_blocks(
        self,
        before_ms: int,
        *,
        source: str | None = None,
        device_id: str | None = None,
    ) -> None:
        """Drop blocks received before ``before_ms`` (retention policy).

        Deletion happens in bounded batches so a large table never holds the
        store lock for the whole sweep.  MySQL needs the extra derived table
        to re-open the target table inside the subquery.
        """
        clauses = ["created_at_ms < ?"]
        params: list[Any] = [int(before_ms)]
        if source is not None:
            clauses.append("source = ?")
            params.append(str(source))
        if device_id is not None:
            clauses.append("device_id = ?")
            params.append(str(device_id))
        where = " AND ".join(clauses)
        if self.dialect == "mysql":
            sql = (
                "DELETE FROM ecg_blocks WHERE id IN ("
                "SELECT id FROM ("
                f"SELECT id FROM ecg_blocks WHERE {where} LIMIT 5000"
                ") AS prune_batch)"
            )
        else:
            sql = (
                "DELETE FROM ecg_blocks WHERE id IN ("
                f"SELECT id FROM ecg_blocks WHERE {where} LIMIT 5000)"
            )
        while True:
            if self._execute_rowcount(sql, params) <= 0:
                break

    def count_ecg_blocks(self, device_id: str | None = None) -> int:
        """Small diagnostic helper used by tests and the store health views."""
        if device_id is None:
            row = self._query_one("SELECT COUNT(*) AS n FROM ecg_blocks")
        else:
            row = self._query_one(
                "SELECT COUNT(*) AS n FROM ecg_blocks WHERE device_id = ?",
                (device_id,),
            )
        return int((row or {}).get("n") or 0)

    # ------------------------------------------------------------------ #
    # events
    # ------------------------------------------------------------------ #
    def insert_event(self, fields: dict[str, Any]) -> dict[str, Any]:
        now = _now_ms()
        event_uid = fields.get("event_uid")
        payload = (
            event_uid,
            fields.get("device_id"),
            fields.get("kind"),
            fields.get("severity"),
            fields.get("title"),
            fields.get("state") or "on",
            fields.get("source") or "edge",
            int(fields.get("t_start_ms") or now),
            fields.get("t_end_ms"),
            fields.get("hr_trigger"),
            fields.get("hr_min"),
            fields.get("hr_max"),
            _dumps(fields.get("meta") or {}),
            fields.get("fs"),
            fields.get("acc_fs"),
            _dumps(fields.get("acc_mag_g")) if fields.get("acc_mag_g") is not None else None,
            fields.get("ack_by"),
            fields.get("ack_at_ms"),
            fields.get("ack_note"),
            str(fields.get("boot_id") or "")[:64],
            (
                int(fields["orig_tick_ms"]) & 0xFFFFFFFF
                if fields.get("orig_tick_ms") is not None
                else None
            ),
            now,
            now,
        )
        sql = """
            INSERT INTO events
                (event_uid, device_id, kind, severity, title, state, source,
                 t_start_ms, t_end_ms, hr_trigger, hr_min, hr_max, meta_json,
                 fs, acc_fs, acc_json, ack_by, ack_at_ms, ack_note,
                 boot_id, orig_tick_ms, created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """
        try:
            last_id = self._execute(sql, payload)
        except Exception:
            if event_uid:
                existing = self.get_event_by_uid(str(event_uid))
                if existing is not None:
                    return existing
            raise
        row = self.get_event(int(last_id)) if last_id else None
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("event insert did not return a row")
        return row

    def get_event(self, event_id: int) -> dict[str, Any] | None:
        return self._query_one(
            f"SELECT {EVENT_COLUMNS} FROM events WHERE id = ?", (int(event_id),)
        )

    def get_event_by_uid(self, event_uid: str) -> dict[str, Any] | None:
        return self._query_one(
            f"SELECT {EVENT_COLUMNS} FROM events WHERE event_uid = ?", (event_uid,)
        )

    def get_event_wave(self, event_id: int) -> bytes | None:
        row = self._query_one("SELECT wave FROM events WHERE id = ?", (int(event_id),))
        if not row or row.get("wave") is None:
            return None
        return bytes(row["wave"])

    def update_event_fields(self, event_id: int, **fields: Any) -> None:
        allowed = {
            "state",
            "t_end_ms",
            "severity",
            "title",
            "hr_trigger",
            "hr_min",
            "hr_max",
            "meta_json",
            "fs",
            "wave",
            "acc_fs",
            "acc_json",
            "ack_by",
            "ack_at_ms",
            "ack_note",
            "boot_id",
            "orig_tick_ms",
        }
        updates = {k: v for k, v in fields.items() if k in allowed}
        if not updates:
            return
        updates["updated_at_ms"] = _now_ms()
        assignments = ", ".join(f"{key} = ?" for key in updates)
        params = list(updates.values()) + [int(event_id)]
        self._execute(f"UPDATE events SET {assignments} WHERE id = ?", params)

    def update_event_wave(
        self, event_id: int, fs: int, wave: bytes, *, overwrite: bool = False
    ) -> bool:
        """Persist an event waveform.

        By default an existing waveform is never replaced: callers only write
        a wave once it has passed the coverage threshold, so a later partial
        or retransmitted copy must not clobber it.  ``overwrite=True`` exists
        for explicit repair tooling.
        """
        sql = (
            "UPDATE events SET fs = ?, wave = ?, updated_at_ms = ? "
            "WHERE id = ?"
        )
        if not overwrite:
            sql += " AND wave IS NULL"
        return (
            self._execute_rowcount(
                sql, (int(fs), bytes(wave), _now_ms(), int(event_id))
            )
            > 0
        )

    def close_event(self, event_id: int, t_end_ms: int, state: str = "off") -> None:
        self.update_event_fields(event_id, t_end_ms=int(t_end_ms), state=state)

    def ack_event(
        self, event_id: int, ack_by: str, ack_note: str | None, at_ms: int
    ) -> dict[str, Any] | None:
        self.update_event_fields(
            event_id, ack_by=ack_by, ack_note=ack_note, ack_at_ms=int(at_ms)
        )
        return self.get_event(event_id)

    def list_active_events(self, device_id: str | None = None) -> list[dict[str, Any]]:
        sql = f"SELECT {EVENT_COLUMNS} FROM events WHERE state = 'on' AND t_end_ms IS NULL"
        params: list[Any] = []
        if device_id is not None:
            sql += " AND device_id = ?"
            params.append(device_id)
        sql += " ORDER BY t_start_ms DESC, id DESC"
        return self._query(sql, params)

    def list_events(
        self,
        device_id: str | None = None,
        *,
        device_ids: list[str] | None = None,
        from_ms: int | None = None,
        to_ms: int | None = None,
        kind: str | None = None,
        severity: str | None = None,
        state: str | None = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if device_id is not None:
            clauses.append("device_id = ?")
            params.append(device_id)
        elif device_ids is not None:
            if not device_ids:
                return []
            placeholders = ", ".join("?" for _ in device_ids)
            clauses.append(f"device_id IN ({placeholders})")
            params.extend(device_ids)
        if from_ms is not None:
            clauses.append("(t_end_ms IS NULL OR t_end_ms >= ?)")
            params.append(int(from_ms))
        if to_ms is not None:
            clauses.append("t_start_ms <= ?")
            params.append(int(to_ms))
        if kind:
            clauses.append("kind = ?")
            params.append(kind)
        if severity:
            clauses.append("severity = ?")
            params.append(severity)
        if state:
            clauses.append("state = ?")
            params.append(state)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = (
            f"SELECT {EVENT_COLUMNS} FROM events{where} "
            "ORDER BY t_start_ms DESC, id DESC LIMIT ?"
        )
        params.append(max(1, int(limit)))
        return self._query(sql, params)

    def list_events_needing_wave(
        self,
        device_id: str,
        from_ms: int | None = None,
        to_ms: int | None = None,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        """Events that still have no waveform, optionally time-bounded.

        Only the built-in ``WAVE_KINDS`` carry a diagnostic ECG slice; the
        connectivity ``offline`` guard and environmental events do not.
        """
        kinds = sorted(WAVE_KINDS)
        placeholders = ", ".join("?" for _ in kinds)
        clauses = [
            "device_id = ?",
            "wave IS NULL",
            f"kind IN ({placeholders})",
        ]
        params: list[Any] = [device_id, *kinds]
        if from_ms is not None:
            clauses.append("t_start_ms >= ?")
            params.append(int(from_ms))
        if to_ms is not None:
            clauses.append("t_start_ms <= ?")
            params.append(int(to_ms))
        sql = (
            f"SELECT {EVENT_COLUMNS} FROM events "
            f"WHERE {' AND '.join(clauses)} "
            "ORDER BY t_start_ms ASC"
        )
        if limit is not None:
            sql += " LIMIT ?"
            params.append(max(1, int(limit)))
        return self._query(sql, params)

    # ------------------------------------------------------------------ #
    # command audit log
    # ------------------------------------------------------------------ #
    def create_cmd(
        self,
        device_id: str,
        op: str,
        params: dict[str, Any],
        operator: str,
        *,
        status: str,
        sent_at_ms: int | None,
        message: str | None = None,
    ) -> dict[str, Any]:
        now = _now_ms()
        last_id = self._execute(
            """
            INSERT INTO cmd_logs
                (device_id, op, params_json, `operator`, status, sent_at_ms,
                 message, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                device_id,
                op,
                _dumps(params or {}),
                operator,
                status,
                sent_at_ms,
                message,
                now,
            ),
        )
        row = self.get_cmd(int(last_id)) if last_id else None
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("command insert did not return a row")
        return row

    def get_cmd(self, cmd_id: int) -> dict[str, Any] | None:
        return self._query_one(
            """
            SELECT cmd_id, device_id, op, params_json, `operator`,
                   status, rtt_ms, sent_at_ms, acked_at_ms, message, cfg_ver,
                   saved_eeprom, created_at_ms
            FROM cmd_logs WHERE cmd_id = ?
            """,
            (int(cmd_id),),
        )

    def update_cmd(self, cmd_id: int, **fields: Any) -> None:
        allowed = {"status", "rtt_ms", "acked_at_ms", "message", "cfg_ver", "saved_eeprom"}
        updates = {k: v for k, v in fields.items() if k in allowed}
        if "saved_eeprom" in updates and updates["saved_eeprom"] is not None:
            updates["saved_eeprom"] = 1 if updates["saved_eeprom"] else 0
        if not updates:
            return
        assignments = ", ".join(f"{key} = ?" for key in updates)
        params = list(updates.values()) + [int(cmd_id)]
        self._execute(f"UPDATE cmd_logs SET {assignments} WHERE cmd_id = ?", params)

    def list_cmds(self, device_id: str, limit: int = 50) -> list[dict[str, Any]]:
        return self._query(
            """
            SELECT cmd_id, device_id, op, params_json, `operator`,
                   status, rtt_ms, sent_at_ms, acked_at_ms, message, cfg_ver,
                   saved_eeprom, created_at_ms
            FROM cmd_logs
            WHERE device_id = ?
            ORDER BY cmd_id DESC
            LIMIT ?
            """,
            (device_id, max(1, int(limit))),
        )

    # ------------------------------------------------------------------ #
    # link / backfill log
    # ------------------------------------------------------------------ #
    def insert_link_log(
        self,
        device_id: str,
        *,
        ts_ms: int,
        event: str,
        batch_id: int | None = None,
        blocks: int | None = None,
        pending_blocks: int | None = None,
        detail: dict[str, Any] | None = None,
    ) -> int | None:
        return self._execute(
            """
            INSERT INTO link_logs
                (device_id, ts_ms, event_type, batch_id, blocks, pending_blocks,
                 detail_json, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                device_id,
                int(ts_ms),
                event,
                batch_id,
                blocks,
                pending_blocks,
                _dumps(detail or {}),
                _now_ms(),
            ),
        )

    def list_link_logs(self, device_id: str, limit: int = 50) -> list[dict[str, Any]]:
        return self._query(
            """
            SELECT id, device_id, ts_ms, event_type AS event, batch_id, blocks,
                   pending_blocks, detail_json
            FROM link_logs
            WHERE device_id = ?
            ORDER BY id DESC
            LIMIT ?
            """,
            (device_id, max(1, int(limit))),
        )

    # ------------------------------------------------------------------ #
    # accounts
    # ------------------------------------------------------------------ #
    def create_user(
        self,
        username: str,
        password_hash: str,
        display_name: str = "",
        *,
        is_admin: bool = False,
    ) -> dict[str, Any]:
        now = _now_ms()
        try:
            last_id = self._execute(
                """
                INSERT INTO users
                    (username, password_hash, display_name, is_admin, created_at_ms)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    username,
                    password_hash,
                    display_name or username,
                    1 if is_admin else 0,
                    now,
                ),
            )
        except Exception as exc:
            raise DuplicateError(f"username {username!r} already exists") from exc
        row = self.get_user(int(last_id)) if last_id else None
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("user insert did not return a row")
        return row

    def get_user(self, user_id: int) -> dict[str, Any] | None:
        return self._query_one("SELECT * FROM users WHERE id = ?", (int(user_id),))

    def get_user_by_username(self, username: str) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM users WHERE username = ?", (str(username),)
        )

    def list_users(self) -> list[dict[str, Any]]:
        return self._query("SELECT * FROM users ORDER BY id ASC")

    def update_user_password(self, user_id: int, password_hash: str) -> None:
        self._execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (password_hash, int(user_id)),
        )

    # ------------------------------------------------------------------ #
    # device ownership / members
    # ------------------------------------------------------------------ #
    def list_devices_for_user(self, user_id: int) -> list[dict[str, Any]]:
        return self._query(
            """
            SELECT d.*, m.`role` AS member_role
            FROM devices d
            JOIN device_members m ON m.device_id = d.device_id
            WHERE m.user_id = ?
            ORDER BY d.device_id ASC
            """,
            (int(user_id),),
        )

    def get_device_owner_username(self, device_id: str) -> str | None:
        row = self._query_one(
            """
            SELECT u.username
            FROM devices d
            JOIN users u ON u.id = d.owner_user_id
            WHERE d.device_id = ?
            """,
            (device_id,),
        )
        return row.get("username") if row else None

    def delete_device(self, device_id: str) -> None:
        """Delete a device and its RBAC / rule / share / ECG block tables."""
        self._execute("DELETE FROM device_members WHERE device_id = ?", (device_id,))
        self._execute("DELETE FROM device_shares WHERE device_id = ?", (device_id,))
        self._execute("DELETE FROM alarm_rules WHERE device_id = ?", (device_id,))
        self._execute("DELETE FROM ecg_blocks WHERE device_id = ?", (device_id,))
        self._execute("DELETE FROM devices WHERE device_id = ?", (device_id,))

    def add_member(self, device_id: str, user_id: int, role: str) -> dict[str, Any]:
        if role not in ("viewer", "manager", "owner"):
            raise DatabaseError(f"invalid role {role!r}")
        try:
            self._execute(
                """
                INSERT INTO device_members
                    (device_id, user_id, `role`, created_at_ms)
                VALUES (?, ?, ?, ?)
                """,
                (device_id, int(user_id), role, _now_ms()),
            )
        except Exception as exc:
            raise DuplicateError(
                f"user {user_id} is already a member of {device_id}"
            ) from exc
        row = self.get_member(device_id, user_id)
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("member insert did not return a row")
        return row

    def get_member(self, device_id: str, user_id: int) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM device_members WHERE device_id = ? AND user_id = ?",
            (device_id, int(user_id)),
        )

    def list_members(self, device_id: str) -> list[dict[str, Any]]:
        return self._query(
            """
            SELECT m.device_id, m.user_id, m.`role`, m.created_at_ms,
                   u.username, u.display_name
            FROM device_members m
            LEFT JOIN users u ON u.id = m.user_id
            WHERE m.device_id = ?
            ORDER BY CASE m.`role`
                         WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2
                     END,
                     m.created_at_ms ASC, m.user_id ASC
            """,
            (device_id,),
        )

    def update_member_role(self, device_id: str, user_id: int, role: str) -> None:
        if role not in ("viewer", "manager"):
            raise DatabaseError(f"invalid member role {role!r}")
        self._execute(
            "UPDATE device_members SET `role` = ? "
            "WHERE device_id = ? AND user_id = ?",
            (role, device_id, int(user_id)),
        )

    def remove_member(self, device_id: str, user_id: int) -> None:
        self._execute(
            "DELETE FROM device_members WHERE device_id = ? AND user_id = ?",
            (device_id, int(user_id)),
        )

    # ------------------------------------------------------------------ #
    # temporary share links
    # ------------------------------------------------------------------ #
    def create_share(
        self,
        device_id: str,
        token: str,
        label: str,
        created_by: str,
        *,
        expires_at_ms: int | None = None,
    ) -> dict[str, Any]:
        now = _now_ms()
        try:
            last_id = self._execute(
                """
                INSERT INTO device_shares
                    (device_id, token, label, created_by, created_at_ms,
                     expires_at_ms, revoked, view_count, last_viewed_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, 0, 0, NULL)
                """,
                (device_id, token, label, created_by, now, expires_at_ms),
            )
        except Exception as exc:
            raise DuplicateError("share token already exists") from exc
        row = self.get_share(int(last_id)) if last_id else None
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("share insert did not return a row")
        return row

    def get_share(self, share_id: int) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM device_shares WHERE id = ?", (int(share_id),)
        )

    def get_share_by_token(self, token: str) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM device_shares WHERE token = ?", (str(token),)
        )

    def list_shares(self, device_id: str) -> list[dict[str, Any]]:
        return self._query(
            "SELECT * FROM device_shares WHERE device_id = ? ORDER BY id DESC",
            (device_id,),
        )

    def revoke_share(self, device_id: str, share_id: int) -> dict[str, Any] | None:
        self._execute(
            "UPDATE device_shares SET revoked = 1 WHERE id = ? AND device_id = ?",
            (int(share_id), device_id),
        )
        row = self.get_share(int(share_id))
        if row is None or row.get("device_id") != device_id:
            return None
        return row

    def increment_share_view(self, share_id: int, viewed_at_ms: int) -> None:
        self._execute(
            """
            UPDATE device_shares
            SET view_count = view_count + 1, last_viewed_at_ms = ?
            WHERE id = ?
            """,
            (int(viewed_at_ms), int(share_id)),
        )

    # ------------------------------------------------------------------ #
    # alarm rules (notification push policy + offline guard)
    # ------------------------------------------------------------------ #
    @staticmethod
    def _rule_values(fields: dict[str, Any]) -> tuple[Any, ...]:
        offline_s = fields.get("offline_s")
        try:
            offline_s = int(offline_s) if offline_s is not None else None
        except (TypeError, ValueError):
            offline_s = None
        return (
            str(fields.get("name") or "")[:128],
            fields.get("preset_key"),
            1 if fields.get("enabled", True) else 0,
            str(fields.get("severity") or "warn")[:16],
            "offline" if str(fields.get("trigger_type")) == "offline" else "event",
            _dumps([str(kind) for kind in (fields.get("event_kinds") or [])]),
            offline_s,
            max(0, int(fields.get("cooldown_s") or 0)),
            1 if fields.get("notify_on_recover") else 0,
            str(fields.get("title_template") or "")[:255],
            str(fields.get("message_template") or ""),
            _dumps([int(value) for value in (fields.get("channel_ids") or [])]),
        )

    def create_rule(self, device_id: str, fields: dict[str, Any]) -> dict[str, Any]:
        now = _now_ms()
        values = self._rule_values(fields)
        last_id = self._execute(
            """
            INSERT INTO alarm_rules
                (device_id, name, preset_key, enabled, severity, trigger_type,
                 event_kinds_json, offline_s, cooldown_s, notify_on_recover,
                 title_template, message_template, channel_ids_json,
                 created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (device_id, *values, now, now),
        )
        row = self.get_rule(int(last_id)) if last_id else None
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("alarm rule insert did not return a row")
        return row

    def get_rule(self, rule_id: int) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM alarm_rules WHERE id = ?", (int(rule_id),)
        )

    def get_rule_for_device(
        self, device_id: str, rule_id: int
    ) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM alarm_rules WHERE id = ? AND device_id = ?",
            (int(rule_id), device_id),
        )

    def list_rules(self, device_id: str) -> list[dict[str, Any]]:
        return self._query(
            "SELECT * FROM alarm_rules WHERE device_id = ? ORDER BY id ASC",
            (device_id,),
        )

    def list_enabled_rules(self, device_id: str) -> list[dict[str, Any]]:
        return self._query(
            "SELECT * FROM alarm_rules WHERE device_id = ? AND enabled = 1 "
            "ORDER BY id ASC",
            (device_id,),
        )

    def update_rule(self, rule_id: int, fields: dict[str, Any]) -> dict[str, Any]:
        values = self._rule_values(fields)
        self._execute(
            """
            UPDATE alarm_rules
            SET name = ?, preset_key = ?, enabled = ?, severity = ?,
                trigger_type = ?, event_kinds_json = ?, offline_s = ?,
                cooldown_s = ?, notify_on_recover = ?, title_template = ?,
                message_template = ?, channel_ids_json = ?, updated_at_ms = ?
            WHERE id = ?
            """,
            (*values, _now_ms(), int(rule_id)),
        )
        row = self.get_rule(int(rule_id))
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("alarm rule update lost its row")
        return row

    def delete_rule(self, device_id: str, rule_id: int) -> bool:
        existing = self.get_rule_for_device(device_id, rule_id)
        if existing is None:
            return False
        self._execute(
            "DELETE FROM alarm_rules WHERE id = ? AND device_id = ?",
            (int(rule_id), device_id),
        )
        return True

    def remove_channel_from_rules(self, channel_id: int) -> None:
        channel_id = int(channel_id)
        rows = self._query("SELECT id, channel_ids_json FROM alarm_rules")
        for row in rows:
            try:
                raw = row.get("channel_ids_json")
                ids = json.loads(raw) if raw else []
            except (TypeError, ValueError):
                ids = []
            if not isinstance(ids, list):
                continue
            cleaned = [int(value) for value in ids if int(value) != channel_id]
            if len(cleaned) == len(ids):
                continue
            self._execute(
                "UPDATE alarm_rules SET channel_ids_json = ?, updated_at_ms = ? "
                "WHERE id = ?",
                (_dumps(cleaned), _now_ms(), int(row["id"])),
            )

    # ------------------------------------------------------------------ #
    # notification channels & logs
    # ------------------------------------------------------------------ #
    def create_channel(
        self, owner_user_id: int, fields: dict[str, Any]
    ) -> dict[str, Any]:
        now = _now_ms()
        headers = fields.get("request_headers") or {}
        last_id = self._execute(
            """
            INSERT INTO notify_channels
                (owner_user_id, name, preset_key, enabled, url, request_method,
                 request_type, request_headers_json, request_body, verify_tls,
                 created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                int(owner_user_id),
                str(fields.get("name") or "")[:128],
                fields.get("preset_key"),
                1 if fields.get("enabled", True) else 0,
                str(fields.get("url") or ""),
                str(fields.get("request_method") or "POST")[:8],
                str(fields.get("request_type") or "json")[:8],
                _dumps(headers if isinstance(headers, dict) else {}),
                str(fields.get("request_body") or ""),
                1 if fields.get("verify_tls", True) else 0,
                now,
                now,
            ),
        )
        row = self.get_channel(int(last_id)) if last_id else None
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("notify channel insert did not return a row")
        return row

    def get_channel(self, channel_id: int) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM notify_channels WHERE id = ?", (int(channel_id),)
        )

    def list_channels(self, owner_user_id: int) -> list[dict[str, Any]]:
        return self._query(
            "SELECT * FROM notify_channels WHERE owner_user_id = ? ORDER BY id ASC",
            (int(owner_user_id),),
        )

    def get_channels_by_ids(self, channel_ids: Iterable[int]) -> list[dict[str, Any]]:
        ids = [int(value) for value in channel_ids]
        if not ids:
            return []
        placeholders = ", ".join("?" for _ in ids)
        return self._query(
            f"SELECT * FROM notify_channels WHERE id IN ({placeholders}) "
            "ORDER BY id ASC",
            ids,
        )

    def update_channel(self, channel_id: int, fields: dict[str, Any]) -> dict[str, Any]:
        headers = fields.get("request_headers") or {}
        self._execute(
            """
            UPDATE notify_channels
            SET name = ?, preset_key = ?, enabled = ?, url = ?,
                request_method = ?, request_type = ?, request_headers_json = ?,
                request_body = ?, verify_tls = ?, updated_at_ms = ?
            WHERE id = ?
            """,
            (
                str(fields.get("name") or "")[:128],
                fields.get("preset_key"),
                1 if fields.get("enabled", True) else 0,
                str(fields.get("url") or ""),
                str(fields.get("request_method") or "POST")[:8],
                str(fields.get("request_type") or "json")[:8],
                _dumps(headers if isinstance(headers, dict) else {}),
                str(fields.get("request_body") or ""),
                1 if fields.get("verify_tls", True) else 0,
                _now_ms(),
                int(channel_id),
            ),
        )
        row = self.get_channel(int(channel_id))
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("notify channel update lost its row")
        return row

    def delete_channel(self, channel_id: int) -> None:
        self._execute("DELETE FROM notify_channels WHERE id = ?", (int(channel_id),))
        self.remove_channel_from_rules(int(channel_id))

    def insert_notify_log(
        self,
        *,
        channel_id: int,
        channel_name: str,
        owner_user_id: int,
        device_id: str | None,
        rule_name: str,
        title: str,
        ok: bool,
        status_code: int | None,
        latency_ms: int | None,
        response_preview: str | None,
        error: str | None,
    ) -> dict[str, Any]:
        last_id = self._execute(
            """
            INSERT INTO notify_logs
                (channel_id, channel_name, owner_user_id, device_id, rule_name,
                 title, ok, status_code, latency_ms, response_preview, error,
                 created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                int(channel_id),
                str(channel_name or "")[:128],
                int(owner_user_id),
                device_id,
                str(rule_name or "")[:128],
                str(title or "")[:255],
                1 if ok else 0,
                status_code,
                latency_ms,
                response_preview,
                error,
                _now_ms(),
            ),
        )
        row = self._query_one(
            "SELECT * FROM notify_logs WHERE id = ?", (int(last_id),)
        )
        if row is None:  # pragma: no cover - defensive
            raise DatabaseError("notify log insert did not return a row")
        return row

    def list_notify_logs(
        self,
        owner_user_id: int,
        *,
        channel_id: int | None = None,
        device_id: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        clauses = ["owner_user_id = ?"]
        params: list[Any] = [int(owner_user_id)]
        if channel_id is not None:
            clauses.append("channel_id = ?")
            params.append(int(channel_id))
        if device_id is not None:
            clauses.append("device_id = ?")
            params.append(device_id)
        params.append(max(1, int(limit)))
        return self._query(
            f"SELECT * FROM notify_logs WHERE {' AND '.join(clauses)} "
            "ORDER BY id DESC LIMIT ?",
            params,
        )

    # ------------------------------------------------------------------ #
    # WeChat Mini Program bindings
    # ------------------------------------------------------------------ #
    def get_wechat_binding_by_user(self, user_id: int) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM wechat_bindings WHERE user_id = ?", (int(user_id),)
        )

    def get_wechat_binding_by_openid(self, openid: str) -> dict[str, Any] | None:
        return self._query_one(
            "SELECT * FROM wechat_bindings WHERE openid = ?", (str(openid),)
        )

    def upsert_wechat_binding(
        self,
        user_id: int,
        openid: str,
        *,
        unionid: str | None = None,
        push_enabled: bool = True,
        force: bool = False,
    ) -> dict[str, Any]:
        """Create or update one account's WeChat binding atomically.

        An OpenID belongs to exactly one account.  Re-binding it to a second
        account is a conflict unless ``force`` is set, in which case the old
        account's binding is transferred.
        """
        user_id = int(user_id)
        openid = str(openid)
        if not openid:
            raise DatabaseError("openid must not be empty")
        with self._lock:
            now = _now_ms()
            by_openid = self.get_wechat_binding_by_openid(openid)
            if by_openid is not None and int(by_openid["user_id"]) != user_id:
                if not force:
                    raise DuplicateError("openid already bound to another user")
                self._execute(
                    "DELETE FROM wechat_bindings WHERE user_id = ?",
                    (int(by_openid["user_id"]),),
                )
            existing = self.get_wechat_binding_by_user(user_id)
            if existing is None:
                self._execute(
                    """
                    INSERT INTO wechat_bindings
                        (user_id, openid, unionid, push_enabled,
                         created_at_ms, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        user_id,
                        openid,
                        unionid,
                        1 if push_enabled else 0,
                        now,
                        now,
                    ),
                )
            elif str(existing.get("openid") or "") != openid:
                # A different WeChat account: previous push history no longer
                # describes this binding, so clear it.
                self._execute(
                    """
                    UPDATE wechat_bindings
                    SET openid = ?, unionid = ?, push_enabled = ?,
                        last_push_at_ms = NULL, last_push_ok = NULL,
                        last_push_errcode = NULL, last_push_error = NULL,
                        updated_at_ms = ?
                    WHERE user_id = ?
                    """,
                    (
                        openid,
                        unionid,
                        1 if push_enabled else 0,
                        now,
                        user_id,
                    ),
                )
            else:
                self._execute(
                    """
                    UPDATE wechat_bindings
                    SET openid = ?, unionid = ?, push_enabled = ?,
                        updated_at_ms = ?
                    WHERE user_id = ?
                    """,
                    (openid, unionid, 1 if push_enabled else 0, now, user_id),
                )
            row = self.get_wechat_binding_by_user(user_id)
            if row is None:  # pragma: no cover - defensive
                raise DatabaseError("wechat binding upsert lost its row")
            return row

    def update_wechat_push_enabled(
        self, user_id: int, push_enabled: bool
    ) -> dict[str, Any] | None:
        self._execute(
            "UPDATE wechat_bindings SET push_enabled = ?, updated_at_ms = ? "
            "WHERE user_id = ?",
            (1 if push_enabled else 0, _now_ms(), int(user_id)),
        )
        return self.get_wechat_binding_by_user(user_id)

    def delete_wechat_binding(self, user_id: int) -> bool:
        return (
            self._execute_rowcount(
                "DELETE FROM wechat_bindings WHERE user_id = ?", (int(user_id),)
            )
            > 0
        )

    def record_wechat_push_result(
        self,
        user_id: int,
        *,
        ok: bool,
        errcode: int | None,
        error: str | None,
        at_ms: int | None = None,
    ) -> None:
        now = _now_ms() if at_ms is None else int(at_ms)
        self._execute(
            """
            UPDATE wechat_bindings
            SET last_push_at_ms = ?, last_push_ok = ?, last_push_errcode = ?,
                last_push_error = ?, updated_at_ms = ?
            WHERE user_id = ?
            """,
            (
                now,
                1 if ok else 0,
                errcode,
                (str(error)[:255] if error else None),
                now,
                int(user_id),
            ),
        )

    def list_device_wechat_recipients(
        self, device_id: str
    ) -> list[dict[str, Any]]:
        """Push-enabled bindings of the owner plus every shared member."""
        return self._query(
            """
            SELECT b.* FROM wechat_bindings b
            WHERE b.push_enabled = 1
              AND (
                b.user_id = (
                    SELECT d.owner_user_id FROM devices d
                    WHERE d.device_id = ?
                )
                OR b.user_id IN (
                    SELECT m.user_id FROM device_members m
                    WHERE m.device_id = ?
                )
              )
            ORDER BY b.user_id ASC
            """,
            (str(device_id), str(device_id)),
        )

    # ------------------------------------------------------------------ #
    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                finally:
                    self._conn = None
