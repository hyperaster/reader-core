import base64
import hashlib
import hmac
import json
import secrets
import threading
import time
from typing import Any

from . import db

COOKIE_NAME = "rdhub_session"
TOKEN_TTL_SEC = 30 * 86400
PBKDF2_ITERS = 210_000

_setup_lock = threading.Lock()
_rate_lock = threading.Lock()
_secret_lock = threading.Lock()
_cached_secret: bytes | None = None
_login_failures: dict[str, list[float]] = {}
_LOGIN_WINDOW_SEC = 900.0
_LOGIN_MAX_FAILS = 10


def get_secret() -> bytes:
    global _cached_secret
    if _cached_secret:
        return _cached_secret
    with _secret_lock:
        if _cached_secret:
            return _cached_secret
        s = db.get_meta("auth_secret")
        if not s:
            s = secrets.token_hex(32)
            db.set_meta("auth_secret", s)
        _cached_secret = s.encode("utf-8")
        return _cached_secret


def check_login_rate_limit(key: str) -> tuple[bool, int]:
    now = time.monotonic()
    with _rate_lock:
        arr = [t for t in _login_failures.get(key, []) if now - t < _LOGIN_WINDOW_SEC]
        if not arr:
            _login_failures.pop(key, None)
            return True, 0
        _login_failures[key] = arr
        if len(arr) >= _LOGIN_MAX_FAILS:
            retry_after = max(1, int(_LOGIN_WINDOW_SEC - (now - arr[0])))
            return False, retry_after
        return True, 0


def begin_login_attempt(key: str) -> tuple[bool, int]:
    """Atomically reserve a login attempt slot; failed attempts remain counted until login succeeds."""
    now = time.monotonic()
    with _rate_lock:
        arr = [t for t in _login_failures.get(key, []) if now - t < _LOGIN_WINDOW_SEC]
        if len(arr) >= _LOGIN_MAX_FAILS:
            _login_failures[key] = arr
            retry_after = max(1, int(_LOGIN_WINDOW_SEC - (now - arr[0])))
            return False, retry_after
        arr.append(now)
        _login_failures[key] = arr
        if len(_login_failures) > 2048:
            # Evict oldest buckets instead of clearing every counter (which would reset active lockouts).
            ordered = sorted(_login_failures.items(), key=lambda kv: kv[1][-1] if kv[1] else 0.0)
            for old_key, _ in ordered[: len(_login_failures) - 2048]:
                _login_failures.pop(old_key, None)
        return True, 0


def record_login_failure(key: str) -> None:
    now = time.monotonic()
    with _rate_lock:
        arr = [t for t in _login_failures.get(key, []) if now - t < _LOGIN_WINDOW_SEC]
        arr.append(now)
        _login_failures[key] = arr
        if len(_login_failures) > 2048:
            ordered = sorted(_login_failures.items(), key=lambda kv: kv[1][-1] if kv[1] else 0.0)
            for old_key, _ in ordered[: len(_login_failures) - 2048]:
                _login_failures.pop(old_key, None)


def clear_login_failures(key: str) -> None:
    with _rate_lock:
        _login_failures.pop(key, None)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERS)
    return f"pbkdf2_sha256${PBKDF2_ITERS}${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iters_s, salt_b64, dk_b64 = stored.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iters = int(iters_s)
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(dk_b64)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters)
        return hmac.compare_digest(dk, expected)
    except Exception:
        return False


def has_any_user() -> bool:
    row = db.get_conn().execute("SELECT COUNT(1) AS c FROM users").fetchone()
    return bool(row and row["c"] > 0)


def get_user_by_id(user_id: int) -> dict[str, Any] | None:
    row = db.get_conn().execute(
        "SELECT id, username, is_admin, token_version, prefs_json, created_at, updated_at FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()
    if not row:
        return None
    d = dict(row)
    d["is_admin"] = bool(d["is_admin"])
    try:
        d["prefs"] = json.loads(d.pop("prefs_json") or "{}")
    except Exception:
        d["prefs"] = {}
    return d


def get_user_by_username(username: str) -> dict[str, Any] | None:
    row = db.get_conn().execute(
        "SELECT * FROM users WHERE username = ?",
        (username.strip(),),
    ).fetchone()
    return dict(row) if row else None


def create_first_admin(username: str, password: str) -> dict[str, Any]:
    with _setup_lock:
        if has_any_user():
            raise RuntimeError("ALREADY_INITIALIZED")
        return create_user(username, password, is_admin=True)


def create_user(username: str, password: str, is_admin: bool = False) -> dict[str, Any]:
    uname = username.strip()
    if not uname or " " in uname or len(uname) > 48:
        raise ValueError("账号名不能为空、不能包含空格且不超过 48 个字符")
    if len(password) < 6:
        raise ValueError("密码长度至少为 6 位")
    now = int(time.time())
    pw_hash = hash_password(password)
    with db.write_tx() as conn:
        exists = conn.execute("SELECT 1 FROM users WHERE username = ?", (uname,)).fetchone()
        if exists:
            raise ValueError("账号名已存在")
        cur = conn.execute(
            "INSERT INTO users (username, password_hash, is_admin, token_version, prefs_json, created_at, updated_at) "
            "VALUES (?, ?, ?, 1, '{}', ?, ?)",
            (uname, pw_hash, 1 if is_admin else 0, now, now),
        )
        uid = int(cur.lastrowid)
    db.ensure_default_shelf(uid)
    user = get_user_by_id(uid)
    assert user is not None
    return user


def issue_token(user: dict[str, Any]) -> str:
    payload = {
        "uid": int(user["id"]),
        "tv": int(user.get("token_version", 1)),
        "exp": int(time.time()) + TOKEN_TTL_SEC,
    }
    raw = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
    sig = hmac.new(get_secret(), raw.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{raw}.{sig}"


def verify_token(token: str) -> dict[str, Any] | None:
    if not token or "." not in token:
        return None
    try:
        raw, sig = token.rsplit(".", 1)
        expected = hmac.new(get_secret(), raw.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        pad = "=" * ((4 - len(raw) % 4) % 4)
        payload = json.loads(base64.urlsafe_b64decode(raw + pad).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        uid = int(payload["uid"])
        tv = int(payload["tv"])
        user = get_user_by_id(uid)
        if not user or int(user.get("token_version", 0)) != tv:
            return None
        return user
    except Exception:
        return None


def revoke_user_sessions(user_id: int) -> None:
    now = int(time.time())
    with db.write_tx() as conn:
        conn.execute(
            "UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?",
            (now, user_id),
        )


def parse_cookie_token(cookie_header: str) -> str:
    if not cookie_header:
        return ""
    for part in cookie_header.split(";"):
        k, _, v = part.strip().partition("=")
        if k == COOKIE_NAME:
            return v.strip()
    return ""


def make_set_cookie(token: str, secure: bool = False) -> str:
    parts = [
        f"{COOKIE_NAME}={token}",
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        f"Max-Age={TOKEN_TTL_SEC}",
    ]
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def make_clear_cookie() -> str:
    return f"{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"


def update_username(user_id: int, new_username: str) -> dict[str, Any]:
    uname = new_username.strip()
    if not uname or " " in uname or len(uname) > 48:
        raise ValueError("账号名不能为空、不能包含空格且不超过 48 个字符")
    now = int(time.time())
    with db.write_tx() as conn:
        conflict = conn.execute(
            "SELECT 1 FROM users WHERE username = ? AND id != ?",
            (uname, user_id),
        ).fetchone()
        if conflict:
            raise ValueError("该账号名已被占用")
        conn.execute(
            "UPDATE users SET username = ?, updated_at = ? WHERE id = ?",
            (uname, now, user_id),
        )
    u = get_user_by_id(user_id)
    assert u is not None
    return u


def update_password(user_id: int, current_password: str, new_password: str) -> tuple[dict[str, Any], str]:
    if len(new_password) < 6:
        raise ValueError("新密码长度至少为 6 位")
    row = db.get_conn().execute("SELECT password_hash FROM users WHERE id = ?", (user_id,)).fetchone()
    if not row or not verify_password(current_password, row["password_hash"]):
        raise ValueError("当前密码不正确")
    now = int(time.time())
    new_hash = hash_password(new_password)
    with db.write_tx() as conn:
        conn.execute(
            "UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?",
            (new_hash, now, user_id),
        )
    u = get_user_by_id(user_id)
    assert u is not None
    return u, issue_token(u)


def admin_update_user(
    target_id: int,
    *,
    username: str | None = None,
    password: str | None = None,
    is_admin: bool | None = None,
) -> tuple[dict[str, Any], bool]:
    """Admin update user name / password / role with last-admin protection. Returns (user, token_rotated)."""
    now = int(time.time())
    rotate_token = False
    with db.write_tx() as conn:
        target_row = conn.execute("SELECT * FROM users WHERE id = ?", (target_id,)).fetchone()
        if not target_row:
            raise KeyError("用户不存在")
        target = dict(target_row)

        if username is not None:
            uname = username.strip()
            if not uname or " " in uname or len(uname) > 48:
                raise ValueError("账号名不能为空、不能包含空格且不超过 48 个字符")
            conflict = conn.execute(
                "SELECT 1 FROM users WHERE username = ? AND id != ?",
                (uname, target_id),
            ).fetchone()
            if conflict:
                raise ValueError("该账号名已被占用")
            conn.execute("UPDATE users SET username = ?, updated_at = ? WHERE id = ?", (uname, now, target_id))

        if password is not None:
            if len(password) < 6:
                raise ValueError("新密码长度至少为 6 位")
            pw_hash = hash_password(password)
            conn.execute(
                "UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?",
                (pw_hash, now, target_id),
            )
            rotate_token = True

        if is_admin is not None and bool(is_admin) != bool(target["is_admin"]):
            if not is_admin and target["is_admin"]:
                admin_cnt = conn.execute("SELECT COUNT(1) AS c FROM users WHERE is_admin = 1").fetchone()["c"]
                if int(admin_cnt) <= 1:
                    raise ValueError("系统至少需要保留一名管理员账号")
                rotate_token = True
            conn.execute(
                "UPDATE users SET is_admin = ?, token_version = token_version + ?, updated_at = ? WHERE id = ?",
                (1 if is_admin else 0, 1 if rotate_token else 0, now, target_id),
            )

    updated = get_user_by_id(target_id)
    assert updated is not None
    return updated, rotate_token


def admin_delete_user(target_id: int, actor_id: int) -> None:
    if target_id == actor_id:
        raise ValueError("不能删除当前登录的管理员账号")
    target = get_user_by_id(target_id)
    if not target:
        raise KeyError("用户不存在")
    with db.write_tx() as conn:
        if target["is_admin"]:
            admin_cnt = conn.execute("SELECT COUNT(1) AS c FROM users WHERE is_admin = 1").fetchone()["c"]
            if int(admin_cnt) <= 1:
                raise ValueError("系统至少需要保留一名管理员账号")
        conn.execute("DELETE FROM users WHERE id = ?", (target_id,))


def update_user_prefs(user_id: int, patch: dict[str, Any]) -> dict[str, Any]:
    now = int(time.time())
    with db.write_tx() as conn:
        row = conn.execute("SELECT prefs_json FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            raise ValueError("用户不存在")
        try:
            loaded = json.loads(row["prefs_json"] or "{}")
        except Exception:
            loaded = {}
        prefs = dict(loaded) if isinstance(loaded, dict) else {}
        for k, v in patch.items():
            if isinstance(v, dict) and isinstance(prefs.get(k), dict):
                merged = dict(prefs[k])
                merged.update(v)
                prefs[k] = merged
            else:
                prefs[k] = v
        conn.execute(
            "UPDATE users SET prefs_json = ?, updated_at = ? WHERE id = ?",
            (json.dumps(prefs, ensure_ascii=False), now, user_id),
        )
    return prefs
