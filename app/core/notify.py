import html
import json
import logging
import os
import re
import smtplib
import time
import urllib.parse
from email.header import Header
from email.message import EmailMessage
from email.utils import formataddr
from typing import Any

from .. import db
from . import http_client

logger = logging.getLogger(__name__)

_TOPIC_INVALID_CHARS = ("/", "?", "#", " ", "\t", "\n", "\r")
_CONTROL_CHARS_RE = re.compile(r"[\r\n\x00]")
_EMAIL_ADDR_RE = re.compile(
    r"^[^@\s<>()\[\]\\,;:\"'`\r\n\x00]+@[^@\s<>()\[\]\\,;:\"'`\r\n\x00]+\.[^@\s<>()\[\]\\,;:\"'`\r\n\x00]+$"
)
_PRIORITY_MAP = {
    "min": 1,
    "low": 2,
    "default": 3,
    "high": 4,
    "max": 5,
    "urgent": 5,
}
_DEFAULT_SUBJECT_PREFIX = "[READER HUB]"
_SMTP_TIMEOUT_SEC = 10


def _sanitize_control_chars(value: Any) -> str:
    return _CONTROL_CHARS_RE.sub("", str(value or ""))


def _has_control_chars(value: Any) -> bool:
    return bool(_CONTROL_CHARS_RE.search(str(value or "")))


def validate_topic(topic: str) -> str:
    """Validate an ntfy topic name and return the trimmed topic."""
    t = str(topic or "").strip()
    if not t:
        raise ValueError("推送目标话题不能为空")
    if any(ch in t for ch in _TOPIC_INVALID_CHARS):
        raise ValueError("NTFY TOPIC 不能包含空格、斜杠或特殊字符")
    return t


def _encode_header(text: str, fallback: str = _DEFAULT_SUBJECT_PREFIX) -> str:
    clean = _sanitize_control_chars(text).strip() or fallback
    try:
        clean.encode("ascii")
        return clean
    except UnicodeEncodeError:
        return Header(clean, "utf-8").encode()


def _normalize_base(url: str) -> str:
    u = str(url or "").strip().rstrip("/")
    if not u:
        return ""
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in u):
        return ""
    if "://" not in u:
        u = "https://" + u
    try:
        parts = urllib.parse.urlsplit(u)
        _ = parts.port
    except ValueError:
        return ""
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc or not parts.hostname:
        return ""
    return u


def _redirect_validator(base: str):
    origin = urllib.parse.urlsplit(base)
    origin_scheme = origin.scheme.lower()
    origin_host = (origin.hostname or "").lower().rstrip(".")
    origin_port = origin.port or (443 if origin_scheme == "https" else 80)

    def validate(target: str) -> None:
        if _CONTROL_CHARS_RE.search(str(target or "")):
            raise ValueError("NTFY 重定向目标包含控制字符")
        try:
            target_parts = urllib.parse.urlsplit(target)
            target_port = target_parts.port
        except ValueError as exc:
            raise ValueError("NTFY 重定向目标地址无效") from exc
        target_scheme = target_parts.scheme.lower()
        target_host = (target_parts.hostname or "").lower().rstrip(".")
        if (
            target_scheme not in ("http", "https")
            or not target_host
            or target_parts.username is not None
            or target_parts.password is not None
        ):
            raise ValueError("禁止 NTFY 重定向到不安全的地址")
        if target_host != origin_host:
            raise ValueError("禁止 NTFY 重定向到第三方主机")
        if target_scheme == origin_scheme:
            if target_port is None:
                target_port = 443 if target_scheme == "https" else 80
            if target_port != origin_port:
                raise ValueError("禁止 NTFY 重定向到不同端口")
            return
        if origin_scheme == "http" and target_scheme == "https":
            if target_port is None:
                target_port = 443
            if target_port == origin_port or (origin_port == 80 and target_port == 443):
                return
        raise ValueError("禁止 NTFY 重定向到不安全的地址")

    return validate


def _resolve_endpoints(cfg: dict[str, Any]) -> list[str]:
    endpoints: list[str] = []
    for key in ("ntfy_host", "ntfy_base"):
        base = _normalize_base(str(cfg.get(key) or ""))
        if base and base not in endpoints:
            endpoints.append(base)
    return endpoints


def _post_ntfy(
    base: str,
    hdrs: dict[str, str],
    body: bytes,
    *,
    timeout: float = 10.0,
    max_redirects: int = 5,
    max_bytes: int = 1024 * 1024,
) -> tuple[int, dict[str, str], bytes, int]:
    t0 = time.monotonic()
    pool = http_client._get_pool("")
    cur_url = http_client.validate_http_url(f"{base}/", allow_private=True)
    cur_method = "POST"
    cur_body: bytes | None = body
    validate_redirect = _redirect_validator(base)

    for _ in range(max_redirects + 1):
        resp = pool.request(
            cur_method,
            cur_url,
            headers=hdrs,
            body=cur_body,
            timeout=http_client.urllib3.Timeout(connect=min(4.5, timeout), read=timeout),
            retries=http_client._no_redirect_retry(),
            preload_content=False,
            decode_content=True,
        )
        released = False
        try:
            status = int(resp.status)
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            if status in (301, 302, 303, 307, 308) and resp_headers.get("location"):
                next_url = urllib.parse.urljoin(cur_url, resp_headers["location"])
                validate_redirect(next_url)
                cur_url = http_client.validate_http_url(next_url, allow_private=True)
                if status == 303 or (status in (301, 302) and cur_method == "POST"):
                    cur_method = "GET"
                    cur_body = None
                continue

            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = resp.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    released = True
                    resp.release_conn()
                    raise ValueError("远程响应体超出大小限制")
                chunks.append(chunk)
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            released = True
            resp.release_conn()
            return status, resp_headers, b"".join(chunks), elapsed_ms
        finally:
            if not released:
                try:
                    resp.release_conn()
                except Exception:
                    pass

    raise RuntimeError("重定向次数过多")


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
    token = _sanitize_control_chars(cfg.get("ntfy_token")).strip()
    if not endpoints or not topic:
        return False, "请先填写内网直连地址（或公网备用地址）与推送目标话题"

    clean_title = _sanitize_control_chars(title).strip() or "通知"
    prefixed = clean_title if clean_title.startswith("[") else f"{_DEFAULT_SUBJECT_PREFIX} {clean_title}"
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
        try:
            st, _, raw, ms = _post_ntfy(base, hdrs, body, timeout=10.0)
            if 200 <= st < 300:
                return True, f"已推送至 {base}/{topic} ({ms}MS)"
            snippet = raw[:120].decode("utf-8", errors="ignore").strip()
            errors.append(f"{base}: HTTP {st}{f' ({snippet})' if snippet else ''}")
        except Exception as exc:
            errors.append(f"{base}: {exc}")

    detail = "；".join(errors)
    logger.warning("ntfy push failed (%s): %s", raw_priority, detail)
    return False, detail


def _validate_email_address(addr: str) -> str:
    if _has_control_chars(addr):
        raise ValueError("邮箱地址包含非法控制字符")
    clean = str(addr or "").strip()
    if not clean or not _EMAIL_ADDR_RE.fullmatch(clean):
        raise ValueError(f"邮箱地址格式无效: {clean or '(空)'}")
    return clean


def _parse_mail_recipients(raw_to: str) -> list[str]:
    if _has_control_chars(raw_to):
        raise ValueError("收件人邮箱包含非法控制字符")
    parts = [p.strip() for p in str(raw_to or "").split(",") if p.strip()]
    if not parts:
        raise ValueError("请先填写通知接收邮箱 (mail_to)")
    return [_validate_email_address(p) for p in parts]


def _resolve_mail_security(cfg: dict[str, Any], relay_from_env: bool) -> str:
    raw_sec = str(cfg.get("mail_security") or "").strip().lower()
    env_sec = os.environ.get("MAIL_SECURITY", "").strip().lower()
    if not raw_sec or (raw_sec == "none" and relay_from_env and env_sec):
        raw_sec = env_sec or "none"
    return raw_sec if raw_sec in ("none", "starttls", "ssl") else "none"


def _parse_relay_host(raw_relay: str, security: str) -> tuple[str, int]:
    if _has_control_chars(raw_relay):
        raise ValueError("SMTP 中继地址包含非法控制字符")
    text = str(raw_relay or "").strip()
    if not text:
        raise ValueError("SMTP 中继地址未配置（请填写 mail_relay_host 或设置环境变量 MAIL_RELAY_HOST）")
    default_port = 465 if security == "ssl" else 587
    if text.startswith("["):
        end = text.find("]")
        if end == -1:
            raise ValueError("SMTP 中继地址格式无效")
        host = text[1:end].strip()
        rest = text[end + 1 :].strip()
        if not rest:
            port = default_port
        elif rest.startswith(":"):
            try:
                port = int(rest[1:])
            except ValueError as exc:
                raise ValueError("SMTP 中继端口无效") from exc
        else:
            raise ValueError("SMTP 中继地址格式无效")
    elif ":" in text:
        host_part, port_part = text.rsplit(":", 1)
        host = host_part.strip()
        try:
            port = int(port_part.strip())
        except ValueError as exc:
            raise ValueError("SMTP 中继端口无效") from exc
    else:
        host = text
        port = default_port

    if not host or any(ch.isspace() for ch in host):
        raise ValueError("SMTP 中继主机名无效")
    if port < 1 or port > 65535:
        raise ValueError("SMTP 中继端口超出范围 (1-65535)")
    return host, port


def _build_email_html(subject: str, message: str, click: str = "") -> str:
    safe_subject = html.escape(subject)
    safe_message = "<br>".join(html.escape(line) for line in str(message or "").splitlines()) or "&nbsp;"
    action_html = ""
    if click:
        safe_url = html.escape(click, quote=True)
        action_html = (
            f'<div style="margin-top:18px;padding-top:14px;border-top:1px solid #262c36;">'
            f'<a href="{safe_url}" style="display:inline-block;padding:8px 14px;'
            f'background:#eab308;color:#0b0d10;font-weight:700;font-size:12px;'
            f'letter-spacing:0.06em;text-decoration:none;border-radius:2px;">OPEN READER HUB</a>'
            f"</div>"
        )
    return (
        '<!doctype html><html><body style="margin:0;padding:24px;background:#0b0d10;'
        'font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;color:#e5e7eb;">'
        '<div style="max-width:560px;margin:0 auto;background:#131720;border:1px solid #262c36;'
        'border-top:3px solid #eab308;border-radius:4px;padding:22px 24px;">'
        '<div style="font-size:11px;letter-spacing:0.14em;color:#eab308;font-weight:700;'
        'text-transform:uppercase;margin-bottom:8px;">READER HUB // NOTIFICATION</div>'
        f'<div style="font-size:17px;font-weight:700;color:#f9fafb;margin-bottom:14px;line-height:1.4;">{safe_subject}</div>'
        f'<div style="font-size:14px;line-height:1.7;color:#cbd5e1;word-break:break-word;">{safe_message}</div>'
        f"{action_html}"
        "</div></body></html>"
    )


def send_email(
    cfg: dict[str, Any],
    title: str,
    message: str,
    *,
    click: str = "",
) -> tuple[bool, str]:
    """Send an email notification using stdlib smtplib and EmailMessage."""
    try:
        recipients = _parse_mail_recipients(str(cfg.get("mail_to") or ""))
        cfg_relay = str(cfg.get("mail_relay_host") or "").strip()
        env_relay = os.environ.get("MAIL_RELAY_HOST", "").strip()
        raw_relay = cfg_relay or env_relay
        security = _resolve_mail_security(cfg, relay_from_env=not bool(cfg_relay))
        host, port = _parse_relay_host(raw_relay, security)

        raw_from_cfg = str(cfg.get("mail_from") or "")
        if _has_control_chars(raw_from_cfg):
            raise ValueError("发件人邮箱包含非法控制字符")
        raw_from = raw_from_cfg.strip() or os.environ.get("MAIL_FROM", "").strip()
        mail_from = _validate_email_address(raw_from) if raw_from else recipients[0]

        raw_username = str(cfg.get("mail_username") or "")
        if _has_control_chars(raw_username):
            raise ValueError("SMTP 用户名包含非法控制字符")
        username = raw_username.strip()
        password = str(cfg.get("mail_password") or "")
        if _has_control_chars(password):
            raise ValueError("SMTP 密码包含非法控制字符")

        prefix = _sanitize_control_chars(cfg.get("mail_subject_prefix") or _DEFAULT_SUBJECT_PREFIX).strip()
        if not prefix:
            prefix = _DEFAULT_SUBJECT_PREFIX
        clean_title = _sanitize_control_chars(title).strip() or "通知"
        subject = clean_title if clean_title.startswith("[") else f"{prefix} {clean_title}"

        plain_text = str(message or "")
        if click:
            plain_text = f"{plain_text}\n\n{click}".strip()

        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = formataddr(("READER HUB", mail_from))
        msg["To"] = ", ".join(recipients)
        msg.set_content(plain_text, subtype="plain", charset="utf-8")
        msg.add_alternative(_build_email_html(subject, str(message or ""), click=click), subtype="html", charset="utf-8")
    except ValueError as exc:
        return False, str(exc)

    t0 = time.monotonic()
    try:
        if security == "ssl":
            with smtplib.SMTP_SSL(host, port, timeout=_SMTP_TIMEOUT_SEC) as server:
                server.ehlo()
                if username and password:
                    server.login(username, password)
                server.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=_SMTP_TIMEOUT_SEC) as server:
                server.ehlo()
                if security == "starttls":
                    server.starttls()
                    server.ehlo()
                if username and password:
                    server.login(username, password)
                server.send_message(msg)
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        return True, f"邮件已发送至 {', '.join(recipients)} ({elapsed_ms}MS)"
    except smtplib.SMTPResponseException as exc:
        err_text = exc.smtp_error.decode("utf-8", errors="ignore") if isinstance(exc.smtp_error, bytes) else str(exc.smtp_error or "")
        if exc.smtp_code == 501 or "501" in err_text:
            hint = "邮件发送失败 (SMTP 501)：发件人地址与邮箱授权账号不一致，请检查「发件人邮箱 (MAIL_FROM)」是否与 QQ 邮箱授权账号一致"
            logger.warning("email push failed (501): host=%s:%s", host, port)
            return False, hint
        logger.warning("email push failed (%s): host=%s:%s", exc.smtp_code, host, port)
        return False, f"邮件发送失败 (SMTP {exc.smtp_code})：{err_text.strip() or '中继服务器拒绝请求'}"
    except Exception as exc:
        logger.warning("email push failed: host=%s:%s err=%s", host, port, type(exc).__name__)
        return False, f"邮件发送失败：{exc}"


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


def send_notification(
    title: str,
    message: str,
    *,
    tags: str | list[str] = "books",
    priority: str = "default",
    click: str = "",
    cfg: dict[str, Any] | None = None,
    force: bool = False,
) -> tuple[bool, str]:
    s = cfg if cfg is not None else db.get_settings()
    channel = str(s.get("notify_channel") or "ntfy").strip().lower()
    if channel == "email":
        return send_email(s, title, message, click=click)
    return send_ntfy(
        title,
        message,
        tags=tags,
        priority=priority,
        click=click,
        cfg=s,
        force=force,
    )


def notify_new_books(
    added_count: int,
    sample_titles: list[str] | None = None,
    cfg: dict[str, Any] | None = None,
    public_url: str = "",
) -> tuple[bool, str]:
    """Send a concise new-books notification via the configured notification channel."""
    count = max(0, int(added_count or 0))
    if count <= 0:
        return False, "no new books"
    s = cfg if cfg is not None else db.get_settings()
    channel = str(s.get("notify_channel") or "ntfy").strip().lower()
    if channel != "email" and not s.get("ntfy_enabled"):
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
    return send_notification(
        "新书入库通知",
        "\n".join(lines),
        tags=["books", "package"],
        priority="default",
        click=click,
        cfg=s,
        force=(channel == "email"),
    )


def test_ntfy(override: dict[str, Any] | None = None) -> tuple[bool, str]:
    s = db.get_settings()
    if override:
        for k in (
            "notify_channel",
            "ntfy_host",
            "ntfy_base",
            "ntfy_topic",
            "ntfy_token",
            "mail_to",
            "mail_relay_host",
            "mail_from",
            "mail_security",
            "mail_username",
            "mail_password",
            "mail_subject_prefix",
        ):
            if k in override and override[k] is not None:
                if k == "mail_password" and override[k] in ("__KEEP__", "********"):
                    continue
                s[k] = override[k]
    return send_notification(
        f"{_DEFAULT_SUBJECT_PREFIX} 通知通道测试",
        "通知通道连通性测试成功。",
        tags=["white_check_mark"],
        priority="default",
        cfg=s,
        force=True,
    )
