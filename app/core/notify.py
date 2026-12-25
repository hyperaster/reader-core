from email.header import Header
from typing import Any

from .. import db
from . import http_client


def _encode_header(text: str, fallback: str = "[READER HUB]") -> str:
    clean = (text or "").strip() or fallback
    try:
        clean.encode("ascii")
        return clean
    except UnicodeEncodeError:
        return Header(clean, "utf-8").encode()


def send_ntfy(title: str, message: str, tags: str = "books", priority: str = "default") -> tuple[bool, str]:
    s = db.get_settings()
    if not s.get("ntfy_enabled"):
        return False, "ntfy disabled"
    base = str(s.get("ntfy_url") or "").strip().rstrip("/")
    topic = str(s.get("ntfy_topic") or "").strip().lstrip("/")
    token = str(s.get("ntfy_token") or "").strip()
    if not base or not topic:
        return False, "ntfy_url or ntfy_topic missing"
    url = f"{base}/{topic}"
    prefixed = title if title.startswith("[") else f"[READER HUB] {title}"
    hdrs: dict[str, str] = {
        "Title": _encode_header(prefixed),
        "Tags": tags,
        "Priority": priority,
        "Content-Type": "text/plain; charset=utf-8",
    }
    if token:
        hdrs["Authorization"] = f"Bearer {token}" if not token.startswith(("Bearer ", "Basic ")) else token
    try:
        st, _, raw, _ = http_client.fetch(
            url,
            method="POST",
            headers=hdrs,
            body=message.encode("utf-8"),
            timeout=10.0,
            use_proxy=False,
        )
        if 200 <= st < 300:
            return True, "ok"
        return False, f"HTTP {st}: {raw[:120].decode('utf-8', errors='ignore')}"
    except Exception as exc:
        return False, str(exc)


def test_ntfy(override: dict[str, Any] | None = None) -> tuple[bool, str]:
    s = db.get_settings()
    if override:
        s.update(override)
    base = str(s.get("ntfy_url") or "").strip().rstrip("/")
    topic = str(s.get("ntfy_topic") or "").strip().lstrip("/")
    token = str(s.get("ntfy_token") or "").strip()
    if not base or not topic:
        return False, "请先填写 NTFY 服务地址与 Topic"
    url = f"{base}/{topic}"
    hdrs: dict[str, str] = {
        "Title": _encode_header("[READER HUB] 通知通道测试"),
        "Tags": "white_check_mark",
        "Content-Type": "text/plain; charset=utf-8",
    }
    if token:
        hdrs["Authorization"] = f"Bearer {token}" if not token.startswith(("Bearer ", "Basic ")) else token
    try:
        st, _, raw, ms = http_client.fetch(
            url,
            method="POST",
            headers=hdrs,
            body="通知通道连通性测试成功。".encode("utf-8"),
            timeout=10.0,
            use_proxy=False,
        )
        if 200 <= st < 300:
            return True, f"推送成功 ({ms}MS)"
        return False, f"HTTP {st}: {raw[:120].decode('utf-8', errors='ignore')}"
    except Exception as exc:
        return False, str(exc)
