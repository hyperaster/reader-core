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
    tags: str = "books",
    priority: str = "default",
) -> tuple[bool, str]:
    endpoints = _resolve_endpoints(cfg)
    topic = str(cfg.get("ntfy_topic") or "").strip().lstrip("/")
    token = str(cfg.get("ntfy_token") or "").strip()
    if not endpoints or not topic:
        return False, "请先填写内网直连地址（或公网备用地址）与推送目标话题"

    prefixed = title if title.startswith("[") else f"[READER HUB] {title}"
    hdrs: dict[str, str] = {
        "Title": _encode_header(prefixed),
        "Tags": tags,
        "Priority": priority,
        "Content-Type": "text/plain; charset=utf-8",
    }
    if token:
        hdrs["Authorization"] = f"Bearer {token}" if not token.startswith(("Bearer ", "Basic ")) else token

    errors: list[str] = []
    for base in endpoints:
        url = f"{base}/{topic}"
        try:
            st, _, raw, ms = http_client.fetch(
                url,
                method="POST",
                headers=hdrs,
                body=message.encode("utf-8"),
                timeout=10.0,
                use_proxy=False,
            )
            if 200 <= st < 300:
                return True, f"已推送至 {base}/{topic} ({ms}MS)"
            snippet = raw[:120].decode("utf-8", errors="ignore").strip()
            errors.append(f"{base}: HTTP {st}{f' ({snippet})' if snippet else ''}")
        except Exception as exc:
            errors.append(f"{base}: {exc}")

    return False, "；".join(errors)


def send_ntfy(title: str, message: str, tags: str = "books", priority: str = "default") -> tuple[bool, str]:
    s = db.get_settings()
    if not s.get("ntfy_enabled"):
        return False, "ntfy disabled"
    return _deliver(s, title, message, tags=tags, priority=priority)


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
        tags="white_check_mark",
        priority="default",
    )
