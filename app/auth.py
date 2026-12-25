import base64
import hashlib
import hmac
import json
import secrets
import time
from typing import Any

from . import db

COOKIE_NAME = "mghub_session"
TOKEN_TTL_SEC = 30 * 86400
PBKDF2_ITERS = 210_000


def _get_secret() -> bytes:
    s = db.get_meta("auth_secret")
    if not s:
        s = secrets.token_hex(32)
        db.set_meta("auth_secret", s)
    return s.encode("utf-8")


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
    sig = hmac.new(_get_secret(), raw.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{raw}.{sig}"


def verify_token(token: str) -> dict[str, Any] | None:
    if not token or "." not in token:
        return None
    try:
        raw, sig = token.rsplit(".", 1)
        expected = hmac.new(_get_secret(), raw.encode("ascii"), hashlib.sha256).hexdigest()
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


def update_user_prefs(user_id: int, patch: dict[str, Any]) -> dict[str, Any]:
    u = get_user_by_id(user_id)
    if not u:
        raise ValueError("用户不存在")
    prefs = dict(u.get("prefs") or {})
    prefs.update(patch)
    now = int(time.time())
    with db.write_tx() as conn:
        conn.execute(
            "UPDATE users SET prefs_json = ?, updated_at = ? WHERE id = ?",
            (json.dumps(prefs, ensure_ascii=False), now, user_id),
        )
    return prefs
