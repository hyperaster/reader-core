import hashlib
import hmac
import ipaddress
import socket
import threading
import time
from typing import Any
from urllib.parse import urljoin, urlparse

import urllib3

from .. import auth, db

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_lock = threading.Lock()
_direct_pool: urllib3.PoolManager | None = None
_proxy_pools: dict[str, urllib3.ProxyManager] = {}


def _no_redirect_retry() -> urllib3.Retry:
    return urllib3.Retry(total=0, connect=0, read=0, status=0, other=0, redirect=False)


def _get_pool(proxy_url: str = "") -> urllib3.PoolManager:
    global _direct_pool
    with _lock:
        if proxy_url:
            p = _proxy_pools.get(proxy_url)
            if p is None:
                parsed_p = urlparse(proxy_url)
                if parsed_p.scheme.lower() in ("socks5", "socks5h", "socks4", "socks4a"):
                    from urllib3.contrib.socks import SOCKSProxyManager

                    p = SOCKSProxyManager(
                        proxy_url,
                        maxsize=16,
                        retries=_no_redirect_retry(),
                    )
                else:
                    p = urllib3.ProxyManager(
                        proxy_url,
                        maxsize=16,
                        retries=_no_redirect_retry(),
                    )
                _proxy_pools[proxy_url] = p
            return p
        if _direct_pool is None:
            _direct_pool = urllib3.PoolManager(
                maxsize=24,
                retries=_no_redirect_retry(),
            )
        return _direct_pool


def resolve_proxy(use_proxy: bool) -> str:
    if not use_proxy:
        return ""
    s = db.get_settings()
    if not s.get("proxy_enabled"):
        return ""
    return str(s.get("proxy_url") or "").strip()


_FAKE_IP_V4 = ipaddress.ip_network("198.18.0.0/15")
_FAKE_IP_V6 = ipaddress.ip_network("2001::/32")


def _is_allowed_public_ip(ip: ipaddress._BaseAddress) -> bool:
    if ip in _FAKE_IP_V4 or ip in _FAKE_IP_V6:
        return True
    return bool(ip.is_global)


def is_private_or_loopback_host(host: str, *, skip_dns: bool = False) -> bool:
    h = (host or "").strip().lower().strip("[]")
    if not h:
        return True
    if h in ("localhost", "localhost.localdomain") or h.endswith(".local") or h.endswith(".internal"):
        return True
    try:
        ip = ipaddress.ip_address(h)
        return not _is_allowed_public_ip(ip)
    except ValueError:
        pass
    if skip_dns:
        return False
    try:
        infos = socket.getaddrinfo(h, None, proto=socket.IPPROTO_TCP)
        for info in infos:
            addr = info[4][0]
            ip = ipaddress.ip_address(addr)
            # Skip common TUN/fake-IP ranges (Mihomo/Clash IPv4 198.18.0.0/15, IPv6 Teredo 2001::/32)
            if _is_allowed_public_ip(ip):
                continue
            return True
    except OSError:
        return True
    return False


def validate_proxy_url(url: str) -> str:
    u = (url or "").strip()
    parsed = urlparse(u)
    if parsed.scheme.lower() not in ("http", "https", "socks5", "socks5h", "socks4", "socks4a") or not parsed.netloc:
        raise ValueError("代理地址仅支持 http/https/socks5/socks5h/socks4 URL")
    return u


def validate_http_url(url: str, *, allow_private: bool = True, skip_dns: bool = False) -> str:
    u = (url or "").strip()
    parsed = urlparse(u)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or not parsed.hostname:
        raise ValueError("仅支持有效的 http/https URL")
    if not allow_private and is_private_or_loopback_host(parsed.hostname, skip_dns=skip_dns):
        raise PermissionError("拒绝访问内网或回环地址 (SSRF 防护)")
    return u


def sign_proxy_url(source_id: str, target_url: str, referer: str = "", ttl_sec: int = 86400) -> str:
    exp = int(time.time()) + int(ttl_sec)
    msg = f"img|{source_id}|{target_url}|{referer}|{exp}".encode("utf-8")
    mac = hmac.new(auth.get_secret(), msg, hashlib.sha256).hexdigest()[:24]
    return f"{exp}.{mac}"


def verify_proxy_url(source_id: str, target_url: str, sig: str, referer: str = "") -> bool:
    if not sig:
        return False
    parts = sig.split(".", 1)
    if len(parts) != 2:
        return False
    exp_raw, mac = parts
    try:
        exp = int(exp_raw)
    except (TypeError, ValueError):
        return False
    if exp < int(time.time()):
        return False
    msg = f"img|{source_id}|{target_url}|{referer}|{exp}".encode("utf-8")
    expected = hmac.new(auth.get_secret(), msg, hashlib.sha256).hexdigest()[:24]
    if not hmac.compare_digest(expected, mac):
        return False
    return True


def fetch(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 15.0,
    use_proxy: bool = False,
    proxy_url_override: str = "",
    allow_private: bool = True,
    max_redirects: int = 5,
    max_bytes: int = 8 * 1024 * 1024,
) -> tuple[int, dict[str, str], bytes, int]:
    if max_bytes <= 0:
        raise ValueError("max_bytes 必须为正数")
    t0 = time.monotonic()
    hdrs: dict[str, str] = {"User-Agent": DEFAULT_UA, "Accept": "*/*"}
    if headers:
        existing_lower = {k.lower(): k for k in hdrs}
        for k, v in headers.items():
            lk = k.lower()
            if lk in existing_lower and existing_lower[lk] != k:
                del hdrs[existing_lower[lk]]
            hdrs[k] = v
            existing_lower[lk] = k
    proxy_url = proxy_url_override or resolve_proxy(use_proxy)
    pool = _get_pool(proxy_url)

    cur_url = validate_http_url(url, allow_private=allow_private, skip_dns=bool(proxy_url))
    cur_method = method.upper()
    cur_body = body

    for _ in range(max_redirects + 1):
        resp = pool.request(
            cur_method,
            cur_url,
            headers=hdrs,
            body=cur_body,
            timeout=urllib3.Timeout(connect=min(4.5, timeout), read=timeout),
            retries=_no_redirect_retry(),
            preload_content=False,
            decode_content=True,
        )
        released = False
        try:
            status = int(resp.status)
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            if status in (301, 302, 303, 307, 308) and resp_headers.get("location"):
                next_url = urljoin(cur_url, resp_headers["location"])
                cur_url = validate_http_url(next_url, allow_private=allow_private, skip_dns=bool(proxy_url))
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


def fetch_json(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 15.0,
    use_proxy: bool = False,
    allow_private: bool = True,
) -> tuple[int, Any, int]:
    import json

    st, _, raw, ms = fetch(
        url,
        method=method,
        headers=headers,
        body=body,
        timeout=timeout,
        use_proxy=use_proxy,
        allow_private=allow_private,
    )
    data = json.loads(raw.decode("utf-8", errors="replace")) if raw else {}
    return st, data, ms
