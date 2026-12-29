import json
import logging
from email.header import Header
from typing import Any

from .. import db
from . import http_client

logger = logging.getLogger(__name__)

_TOPIC_INVALID_CHARS = ("/", "?", "#", " ", "\t", "\n", "\r")
_PRIORITY_MAP = {
    "min": 1,
    "low": 2,
    "default": 3,
    "high": 4,
    "max": 5,
    "urgent": 5,
}


def validate_topic(topic: str) -> str:
    """Validate an ntfy topic name and return the trimmed topic."""
    t = str(topic or "").strip()
    if not t:
        raise ValueError("推送目标话题不能为空")
    if any(ch in t for ch in _TOPIC_INVALID_CHARS):
        raise ValueError("NTFY TOPIC 不能包含空格、斜杠或特殊字符")
    return t


def _encode_header(text: str, fallback: str = "[READER HUB]") -> str:
    clean = (text or "").strip() or fallback
    try:
        clean.encode("ascii")
        return clean
    except UnicodeEncodeError:
        return Header(clean, "utf-8").encode()


def _resolve_endpoints(cfg: dict[str, Any]) -> list[str]:
    endpoints: list[str] = []
    for key in ("ntfy_host", "ntfy_base", "ntfy_url"):
        base = str(cfg.get(key) or "").strip().rstrip("/")
        if base and base not in endpoints:
            endpoints.append(base)
    return endpoints


def _deliver(
    cfg: dict[str, Any],
    title: str,
    message: str,
    *,
    tags: str | list[str] = "books",
    priority: str = "default",
    click: str = "",
) -> tuple[bool, str]:
    endpoints = _resolve_endpoints(cfg)
    try:
        topic = validate_topic(str(cfg.get("ntfy_topic") or ""))
    except ValueError as exc:
        return False, str(exc)
    token = str(cfg.get("ntfy_token") or "").strip()
    if not endpoints or not topic:
        return False, "请先填写内网直连地址（或公网备用地址）与推送目标话题"

    prefixed = title if title.startswith("[") else f"[READER HUB] {title}"
    if isinstance(tags, str):
        tag_list = [t.strip() for t in tags.split(",") if t.strip()]
    else:
        tag_list = [str(t).strip() for t in tags if str(t).strip()]
    raw_priority = priority
    try:
        numeric_priority = int(priority)
    except (TypeError, ValueError):
        numeric_priority = _PRIORITY_MAP.get(str(priority or "default").lower(), 3)
    numeric_priority = max(1, min(5, numeric_priority))
    payload: dict[str, Any] = {
        "topic": topic,
        "title": prefixed,
        "message": message,
        "priority": numeric_priority,
        "tags": tag_list or ["books"],
    }
    if click:
        payload["click"] = str(click).strip()
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    hdrs: dict[str, str] = {
        "Content-Type": "application/json; charset=utf-8",
    }
    if token:
        hdrs["Authorization"] = f"Bearer {token}" if not token.startswith(("Bearer ", "Basic ")) else token

    errors: list[str] = []
    for base in endpoints:
        # ntfy's root JSON API expects the topic in the payload and accepts the
        # structured title/tags/click/priority fields natively.
        url = f"{base}/"
        try:
            st, _, raw, ms = http_client.fetch(
                url,
                method="POST",
                headers=hdrs,
                body=body,
                timeout=10.0,
                use_proxy=False,
            )
            if 200 <= st < 300:
                return True, f"已推送至 {base}/{topic} ({ms}MS)"
            snippet = raw[:120].decode("utf-8", errors="ignore").strip()
            errors.append(f"{base}: HTTP {st}{f' ({snippet})' if snippet else ''}")
        except Exception as exc:
            errors.append(f"{base}: {exc}")

    detail = "；".join(errors)
    logger.warning("ntfy push failed (%s): %s", raw_priority, detail)
    return False, detail


def send_ntfy(
    title: str,
    message: str,
    tags: str | list[str] = "books",
    priority: str = "default",
    click: str = "",
    cfg: dict[str, Any] | None = None,
    force: bool = False,
) -> tuple[bool, str]:
    s = cfg if cfg is not None else db.get_settings()
    if not force and not s.get("ntfy_enabled"):
        return False, "ntfy disabled"
    return _deliver(s, title, message, tags=tags, priority=priority, click=click)


def notify_new_books(
    added_count: int,
    sample_titles: list[str] | None = None,
    cfg: dict[str, Any] | None = None,
    public_url: str = "",
) -> tuple[bool, str]:
    """Send a concise new-books notification when ntfy is enabled."""
    count = max(0, int(added_count or 0))
    if count <= 0:
        return False, "no new books"
    s = cfg if cfg is not None else db.get_settings()
    if not s.get("ntfy_enabled"):
        return False, "ntfy disabled"
    titles = [" ".join(str(t or "").split()) for t in (sample_titles or []) if str(t or "").strip()]
    lines = [f"本次共入库 {count} 部新书。"]
    if titles:
        remaining = max(0, count - len(titles))
        lines.append("")
        for idx, title in enumerate(titles[:5], 1):
            lines.append(f"{idx}. {title}")
        if remaining > 0:
            lines.append(f"… 其余 {remaining} 部")
    click = str(public_url or s.get("public_url") or "").strip().rstrip("/")
    return _deliver(
        s,
        "新书入库通知",
        "\n".join(lines),
        tags=["books", "package"],
        priority="default",
        click=click,
    )


def test_ntfy(override: dict[str, Any] | None = None) -> tuple[bool, str]:
    s = db.get_settings()
    if override:
        for k in ("ntfy_host", "ntfy_base", "ntfy_url", "ntfy_topic", "ntfy_token"):
            if k in override and override[k] is not None:
                s[k] = override[k]
    return _deliver(
        s,
        "[READER HUB] 通知通道测试",
        "通知通道连通性测试成功。",
        tags=["white_check_mark"],
        priority="default",
    )
