"""Suwayomi client, downloader, GraphQL, and managed-kernel package."""
from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlparse

_METADATA_HOSTS = {
    "metadata",
    "metadata.google.internal",
    "instance-data",
    "instance-data.ec2.internal",
}
_METADATA_IPS = {
    ipaddress.ip_address("100.100.100.200"),
    ipaddress.ip_address("fd00:ec2::254"),
}


def normalize_http_url(
    url: str,
    *,
    label: str = "URL",
    allow_query: bool = True,
    allow_private: bool = True,
) -> str:
    """Validate an HTTP(S) URL and reject credential or link-local SSRF forms."""
    raw = str(url or "").strip()
    if not raw:
        raise ValueError(f"{label} 不能为空")
    if any(ord(ch) < 32 or ch.isspace() for ch in raw):
        raise ValueError(f"{label} 不能包含空白或控制字符")
    try:
        parsed = urlparse(raw)
        port = parsed.port
        host = (parsed.hostname or "").strip().lower().strip("[]").rstrip(".")
    except ValueError as exc:
        raise ValueError(f"{label} 格式错误: {exc}") from exc
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc or not host:
        raise ValueError(f"{label} 必须是有效的 http:// 或 https:// 地址")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError(f"{label} 不允许包含用户名或密码")
    if port is not None and not (1 <= port <= 65535):
        raise ValueError(f"{label} 端口无效")
    if parsed.fragment or (not allow_query and parsed.query):
        raise ValueError(f"{label} 不能包含查询参数或片段")
    if host in _METADATA_HOSTS:
        raise ValueError(f"{label} 不允许指向云元数据服务")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        try:
            ip = ipaddress.ip_address(socket.inet_aton(host))
        except OSError:
            ip = None
    if ip is not None:
        if ip in _METADATA_IPS:
            raise ValueError(f"{label} 不允许指向云元数据服务")
        if ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved:
            raise ValueError(f"{label} 不允许指向链路本地、未指定或保留地址")
        if not allow_private and not ip.is_global:
            raise ValueError(f"{label} 不允许指向内网或回环地址")
    return raw
