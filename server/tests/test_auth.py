from __future__ import annotations

import time

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import create_app
from app.auth import (
    create_token,
    hash_password,
    verify_password,
    verify_token,
)
from tests.support import build_settings, register_user


def test_password_hash_is_salted_and_constant_time_verifiable():
    first = hash_password("secret123")
    second = hash_password("secret123")
    assert first != second  # random 16-byte salt
    assert first.startswith("pbkdf2_sha256$")
    assert verify_password("secret123", first) is True
    assert verify_password("secret124", first) is False
    assert verify_password("secret123", "garbage") is False
    assert verify_password("secret123", None) is False


def test_token_roundtrip_claims_tampering_and_expiry():
    now = 1_800_000_000_000
    token, expires = create_token(
        "secret", uid=7, username="alice", is_admin=True, ttl_s=60, now_ms=now
    )
    assert expires == now + 60_000
    claims = verify_token(token, "secret", now_ms=now + 1000)
    assert claims == {
        "uid": 7,
        "username": "alice",
        "is_admin": True,
        "expires_at_ms": expires,
    }
    assert verify_token(token, "other-secret", now_ms=now) is None
    payload, signature = token.split(".")
    assert verify_token(payload + "." + signature[:-2] + "xx", "secret", now_ms=now) is None
    assert verify_token("not-a-token", "secret", now_ms=now) is None
    assert verify_token(None, "secret", now_ms=now) is None
    assert verify_token(token, "secret", now_ms=now + 61_000) is None


def test_token_default_ttl_is_seven_days():
    token, expires = create_token("secret", uid=1, username="alice")
    assert verify_token(token, "secret") is not None
    assert expires - int(time.time() * 1000) > 6 * 24 * 3600 * 1000


async def test_register_login_me_and_change_password(client):
    config = await client.get("/api/auth/config")
    assert config.status_code == 200
    assert config.json() == {"allow_register": True, "wechat_configured": False}

    alice = await register_user(client, "alice", "secret123", "张女士")
    assert alice["token"]
    assert alice["user"]["username"] == "alice"
    assert alice["user"]["display_name"] == "张女士"
    assert alice["user"]["is_admin"] is False
    assert alice["user"]["created_at_ms"] > 1_700_000_000_000
    assert alice["expires_at_ms"] > int(time.time() * 1000)

    me = await client.get("/api/auth/me", headers=alice["headers"])
    assert me.status_code == 200
    assert me.json() == {"authenticated": True, "user": alice["user"]}

    login = await client.post(
        "/api/auth/login", json={"username": "alice", "password": "secret123"}
    )
    assert login.status_code == 200
    assert login.json()["user"]["id"] == alice["user"]["id"]

    wrong = await client.post(
        "/api/auth/login", json={"username": "alice", "password": "wrong-pass"}
    )
    assert wrong.status_code == 401

    missing = await client.post(
        "/api/auth/login", json={"username": "nobody", "password": "secret123"}
    )
    assert missing.status_code == 401

    bad_old = await client.post(
        "/api/auth/change-password",
        json={"old_password": "nope", "new_password": "newsecret"},
        headers=alice["headers"],
    )
    assert bad_old.status_code == 400

    changed = await client.post(
        "/api/auth/change-password",
        json={"old_password": "secret123", "new_password": "newsecret"},
        headers=alice["headers"],
    )
    assert changed.status_code == 200
    assert changed.json() == {"ok": True}

    old_login = await client.post(
        "/api/auth/login", json={"username": "alice", "password": "secret123"}
    )
    assert old_login.status_code == 401
    new_login = await client.post(
        "/api/auth/login", json={"username": "alice", "password": "newsecret"}
    )
    assert new_login.status_code == 200


async def test_register_rejects_duplicate_and_invalid_credentials(client):
    await register_user(client, "alice")
    duplicate = await client.post(
        "/api/auth/register",
        json={"username": "alice", "password": "secret123"},
    )
    assert duplicate.status_code == 409

    for payload in (
        {"username": "ab", "password": "secret123"},
        {"username": "bad name", "password": "secret123"},
        {"username": "valid_name", "password": "123"},
    ):
        response = await client.post("/api/auth/register", json=payload)
        assert response.status_code == 422, payload


async def test_register_can_be_disabled(tmp_path):
    app = create_app(build_settings(tmp_path, allow_register=False, devices={}))
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as http:
            config = await http.get("/api/auth/config")
            assert config.json() == {"allow_register": False, "wechat_configured": False}
            response = await http.post(
                "/api/auth/register",
                json={"username": "alice", "password": "secret123"},
            )
            assert response.status_code == 403


async def test_business_endpoints_require_bearer(client):
    for method, path, body in (
        ("get", "/api/devices", None),
        ("get", "/api/devices/ecg-01", None),
        ("get", "/api/devices/ecg-01/vitals", None),
        ("get", "/api/devices/ecg-01/events", None),
        ("get", "/api/events", None),
        ("get", "/api/events/1/replay", None),
        ("get", "/api/devices/ecg-01/config", None),
        ("get", "/api/devices/ecg-01/cmds", None),
        ("get", "/api/devices/ecg-01/links", None),
        ("get", "/api/devices/ecg-01/export.csv", None),
        ("get", "/api/devices/ecg-01/members", None),
        ("get", "/api/devices/ecg-01/shares", None),
        ("get", "/api/devices/ecg-01/rules", None),
        ("get", "/api/notify-channels", None),
        ("get", "/api/notify-logs", None),
        ("get", "/api/alarm-presets", None),
        ("get", "/api/notify-presets", None),
        ("post", "/api/devices", {}),
        ("patch", "/api/devices/ecg-01", {"bed_name": "x"}),
        ("put", "/api/devices/ecg-01/config", {"thr_high": 130}),
        ("post", "/api/devices/ecg-01/cmd", {"op": "beep", "params": {}}),
        ("post", "/api/events/1/ack", {"ack_by": "x"}),
    ):
        response = await getattr(client, method)(path, json=body) if body is not None else await getattr(client, method)(path)
        assert response.status_code == 401, (method, path, response.text)

    invalid = await client.get(
        "/api/devices", headers={"Authorization": "Bearer invalid.token"}
    )
    assert invalid.status_code == 401


async def test_public_endpoints_do_not_require_auth(client):
    for path in ("/api/health", "/api/auth/config"):
        response = await client.get(path)
        assert response.status_code == 200, path
