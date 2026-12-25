import threading
import time
from typing import Any
from urllib.parse import urlparse

import urllib3

from .. import db

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_lock = threading.Lock()
_direct_pool: urllib3.PoolManager | None = None
_proxy_pools: dict[str, urllib3.ProxyManager] = {}


def _redirect_retry() -> urllib3.Retry:
    # Follow HTTP 301/302/307/308 redirects cleanly without retrying transport errors
    return urllib3.Retry(total=5, connect=0, read=0, status=0, other=0, redirect=5)


def _get_pool(proxy_url: str = "") -> urllib3.PoolManager:
    global _direct_pool
    with _lock:
        if proxy_url:
            p = _proxy_pools.get(proxy_url)
            if p is None:
                p = urllib3.ProxyManager(
                    proxy_url,
                    maxsize=16,
                    retries=_redirect_retry(),
                    cert_reqs="CERT_NONE",
                )
                _proxy_pools[proxy_url] = p
            return p
        if _direct_pool is None:
            _direct_pool = urllib3.PoolManager(
                maxsize=24,
                retries=_redirect_retry(),
                cert_reqs="CERT_NONE",
            )
        return _direct_pool


def resolve_proxy(use_proxy: bool) -> str:
    if not use_proxy:
        return ""
    s = db.get_settings()
    if not s.get("proxy_enabled"):
        return ""
    return str(s.get("proxy_url") or "").strip()


def validate_http_url(url: str) -> str:
    u = (url or "").strip()
    parsed = urlparse(u)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("仅支持有效的 http/https URL")
    return u


def fetch(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 15.0,
    use_proxy: bool = False,
    proxy_url_override: str = "",
) -> tuple[int, dict[str, str], bytes, int]:
    t0 = time.monotonic()
    hdrs = {"User-Agent": DEFAULT_UA, "Accept": "*/*"}
    if headers:
        hdrs.update(headers)
    proxy_url = proxy_url_override or resolve_proxy(use_proxy)
    pool = _get_pool(proxy_url)
    resp = pool.request(
        method.upper(),
        url,
        headers=hdrs,
        body=body,
        timeout=urllib3.Timeout(connect=min(8.0, timeout), read=timeout),
        retries=_redirect_retry(),
    )
    elapsed_ms = int((time.monotonic() - t0) * 1000)
    resp_headers = {k.lower(): v for k, v in resp.headers.items()}
    return int(resp.status), resp_headers, resp.data, elapsed_ms


def fetch_json(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 15.0,
    use_proxy: bool = False,
) -> tuple[int, Any, int]:
    import json

    st, _, raw, ms = fetch(url, method=method, headers=headers, body=body, timeout=timeout, use_proxy=use_proxy)
    data = json.loads(raw.decode("utf-8", errors="replace")) if raw else {}
    return st, data, ms
