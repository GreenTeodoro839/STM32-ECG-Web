"""Account authentication, password hashing and per-device RBAC helpers.

Passwords are stored as ``pbkdf2_sha256$<iterations>$<salt-b64>$<hash-b64>``
using :func:`hashlib.pbkdf2_hmac` and a random 16-byte salt.  Comparison is
constant-time (:func:`hmac.compare_digest`).

Bearer tokens are stateless HMAC-SHA256 signatures::

    base64url({"uid": 1, "username": "alice", "is_admin": false, "exp": <ms>})
    + "." + base64url(HMAC-SHA256(secret, payload_b64))

No third-party JWT dependency is required.  Tokens are valid for 7 days by
default (``ECG_TOKEN_TTL_HOURS``).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from typing import Any, Callable

from fastapi import Depends, HTTPException, Request

from .store import Store

PBKDF2_ALGORITHM = "sha256"
PBKDF2_ITERATIONS = 120_000
PBKDF2_PREFIX = "pbkdf2_sha256"
TOKEN_TTL_S = 7 * 24 * 3600

UNAUTHORIZED_DETAIL = "需要登录"
FORBIDDEN_DETAIL = "无权访问该设备"

ROLE_RANK: dict[str, int] = {"viewer": 1, "manager": 2, "owner": 3}


# ---------------------------------------------------------------------------
# password hashing
# ---------------------------------------------------------------------------
def _b64e(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def hash_password(
    password: str,
    *,
    salt: bytes | None = None,
    iterations: int = PBKDF2_ITERATIONS,
) -> str:
    """Return a self-describing salted PBKDF2-SHA256 password hash."""
    salt = secrets.token_bytes(16) if salt is None else salt
    digest = hashlib.pbkdf2_hmac(
        PBKDF2_ALGORITHM, str(password).encode("utf-8"), salt, int(iterations)
    )
    return f"{PBKDF2_PREFIX}${int(iterations)}${_b64e(salt)}${_b64e(digest)}"


def verify_password(password: str, stored: str | None) -> bool:
    """Constant-time password verification against a stored hash."""
    if not stored or not isinstance(stored, str):
        return False
    try:
        prefix, iterations_raw, salt_b64, hash_b64 = stored.split("$", 3)
        if prefix != PBKDF2_PREFIX:
            return False
        iterations = int(iterations_raw)
        salt = _b64d(salt_b64)
        expected = _b64d(hash_b64)
    except (ValueError, TypeError):
        return False
    if iterations <= 0 or not salt or not expected:
        return False
    digest = hashlib.pbkdf2_hmac(
        PBKDF2_ALGORITHM, str(password).encode("utf-8"), salt, iterations
    )
    return hmac.compare_digest(digest, expected)


# ---------------------------------------------------------------------------
# stateless tokens
# ---------------------------------------------------------------------------
def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _sign(secret: str, payload_b64: str) -> str:
    digest = hmac.new(
        secret.encode("utf-8"), payload_b64.encode("ascii"), hashlib.sha256
    ).digest()
    return _b64url_encode(digest)


def create_token(
    secret: str,
    *,
    uid: int,
    username: str,
    is_admin: bool = False,
    ttl_s: int = TOKEN_TTL_S,
    now_ms: int | None = None,
) -> tuple[str, int]:
    """Return ``(token, expires_at_ms)`` for the given account."""
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    expires_at_ms = int(now_ms + int(ttl_s) * 1000)
    payload = {
        "uid": int(uid),
        "username": str(username),
        "is_admin": bool(is_admin),
        "exp": expires_at_ms,
    }
    payload_b64 = _b64url_encode(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    )
    return f"{payload_b64}.{_sign(secret, payload_b64)}", expires_at_ms


def verify_token(
    token: str | None, secret: str, *, now_ms: int | None = None
) -> dict[str, Any] | None:
    """Validate a token and return its claims, or ``None`` when invalid."""
    if not token or not isinstance(token, str):
        return None
    parts = token.split(".")
    if len(parts) != 2:
        return None
    payload_b64, signature = parts
    if not payload_b64 or not signature:
        return None
    expected = _sign(secret, payload_b64)
    if not hmac.compare_digest(expected, signature):
        return None
    try:
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    try:
        uid = int(payload.get("uid"))
    except (TypeError, ValueError):
        return None
    username = payload.get("username")
    expires = payload.get("exp")
    if not isinstance(username, str) or not isinstance(expires, (int, float)):
        return None
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    if int(expires) <= int(now_ms):
        return None
    return {
        "uid": uid,
        "username": username,
        "is_admin": bool(payload.get("is_admin")),
        "expires_at_ms": int(expires),
    }


# ---------------------------------------------------------------------------
# FastAPI dependencies
# ---------------------------------------------------------------------------
def _bearer_token(request: Request) -> str | None:
    header = request.headers.get("Authorization")
    if not header:
        return None
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()


def _unauthorized(detail: str = UNAUTHORIZED_DETAIL) -> HTTPException:
    return HTTPException(
        status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"}
    )


def get_current_user(request: Request) -> dict[str, Any]:
    """FastAPI dependency: resolve the live ``users`` row or return 401."""
    settings = request.app.state.settings
    claims = verify_token(_bearer_token(request), settings.jwt_secret)
    if claims is None:
        raise _unauthorized()
    store: Store = request.app.state.store
    user = store.get_user(int(claims["uid"]))
    if user is None:
        raise _unauthorized("账号不存在或已被删除")
    return user


def optional_current_user(request: Request) -> dict[str, Any] | None:
    """Return the user when a valid token is presented, else ``None``."""
    settings = request.app.state.settings
    claims = verify_token(_bearer_token(request), settings.jwt_secret)
    if claims is None:
        return None
    store: Store = request.app.state.store
    return store.get_user(int(claims["uid"]))


def verify_ws_token(
    token: str | None, secret: str, store: Store
) -> dict[str, Any] | None:
    """Validate a WebSocket ``?token=`` query parameter."""
    claims = verify_token(token, secret)
    if claims is None:
        return None
    return store.get_user(int(claims["uid"]))


# ---------------------------------------------------------------------------
# per-device roles
# ---------------------------------------------------------------------------
def user_id(user: dict[str, Any]) -> int:
    return int(user["id"])


def is_admin(user: dict[str, Any] | None) -> bool:
    return bool(user and user.get("is_admin"))


def role_rank(role: str | None) -> int:
    return ROLE_RANK.get(str(role or ""), 0)


def effective_role(
    store: Store, device: dict[str, Any], user: dict[str, Any]
) -> str | None:
    """Resolve the caller's per-device role from ownership / membership."""
    owner_id = device.get("owner_user_id")
    if owner_id is not None and int(owner_id) == user_id(user):
        return "owner"
    member = store.get_member(str(device["device_id"]), user_id(user))
    if member is None:
        return None
    role = str(member.get("role") or "viewer")
    return role if role in ROLE_RANK else None


def ensure_device_role(
    store: Store,
    user: dict[str, Any],
    device_id: str,
    min_role: str,
) -> tuple[dict[str, Any], str]:
    """Return ``(device_row, role)`` or raise 404/403."""
    device = store.get_device(device_id)
    if device is None:
        raise HTTPException(status_code=404, detail="设备不存在")
    role = effective_role(store, device, user)
    if role is None or role_rank(role) < role_rank(min_role):
        raise HTTPException(status_code=403, detail=FORBIDDEN_DETAIL)
    return device, role


def require_device_role(min_role: str) -> Callable[..., dict[str, Any]]:
    """Build a FastAPI dependency enforcing ``min_role`` on ``device_id``."""

    def dependency(
        device_id: str,
        request: Request,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        store: Store = request.app.state.store
        device, role = ensure_device_role(store, user, device_id, min_role)
        return {"user": user, "device": device, "role": role}

    return dependency
