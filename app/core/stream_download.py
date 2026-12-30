"""Resilient streaming downloader with strict proxy and TLS fallback support."""
from __future__ import annotations

import base64
import http.client
import os
import re
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
import zipfile
from pathlib import Path
from typing import Any, Callable
from urllib import error as urlerror
from urllib import request as urlrequest
from urllib.parse import unquote, urljoin, urlparse

from ..suwayomi import normalize_http_url

try:
    import urllib3
except ImportError:  # pragma: no cover - exercised only in bare environments
    urllib3 = None  # type: ignore[assignment]


_RETRY_DELAYS = (2.0, 4.0, 8.0, 16.0, 30.0)
_CHUNK = 64 * 1024
_MAX_REDIRECTS = 8
_MAX_RANGE_RESETS = 4
_ASCII_WHITESPACE = b" \t\r\n\f\v"
_REDIRECT_STATUSES = {301, 302, 303, 307, 308}
_PROXY_SCHEMES = {"http", "https", "socks5", "socks5h", "socks4", "socks4a"}
_SOCKS_SCHEMES = {"socks5", "socks5h", "socks4", "socks4a"}
_CONTENT_RANGE_RE = re.compile(
    r"^\s*bytes\s+(\d+)\s*-\s*(\d+)\s*/\s*(\d+|\*)\s*$", re.IGNORECASE
)


class _RetryableError(RuntimeError):
    def __init__(self, message: str, *, expected_total: int = 0) -> None:
        super().__init__(message)
        self.expected_total = max(0, int(expected_total or 0))


class _IncompleteDownload(_RetryableError):
    pass


class _PermanentError(RuntimeError):
    pass


class _TransportUnavailable(RuntimeError):
    pass


def _build_ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.options |= getattr(ssl, "OP_IGNORE_UNEXPECTED_EOF", 0)
    return ctx


def _sanitize(text: str, proxy_url: str) -> str:
    out = str(text or "")
    proxy = str(proxy_url or "").strip()
    if not proxy:
        return out
    for value in sorted({proxy, proxy.rstrip("/")}, key=len, reverse=True):
        if value:
            out = out.replace(value, "<proxy>")
    return out


def _normalize_proxy_url(proxy_url: str) -> str:
    raw = str(proxy_url or "").strip()
    if not raw:
        return ""
    if any(ord(ch) < 32 or ch.isspace() for ch in raw):
        raise ValueError("代理地址不能包含空白或控制字符")
    try:
        parsed = urlparse(raw)
        port = parsed.port
    except ValueError:
        raise ValueError("代理地址格式错误") from None
    if (
        parsed.scheme.lower() not in _PROXY_SCHEMES
        or not parsed.netloc
        or not parsed.hostname
    ):
        raise ValueError("代理地址仅支持 http/https/socks5/socks5h/socks4/socks4a URL")
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("代理地址端口无效")
    return raw


def apply_github_mirror(url: str, mirror: str) -> str:
    """Prefix https://github.com/ URLs with mirror base URL (idempotent)."""
    raw = str(url or "")
    base = str(mirror or "").strip().rstrip("/")
    if not base or not raw.startswith("https://github.com/"):
        return raw
    prefix = base + "/"
    return raw if raw.startswith(prefix) else prefix + raw


def _candidate_urls(
    url: str, mirror: str, *, allow_private_mirror: bool
) -> list[tuple[str, bool]]:
    original = normalize_http_url(
        url, label="下载地址", allow_query=True, allow_private=False
    )
    candidates: list[tuple[str, bool]] = []
    if mirror and original.startswith("https://github.com/"):
        mirrored_raw = apply_github_mirror(original, mirror)
        if mirrored_raw != original:
            try:
                mirrored = normalize_http_url(
                    mirrored_raw,
                    label="镜像下载地址",
                    allow_query=True,
                    allow_private=allow_private_mirror,
                )
            except (ValueError, PermissionError):
                mirrored = ""
            if mirrored and mirrored != original:
                candidates.append((mirrored, allow_private_mirror))
    candidates.append((original, False))
    return candidates


def _retry_delay(retry_number: int) -> float:
    if not _RETRY_DELAYS:
        return 0.0
    index = min(max(0, int(retry_number)), len(_RETRY_DELAYS) - 1)
    return float(_RETRY_DELAYS[index])


def _sleep_before_retry(retry_number: int) -> None:
    delay = _retry_delay(retry_number)
    if delay > 0:
        time.sleep(delay)


def _network_error_types() -> tuple[type[BaseException], ...]:
    types: list[type[BaseException]] = [
        ssl.SSLError,
        OSError,
        TimeoutError,
        http.client.HTTPException,
        EOFError,
    ]
    if urllib3 is not None:
        types.append(urllib3.exceptions.HTTPError)
    return tuple(types)


_NETWORK_ERRORS = _network_error_types()


def _part_size(part_path: Path) -> int:
    try:
        return part_path.stat().st_size
    except FileNotFoundError:
        return 0


def _response_status(resp: Any) -> int:
    for attr in ("status", "code", "status_code"):
        value = getattr(resp, attr, None)
        if value is not None:
            return int(value)
    raise _PermanentError("响应缺少 HTTP 状态码")


def _headers_dict(headers: Any) -> dict[str, str]:
    result: dict[str, str] = {}
    if headers is None or not hasattr(headers, "items"):
        return result
    for key, value in headers.items():
        result.setdefault(str(key).lower(), str(value))
    return result


def _close_response(resp: Any) -> None:
    if resp is None:
        return
    close = getattr(resp, "close", None)
    if callable(close):
        try:
            close()
        except Exception:
            pass


def _redirect_target(cur_url: str, location: str, *, allow_private: bool) -> str:
    try:
        next_url = urljoin(cur_url, location)
        return normalize_http_url(
            next_url,
            label="重定向地址",
            allow_query=True,
            allow_private=allow_private,
        )
    except (ValueError, PermissionError):
        raise _PermanentError("重定向地址无效") from None


def _parse_content_length(headers: dict[str, str]) -> int:
    raw = headers.get("content-length")
    if raw is None:
        return 0
    match = re.fullmatch(r"\s*(\d+)\s*", raw)
    return int(match.group(1)) if match else 0


def _parse_content_range(raw: str | None) -> tuple[int, int, int]:
    if not raw:
        raise ValueError("missing Content-Range")
    match = _CONTENT_RANGE_RE.fullmatch(raw)
    if not match:
        raise ValueError("invalid Content-Range")
    start = int(match.group(1))
    end = int(match.group(2))
    total = 0 if match.group(3) == "*" else int(match.group(3))
    if end < start or (total > 0 and end >= total):
        raise ValueError("invalid Content-Range")
    return start, end, total


def _download_headers(user_agent: str, offset: int) -> dict[str, str]:
    headers = {
        "User-Agent": user_agent or "ReaderHub/1.0",
        "Accept": "*/*",
        "Accept-Encoding": "identity",
    }
    if offset > 0:
        headers["Range"] = f"bytes={offset}-"
    return headers


def _fetch_headers(
    user_agent: str, headers: dict[str, str] | None
) -> dict[str, str]:
    merged = {
        "User-Agent": user_agent or "ReaderHub/1.0",
        "Accept": "*/*",
        "Accept-Encoding": "identity",
    }
    if headers:
        for raw_key, raw_value in headers.items():
            key, value = str(raw_key), str(raw_value)
            if (
                not key
                or any(ch in key for ch in "\r\n\x00")
                or any(ch in value for ch in "\r\n\x00")
            ):
                raise ValueError("HTTP 请求头无效")
            for existing in list(merged):
                if existing.lower() == key.lower():
                    del merged[existing]
            merged[key] = value
    return merged


def _no_retry() -> Any:
    if urllib3 is None:
        return None
    return urllib3.Retry(total=0, connect=0, read=0, status=0, other=0, redirect=False)


def _urllib3_pool(proxy_url: str) -> Any:
    if urllib3 is None:
        raise _TransportUnavailable("当前环境缺少 urllib3")
    ssl_context = _build_ssl_context()
    common: dict[str, Any] = {
        "maxsize": 8,
        "ssl_context": ssl_context,
        "retries": _no_retry(),
    }
    if not proxy_url:
        return urllib3.PoolManager(**common)
    scheme = urlparse(proxy_url).scheme.lower()
    if scheme in _SOCKS_SCHEMES:
        try:
            from urllib3.contrib.socks import SOCKSProxyManager
        except ImportError:
            raise _TransportUnavailable(
                "当前环境缺少 PySocks，无法使用 SOCKS 代理"
            ) from None
        return SOCKSProxyManager(proxy_url, **common)
    return urllib3.ProxyManager(proxy_url, **common)


def _clear_pool(pool: Any) -> None:
    if pool is None:
        return
    clear = getattr(pool, "clear", None)
    if callable(clear):
        try:
            clear()
        except Exception:
            pass


class _StrictProxyHandler(urlrequest.ProxyHandler):
    """ProxyHandler that never silently bypasses an explicitly configured proxy."""

    def __init__(self, proxy_url: str) -> None:
        proxies = {"http": proxy_url, "https": proxy_url} if proxy_url else {}
        super().__init__(proxies)

    def proxy_open(self, req: Any, proxy: str, type: str) -> Any:
        orig_type = req.type
        proxy_type, user, password, hostport = urlrequest._parse_proxy(proxy)
        if proxy_type is None:
            proxy_type = orig_type
        if user and password:
            credentials = f"{unquote(user)}:{unquote(password)}"
            encoded = base64.b64encode(credentials.encode("utf-8")).decode("ascii")
            req.add_header("Proxy-authorization", "Basic " + encoded)
        req.set_proxy(unquote(hostport), proxy_type)
        if orig_type == proxy_type or orig_type == "https":
            return None
        return self.parent.open(req, timeout=req.timeout)


class _NoRedirectHandler(urlrequest.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: Any,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> Any:
        return None


def _urllib_opener(proxy_url: str) -> urlrequest.OpenerDirector:
    ssl_context = _build_ssl_context()
    return urlrequest.build_opener(
        _StrictProxyHandler(proxy_url),
        _NoRedirectHandler(),
        urlrequest.HTTPSHandler(context=ssl_context),
    )


def _download_attempt_core(
    target_url: str,
    part_path: Path,
    *,
    user_agent: str,
    allow_private: bool,
    on_progress: Callable[[int, int], None] | None,
    state: dict[str, int],
    request_once: Callable[[str, dict[str, str]], tuple[Any, int, dict[str, str]]],
    read_chunk: Callable[[Any], bytes],
) -> None:
    for reset_index in range(_MAX_RANGE_RESETS):
        offset = _part_size(part_path)
        headers = _download_headers(user_agent, offset)
        cur_url = target_url
        reset_needed = False
        for hop in range(_MAX_REDIRECTS + 1):
            resp: Any = None
            try:
                resp, status, resp_headers = request_once(cur_url, headers)
                if status in _REDIRECT_STATUSES:
                    location = resp_headers.get("location")
                    if not location:
                        raise _PermanentError(f"HTTP {status} 缺少重定向地址")
                    if hop >= _MAX_REDIRECTS:
                        raise _PermanentError("重定向次数过多")
                    cur_url = _redirect_target(
                        cur_url, location, allow_private=allow_private
                    )
                    continue
                if status == 416:
                    if offset > 0 and reset_index + 1 < _MAX_RANGE_RESETS:
                        part_path.unlink(missing_ok=True)
                        state["expected_total"] = 0
                        reset_needed = True
                        break
                    raise _RetryableError("HTTP 416 Range Not Satisfiable")
                if status == 206:
                    try:
                        start, _end, total = _parse_content_range(
                            resp_headers.get("content-range")
                        )
                    except ValueError as exc:
                        raise _RetryableError(str(exc)) from None
                    if start != offset:
                        raise _RetryableError(
                            "Content-Range 起始位置与本地分片不一致",
                            expected_total=total,
                        )
                    if total > 0:
                        state["expected_total"] = total
                    mode = "ab"
                    downloaded = offset
                elif status == 200:
                    mode = "wb"
                    downloaded = 0
                    total = _parse_content_length(resp_headers)
                    state["expected_total"] = total
                elif 200 <= status < 300:
                    raise _PermanentError(f"不支持的 HTTP 状态: {status}")
                else:
                    message = f"HTTP {status}"
                    if status in (408, 425, 429) or status >= 500:
                        raise _RetryableError(message)
                    raise _PermanentError(message)
                with part_path.open(mode) as out:
                    while True:
                        chunk = read_chunk(resp)
                        if not chunk:
                            break
                        out.write(chunk)
                        downloaded += len(chunk)
                        if on_progress is not None:
                            on_progress(downloaded, total)
                if total > 0 and downloaded < total:
                    raise _IncompleteDownload(
                        f"下载不完整: 已接收 {downloaded}/{total} 字节",
                        expected_total=total,
                    )
                return
            finally:
                _close_response(resp)
        if reset_needed:
            continue


def _download_attempt_urllib3(
    target_url: str,
    part_path: Path,
    *,
    proxy_url: str,
    allow_private: bool,
    user_agent: str,
    on_progress: Callable[[int, int], None] | None,
    read_timeout: float,
    connect_timeout: float,
    state: dict[str, int],
) -> None:
    pool: Any = None
    try:
        pool = _urllib3_pool(proxy_url)
        timeout = urllib3.Timeout(connect=connect_timeout, read=read_timeout)
        retry = _no_retry()

        def request_once(
            url: str, headers: dict[str, str]
        ) -> tuple[Any, int, dict[str, str]]:
            response = pool.request(
                "GET",
                url,
                headers=headers,
                timeout=timeout,
                retries=retry,
                redirect=False,
                preload_content=False,
                decode_content=False,
            )
            return response, _response_status(response), _headers_dict(response.headers)

        def read_chunk(response: Any) -> bytes:
            return response.read(_CHUNK, decode_content=False)

        _download_attempt_core(
            target_url,
            part_path,
            user_agent=user_agent,
            allow_private=allow_private,
            on_progress=on_progress,
            state=state,
            request_once=request_once,
            read_chunk=read_chunk,
        )
    except (_RetryableError, _PermanentError, _TransportUnavailable):
        raise
    except _NETWORK_ERRORS as exc:
        raise _RetryableError(
            _sanitize(f"网络传输失败: {exc}", proxy_url),
            expected_total=state["expected_total"],
        ) from None
    finally:
        _clear_pool(pool)


def _download_attempt_urllib(
    target_url: str,
    part_path: Path,
    *,
    proxy_url: str,
    allow_private: bool,
    user_agent: str,
    on_progress: Callable[[int, int], None] | None,
    read_timeout: float,
    state: dict[str, int],
) -> None:
    if proxy_url and urlparse(proxy_url).scheme.lower() in _SOCKS_SCHEMES:
        raise _TransportUnavailable(
            "当前环境缺少 urllib3+PySocks，无法使用 SOCKS 代理"
        )
    opener = _urllib_opener(proxy_url)
    try:
        def request_once(
            url: str, headers: dict[str, str]
        ) -> tuple[Any, int, dict[str, str]]:
            req = urlrequest.Request(url, headers=headers, method="GET")
            try:
                response = opener.open(req, timeout=read_timeout)
            except urlerror.HTTPError as exc:
                response = exc
            return response, _response_status(response), _headers_dict(response.headers)

        def read_chunk(response: Any) -> bytes:
            return response.read(_CHUNK)

        _download_attempt_core(
            target_url,
            part_path,
            user_agent=user_agent,
            allow_private=allow_private,
            on_progress=on_progress,
            state=state,
            request_once=request_once,
            read_chunk=read_chunk,
        )
    except (_RetryableError, _PermanentError, _TransportUnavailable):
        raise
    except _NETWORK_ERRORS as exc:
        raise _RetryableError(
            _sanitize(f"网络传输失败: {exc}", proxy_url),
            expected_total=state["expected_total"],
        ) from None
    finally:
        close = getattr(opener, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


def _fetch_attempt_core(
    target_url: str,
    *,
    headers: dict[str, str],
    allow_private: bool,
    max_bytes: int,
    request_once: Callable[[str, dict[str, str]], tuple[Any, int, dict[str, str]]],
    read_chunk: Callable[[Any], bytes],
) -> bytes:
    cur_url = target_url
    for hop in range(_MAX_REDIRECTS + 1):
        resp: Any = None
        try:
            resp, status, resp_headers = request_once(cur_url, headers)
            if status in _REDIRECT_STATUSES:
                location = resp_headers.get("location")
                if not location:
                    raise _PermanentError(f"HTTP {status} 缺少重定向地址")
                if hop >= _MAX_REDIRECTS:
                    raise _PermanentError("重定向次数过多")
                cur_url = _redirect_target(
                    cur_url, location, allow_private=allow_private
                )
                continue
            if not (200 <= status < 300):
                message = f"HTTP {status}"
                if status in (408, 425, 429) or status >= 500:
                    raise _RetryableError(message)
                raise _PermanentError(message)
            expected = _parse_content_length(resp_headers)
            if expected > max_bytes:
                raise ValueError("远程响应体超出大小限制")
            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = read_chunk(resp)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("远程响应体超出大小限制")
                chunks.append(chunk)
            if expected > 0 and total < expected:
                raise _RetryableError(
                    f"响应不完整: 已接收 {total}/{expected} 字节",
                    expected_total=expected,
                )
            return b"".join(chunks)
        finally:
            _close_response(resp)
    raise _PermanentError("重定向次数过多")


def _fetch_attempt_urllib3(
    target_url: str,
    *,
    proxy_url: str,
    allow_private: bool,
    headers: dict[str, str],
    timeout: float,
    max_bytes: int,
) -> bytes:
    pool: Any = None
    try:
        pool = _urllib3_pool(proxy_url)
        request_timeout = urllib3.Timeout(
            connect=min(20.0, timeout), read=timeout
        )
        retry = _no_retry()

        def request_once(
            url: str, request_headers: dict[str, str]
        ) -> tuple[Any, int, dict[str, str]]:
            response = pool.request(
                "GET",
                url,
                headers=request_headers,
                timeout=request_timeout,
                retries=retry,
                redirect=False,
                preload_content=False,
                decode_content=False,
            )
            return response, _response_status(response), _headers_dict(response.headers)

        def read_chunk(response: Any) -> bytes:
            return response.read(_CHUNK, decode_content=False)

        return _fetch_attempt_core(
            target_url,
            headers=headers,
            allow_private=allow_private,
            max_bytes=max_bytes,
            request_once=request_once,
            read_chunk=read_chunk,
        )
    except (_RetryableError, _PermanentError, _TransportUnavailable, ValueError):
        raise
    except _NETWORK_ERRORS as exc:
        raise _RetryableError(
            _sanitize(f"网络传输失败: {exc}", proxy_url)
        ) from None
    finally:
        _clear_pool(pool)


def _fetch_attempt_urllib(
    target_url: str,
    *,
    proxy_url: str,
    allow_private: bool,
    headers: dict[str, str],
    timeout: float,
    max_bytes: int,
) -> bytes:
    if proxy_url and urlparse(proxy_url).scheme.lower() in _SOCKS_SCHEMES:
        raise _TransportUnavailable(
            "当前环境缺少 urllib3+PySocks，无法使用 SOCKS 代理"
        )
    opener = _urllib_opener(proxy_url)
    try:
        def request_once(
            url: str, request_headers: dict[str, str]
        ) -> tuple[Any, int, dict[str, str]]:
            req = urlrequest.Request(url, headers=request_headers, method="GET")
            try:
                response = opener.open(req, timeout=timeout)
            except urlerror.HTTPError as exc:
                response = exc
            return response, _response_status(response), _headers_dict(response.headers)

        def read_chunk(response: Any) -> bytes:
            return response.read(_CHUNK)

        return _fetch_attempt_core(
            target_url,
            headers=headers,
            allow_private=allow_private,
            max_bytes=max_bytes,
            request_once=request_once,
            read_chunk=read_chunk,
        )
    except (_RetryableError, _PermanentError, _TransportUnavailable, ValueError):
        raise
    except _NETWORK_ERRORS as exc:
        raise _RetryableError(
            _sanitize(f"网络传输失败: {exc}", proxy_url)
        ) from None
    finally:
        close = getattr(opener, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


def _curl_env(proxy_url: str) -> dict[str, str]:
    env = os.environ.copy()
    for key in ("NO_PROXY", "no_proxy"):
        env.pop(key, None)
    if not proxy_url:
        for key in (
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
        ):
            env.pop(key, None)
    return env


def _run_curl_download(
    target_url: str,
    part_path: Path,
    *,
    proxy_url: str,
    user_agent: str,
    connect_timeout: float,
    read_timeout: float,
    known_total: int,
    on_progress: Callable[[int, int], None] | None,
) -> None:
    cmd = [
        "curl",
        "-fsSL",
        "--location",
        "--continue-at",
        "-",
        "--retry",
        "3",
        "--retry-delay",
        "2",
        "--connect-timeout",
        str(int(connect_timeout)),
        "--speed-limit",
        "1024",
        "--speed-time",
        str(int(max(30.0, read_timeout))),
        "--user-agent",
        user_agent,
    ]
    if proxy_url:
        cmd += ["--proxy", proxy_url]
    cmd += ["-o", str(part_path), target_url]

    stop_event = threading.Event()

    def poll_progress() -> None:
        while not stop_event.wait(0.4):
            try:
                size = _part_size(part_path)
            except OSError:
                continue
            if on_progress is not None:
                try:
                    on_progress(size, known_total)
                except Exception:
                    pass

    thread = threading.Thread(target=poll_progress, daemon=True)
    thread.start()
    try:
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                env=_curl_env(proxy_url),
            )
        except OSError:
            raise _TransportUnavailable("curl 启动失败") from None
    finally:
        stop_event.set()
        thread.join(timeout=1.0)

    if proc.returncode != 0:
        detail = _sanitize((proc.stderr or "").strip(), proxy_url)
        suffix = f": {detail}" if detail else ""
        raise _RetryableError(f"curl 下载失败 (exit {proc.returncode}){suffix}")
    size = _part_size(part_path)
    if on_progress is not None:
        try:
            on_progress(size, known_total)
        except Exception:
            pass
    if known_total > 0 and size < known_total:
        raise _IncompleteDownload(
            f"下载不完整: 已接收 {size}/{known_total} 字节",
            expected_total=known_total,
        )


def _run_curl_fetch_bytes(
    target_url: str,
    *,
    proxy_url: str,
    user_agent: str,
    headers: dict[str, str],
    timeout: float,
    max_bytes: int,
) -> bytes:
    cmd = [
        "curl",
        "-fsSL",
        "--location",
        "--retry",
        "3",
        "--retry-delay",
        "2",
        "--connect-timeout",
        str(int(max(1.0, min(20.0, timeout)))),
        "--speed-limit",
        "1024",
        "--speed-time",
        str(int(max(30.0, timeout))),
        "--user-agent",
        user_agent,
    ]
    if proxy_url:
        cmd += ["--proxy", proxy_url]
    for key, value in headers.items():
        cmd += ["-H", f"{key}: {value}"]
    cmd.append(target_url)

    with tempfile.TemporaryFile() as err_file:
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=err_file,
                env=_curl_env(proxy_url),
            )
        except OSError:
            raise _TransportUnavailable("curl 启动失败") from None
        chunks: list[bytes] = []
        total = 0
        try:
            assert proc.stdout is not None
            while True:
                chunk = proc.stdout.read(_CHUNK)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("远程响应体超出大小限制")
                chunks.append(chunk)
            returncode = proc.wait()
        finally:
            if proc.stdout is not None:
                proc.stdout.close()
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        if returncode != 0:
            err_file.seek(0)
            detail = _sanitize(
                err_file.read().decode("utf-8", "replace").strip(), proxy_url
            )
            suffix = f": {detail}" if detail else ""
            raise _RetryableError(
                f"curl 获取失败 (exit {returncode}){suffix}"
            )
        return b"".join(chunks)


def _download_from_target(
    target_url: str,
    part_path: Path,
    *,
    proxy_url: str,
    allow_private: bool,
    user_agent: str,
    on_progress: Callable[[int, int], None] | None,
    read_timeout: float,
    connect_timeout: float,
    max_retries: int,
) -> None:
    state = {"expected_total": 0}
    last_error: Exception | None = None
    retries = max(0, int(max_retries))
    for attempt in range(retries + 1):
        if attempt > 0:
            _sleep_before_retry(attempt - 1)
        try:
            if urllib3 is not None:
                _download_attempt_urllib3(
                    target_url,
                    part_path,
                    proxy_url=proxy_url,
                    allow_private=allow_private,
                    user_agent=user_agent,
                    on_progress=on_progress,
                    read_timeout=read_timeout,
                    connect_timeout=connect_timeout,
                    state=state,
                )
            else:
                _download_attempt_urllib(
                    target_url,
                    part_path,
                    proxy_url=proxy_url,
                    allow_private=allow_private,
                    user_agent=user_agent,
                    on_progress=on_progress,
                    read_timeout=read_timeout,
                    state=state,
                )
            return
        except _TransportUnavailable as exc:
            last_error = exc
            break
        except _RetryableError as exc:
            last_error = exc
            if exc.expected_total:
                state["expected_total"] = exc.expected_total
            continue
        except _PermanentError:
            raise

    if shutil.which("curl"):
        try:
            _run_curl_download(
                target_url,
                part_path,
                proxy_url=proxy_url,
                user_agent=user_agent,
                connect_timeout=connect_timeout,
                read_timeout=read_timeout,
                known_total=state["expected_total"],
                on_progress=on_progress,
            )
            return
        except _TransportUnavailable:
            raise
        except _RetryableError as exc:
            raise _RetryableError(
                _sanitize(str(exc), proxy_url),
                expected_total=exc.expected_total,
            ) from None

    if isinstance(last_error, _TransportUnavailable):
        if proxy_url and urlparse(proxy_url).scheme.lower() in _SOCKS_SCHEMES:
            raise _TransportUnavailable(
                "SOCKS 代理需要 urllib3+PySocks 或 curl"
            ) from None
        raise last_error
    if last_error is not None:
        raise last_error
    raise _RetryableError("下载失败")


def _fetch_from_target(
    target_url: str,
    *,
    proxy_url: str,
    allow_private: bool,
    user_agent: str,
    headers: dict[str, str],
    timeout: float,
    max_retries: int,
    max_bytes: int,
) -> bytes:
    last_error: Exception | None = None
    retries = max(0, int(max_retries))
    for attempt in range(retries + 1):
        if attempt > 0:
            _sleep_before_retry(attempt - 1)
        try:
            if urllib3 is not None:
                return _fetch_attempt_urllib3(
                    target_url,
                    proxy_url=proxy_url,
                    allow_private=allow_private,
                    headers=headers,
                    timeout=timeout,
                    max_bytes=max_bytes,
                )
            return _fetch_attempt_urllib(
                target_url,
                proxy_url=proxy_url,
                allow_private=allow_private,
                headers=headers,
                timeout=timeout,
                max_bytes=max_bytes,
            )
        except _TransportUnavailable as exc:
            last_error = exc
            break
        except _RetryableError as exc:
            last_error = exc
            continue
        except _PermanentError:
            raise

    if shutil.which("curl"):
        try:
            return _run_curl_fetch_bytes(
                target_url,
                proxy_url=proxy_url,
                user_agent=user_agent,
                headers=headers,
                timeout=timeout,
                max_bytes=max_bytes,
            )
        except _TransportUnavailable:
            raise
        except _RetryableError as exc:
            raise _RetryableError(_sanitize(str(exc), proxy_url)) from None

    if isinstance(last_error, _TransportUnavailable):
        if proxy_url and urlparse(proxy_url).scheme.lower() in _SOCKS_SCHEMES:
            raise _TransportUnavailable(
                "SOCKS 代理需要 urllib3+PySocks 或 curl"
            ) from None
        raise last_error
    if last_error is not None:
        raise last_error
    raise _RetryableError("获取远程内容失败")


def _normalize_expected_kind(expected_kind: str) -> str:
    kind = str(expected_kind or "").strip().lower()
    if kind not in ("", "gzip", "zip", "json", "text"):
        raise ValueError(
            "expected_kind 仅支持空字符串、gzip、zip、json 或 text"
        )
    return kind


def _validation_failed(part_path: Path, message: str) -> None:
    try:
        part_path.unlink(missing_ok=True)
    except OSError:
        pass
    raise RuntimeError(message)


def _validate_download(part_path: Path, expected_kind: str) -> None:
    try:
        size = part_path.stat().st_size
    except FileNotFoundError:
        _validation_failed(part_path, "下载文件为空")
    if size <= 0:
        _validation_failed(part_path, "下载文件为空")
    try:
        with part_path.open("rb") as stream:
            probe = stream.read(512)
    except OSError:
        _validation_failed(part_path, "下载文件无法读取")
    if expected_kind == "gzip":
        if not probe.startswith(b"\x1f\x8b"):
            _validation_failed(part_path, "下载文件不是有效的 gzip 归档")
    elif expected_kind == "zip":
        try:
            is_zip = zipfile.is_zipfile(part_path)
        except (OSError, zipfile.BadZipFile, EOFError):
            is_zip = False
        if not probe.startswith(b"PK\x03\x04") or not is_zip:
            _validation_failed(part_path, "下载文件不是有效的 ZIP 归档")
    elif expected_kind == "json":
        trimmed = probe.lstrip(_ASCII_WHITESPACE)
        if trimmed.startswith(b"\xef\xbb\xbf"):
            trimmed = trimmed[3:].lstrip(_ASCII_WHITESPACE)
        if trimmed[:1] not in (b"{", b"["):
            _validation_failed(part_path, "下载文件不是有效的 JSON 内容")
    elif expected_kind == "text":
        prefix = probe.lstrip(_ASCII_WHITESPACE)
        if prefix.startswith(b"\xef\xbb\xbf"):
            prefix = prefix[3:]
        prefix = prefix.strip().lower()
        if prefix.startswith((b"<!doctype html", b"<html")):
            _validation_failed(part_path, "下载文件是 HTML 错误页面")


def download_file(
    url: str,
    dst: Path,
    *,
    proxy_url: str = "",
    mirror: str = "",
    user_agent: str = "ReaderHub/1.0",
    on_progress: Callable[[int, int], None] | None = None,
    read_timeout: float = 45.0,
    connect_timeout: float = 20.0,
    max_retries: int = 5,
    expected_kind: str = "",
    allow_private_mirror: bool = True,
) -> int:
    """Download `url` atomically to `dst` with Range resume, OpenSSL 3 EOF tolerance, strict proxy, mirror->origin fallback, curl same-proxy TLS fallback, and magic validation. Returns final file size in bytes."""
    kind = _normalize_expected_kind(expected_kind)
    proxy = _normalize_proxy_url(proxy_url)
    if float(read_timeout) <= 0 or float(connect_timeout) <= 0:
        raise ValueError("下载超时必须为正数")
    destination = Path(dst)
    part_path = destination.with_name(destination.name + ".part")
    candidates = _candidate_urls(
        url, mirror, allow_private_mirror=allow_private_mirror
    )
    destination.parent.mkdir(parents=True, exist_ok=True)

    last_error: Exception | None = None
    for index, (target_url, allow_private) in enumerate(candidates):
        try:
            _download_from_target(
                target_url,
                part_path,
                proxy_url=proxy,
                allow_private=allow_private,
                user_agent=user_agent,
                on_progress=on_progress,
                read_timeout=float(read_timeout),
                connect_timeout=float(connect_timeout),
                max_retries=max_retries,
            )
            _validate_download(part_path, kind)
            os.replace(part_path, destination)
            return int(destination.stat().st_size)
        except Exception as exc:
            last_error = exc
            if index + 1 < len(candidates):
                try:
                    part_path.unlink(missing_ok=True)
                except OSError:
                    pass
                continue
            detail = _sanitize(str(exc), proxy).strip() or type(exc).__name__
            if isinstance(exc, ValueError):
                raise ValueError(detail) from None
            raise RuntimeError(f"下载失败: {detail}") from None
    raise RuntimeError(
        f"下载失败: {_sanitize(str(last_error or '未知错误'), proxy)}"
    )


def fetch_bytes(
    url: str,
    *,
    proxy_url: str = "",
    mirror: str = "",
    user_agent: str = "ReaderHub/1.0",
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
    max_retries: int = 3,
    max_bytes: int = 16 * 1024 * 1024,
) -> bytes:
    """Fetch small payload (e.g. GitHub API JSON / checksums) through the same resilient urllib3 + strict proxy + curl TLS fallback transport."""
    if max_bytes <= 0:
        raise ValueError("max_bytes 必须为正数")
    if float(timeout) <= 0:
        raise ValueError("timeout 必须为正数")
    proxy = _normalize_proxy_url(proxy_url)
    request_headers = _fetch_headers(user_agent, headers)
    candidates = _candidate_urls(
        url, mirror, allow_private_mirror=True
    )

    last_error: Exception | None = None
    for index, (target_url, allow_private) in enumerate(candidates):
        try:
            return _fetch_from_target(
                target_url,
                proxy_url=proxy,
                allow_private=allow_private,
                user_agent=user_agent,
                headers=request_headers,
                timeout=float(timeout),
                max_retries=max_retries,
                max_bytes=max_bytes,
            )
        except Exception as exc:
            last_error = exc
            if index + 1 < len(candidates):
                continue
            detail = _sanitize(str(exc), proxy).strip() or type(exc).__name__
            if isinstance(exc, ValueError):
                raise ValueError(detail) from None
            raise RuntimeError(f"获取远程内容失败: {detail}") from None
    raise RuntimeError(
        f"获取远程内容失败: {_sanitize(str(last_error or '未知错误'), proxy)}"
    )
