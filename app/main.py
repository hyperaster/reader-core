import gzip
import json
import logging
import mimetypes
import os
import re
import signal
import sys
import threading
import zlib
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

from . import APP_NAME, APP_VERSION, config, db
from .api.router import handle_api
from .core import scheduler
from .suwayomi import manager as suwayomi_manager

mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")

_MAX_BODY_BYTES = 2 * 1024 * 1024
_LARGE_BODY_BYTES = 52 * 1024 * 1024
_DICT_IMPORT_BODY_BYTES = 512 * 1024 * 1024
_LARGE_BODY_PATHS = {
    "/api/admin/suwayomi/extensions/upload",
}
_LARGE_BODY_PATTERNS = (
    re.compile(r"/api/admin/books/\d+/cover"),
)
_GZIP_TYPES = {
    "application/json",
    "text/html",
    "application/xml",
    "application/atom+xml",
}
_STREAM_CHUNK_BYTES = 64 * 1024
_SKIP_EXTRA_HEADERS = {
    "content-length",
    "content-range",
    "accept-ranges",
    "transfer-encoding",
    "connection",
    "x-content-type-options",
}


def _header_get(headers: dict[str, str] | None, name: str) -> str | None:
    if not headers:
        return None
    target = name.lower()
    for key, value in headers.items():
        if str(key).lower() == target:
            return str(value)
    return None


def _header_set(headers: dict[str, str], name: str, value: str) -> None:
    target = name.lower()
    for key in list(headers):
        if str(key).lower() == target:
            del headers[key]
    headers[name] = value


def _merge_vary(current: str | None, token: str = "Accept-Encoding") -> str:
    values = [part.strip() for part in (current or "").split(",") if part.strip()]
    if not any(part.lower() == token.lower() for part in values):
        values.append(token)
    return ", ".join(values)


def _etag_matches(if_none_match: str | None, etag: str | None) -> bool:
    if not if_none_match or not etag:
        return False

    def _normalize(tag: str) -> str:
        tag = tag.strip()
        if tag.startswith(("W/", "w/")):
            tag = tag[2:].strip()
        return tag

    wanted = _normalize(etag)
    for token in if_none_match.split(","):
        candidate = token.strip()
        if candidate == "*" or _normalize(candidate) == wanted:
            return True
    return False


def _accepts_gzip(value: str | None) -> bool:
    if not value:
        return False
    for part in value.split(","):
        bits = [bit.strip() for bit in part.split(";")]
        coding = bits[0].lower() if bits else ""
        if coding not in ("gzip", "x-gzip"):
            continue
        q = 1.0
        for param in bits[1:]:
            if param.lower().startswith("q="):
                try:
                    q = float(param.split("=", 1)[1].strip())
                except ValueError:
                    q = 0.0
        if q > 0:
            return True
    return False


class ReaderHubHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, format: str, *args: object) -> None:
        return

    def _unread_body(self) -> bool:
        if self.headers.get("Transfer-Encoding"):
            return True
        raw_cl = self.headers.get("Content-Length")
        try:
            clen = int(raw_cl or "0")
        except (TypeError, ValueError):
            return True
        return clen > 0 and not getattr(self, "_body_consumed", False)

    def _body_limit_for_path(self) -> int:
        path = urlparse(self.path).path
        if path == "/api/admin/dict/import":
            return _DICT_IMPORT_BODY_BYTES
        if path in _LARGE_BODY_PATHS or any(p.fullmatch(path) for p in _LARGE_BODY_PATTERNS):
            return _LARGE_BODY_BYTES
        return _MAX_BODY_BYTES

    def _read_body(self) -> tuple[bytes, int]:
        raw_cl = self.headers.get("Content-Length")
        if not raw_cl:
            self._body_consumed = True
            return b"", 0
        try:
            clen = int(raw_cl)
        except ValueError:
            return b"", 400
        if clen < 0:
            return b"", 400
        if clen > self._body_limit_for_path():
            return b"", 413
        if clen == 0:
            self._body_consumed = True
            return b"", 0
        raw = self.rfile.read(clen)
        self._body_consumed = True
        return raw, 0

    def _send_response_headers(
        self,
        status: int,
        content_type: str | None,
        content_length: int | None,
        extra_headers: dict[str, str] | None = None,
        *,
        etag: str | None = None,
        accept_ranges: bool = False,
        content_range: str | None = None,
        transfer_chunked: bool = False,
    ) -> None:
        headers = dict(extra_headers or {})
        effective_etag = etag or _header_get(headers, "ETag")
        self.send_response(status)
        header_type = _header_get(headers, "Content-Type") or content_type
        if header_type:
            self.send_header("Content-Type", header_type)
        if transfer_chunked:
            self.send_header("Transfer-Encoding", "chunked")
        elif content_length is not None:
            self.send_header("Content-Length", str(content_length))
        self.send_header("X-Content-Type-Options", "nosniff")
        if effective_etag:
            self.send_header("ETag", effective_etag)
        if accept_ranges:
            self.send_header("Accept-Ranges", "bytes")
        if content_range:
            self.send_header("Content-Range", content_range)
        header_vary = _header_get(headers, "Vary")
        if header_vary:
            self.send_header("Vary", header_vary)
        header_encoding = _header_get(headers, "Content-Encoding")
        if header_encoding:
            self.send_header("Content-Encoding", header_encoding)
        skip_direct = {
            "content-type",
            "etag",
            "vary",
            "content-encoding",
            *_SKIP_EXTRA_HEADERS,
        }
        for key, value in headers.items():
            if str(key).lower() in skip_direct:
                continue
            self.send_header(key, value)
        if self._unread_body():
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()

    def _send_not_modified(self, etag: str, extra_headers: dict[str, str] | None = None) -> None:
        headers = dict(extra_headers or {})
        _header_set(headers, "ETag", etag)
        self._send_response_headers(304, None, None, headers, etag=etag)

    def _can_gzip(self, content_type: str, size: int, extra_headers: dict[str, str] | None) -> bool:
        if size < 2048:
            return False
        media_type = (content_type or "").split(";", 1)[0].strip().lower()
        if media_type not in _GZIP_TYPES:
            return False
        if _header_get(extra_headers, "Content-Encoding"):
            return False
        return _accepts_gzip(self.headers.get("Accept-Encoding"))

    @staticmethod
    def _make_etag(st: os.stat_result) -> str:
        return f'"{st.st_mtime_ns:x}-{st.st_size:x}"'

    @staticmethod
    def _parse_range(value: str, size: int) -> tuple[int, int] | None:
        match = re.fullmatch(r"\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*", value.strip(), re.I)
        if not match:
            return None
        start_s, end_s = match.group(1), match.group(2)
        if not start_s and not end_s:
            return None
        if not start_s:
            suffix = int(end_s)
            if suffix <= 0 or size <= 0:
                raise ValueError("invalid suffix range")
            start = max(0, size - suffix)
            return start, size - 1
        start = int(start_s)
        if start < 0 or start >= size:
            raise ValueError("range start out of bounds")
        if end_s:
            end = min(int(end_s), size - 1)
            if end < start:
                raise ValueError("range end before start")
        else:
            end = size - 1
        return start, end

    def _write_chunk(self, data: bytes) -> None:
        self.wfile.write(f"{len(data):x}\r\n".encode("ascii"))
        self.wfile.write(data)
        self.wfile.write(b"\r\n")

    def _stream_file_identity(self, path: str, start: int, length: int) -> None:
        try:
            with open(path, "rb") as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(_STREAM_CHUNK_BYTES, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _stream_file_gzip(self, path: str) -> None:
        try:
            compressor = zlib.compressobj(6, zlib.DEFLATED, 16 + zlib.MAX_WBITS)
            with open(path, "rb") as fh:
                while True:
                    chunk = fh.read(_STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    out = compressor.compress(chunk)
                    if out:
                        self._write_chunk(out)
                tail = compressor.flush()
                if tail:
                    self._write_chunk(tail)
                self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_file_response(
        self,
        status: int,
        file_path: os.PathLike[str] | str,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
        *,
        etag: str | None = None,
        head_only: bool = False,
    ) -> None:
        target = os.fspath(file_path)
        try:
            st = os.stat(target)
            if not os.path.isfile(target):
                raise FileNotFoundError(target)
        except OSError:
            self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8", head_only=head_only)
            return

        size = int(st.st_size)
        headers = dict(extra_headers or {})
        etag = str(etag or _header_get(headers, "ETag") or "").strip() or self._make_etag(st)
        if _etag_matches(self.headers.get("If-None-Match"), etag):
            self._send_not_modified(etag, extra_headers)
            return

        _header_set(headers, "Accept-Ranges", "bytes")
        range_value = self.headers.get("Range") if status == 200 else None
        if range_value:
            try:
                parsed = self._parse_range(range_value, size)
            except ValueError:
                _header_set(headers, "Content-Range", f"bytes */{size}")
                self._send_response_headers(
                    416,
                    "text/plain; charset=utf-8",
                    0,
                    headers,
                    etag=etag,
                    accept_ranges=True,
                    content_range=_header_get(headers, "Content-Range"),
                )
                return
            if parsed is not None:
                start, end = parsed
                length = end - start + 1
                _header_set(headers, "Content-Range", f"bytes {start}-{end}/{size}")
                self._send_response_headers(
                    206,
                    content_type,
                    length,
                    headers,
                    etag=etag,
                    accept_ranges=True,
                    content_range=_header_get(headers, "Content-Range"),
                )
                if not head_only:
                    self._stream_file_identity(target, start, length)
                return

        if (
            self.request_version == "HTTP/1.1"
            and self._can_gzip(content_type, size, headers)
        ):
            _header_set(headers, "Content-Encoding", "gzip")
            _header_set(headers, "Vary", _merge_vary(_header_get(headers, "Vary")))
            self._send_response_headers(
                status,
                content_type,
                None,
                headers,
                etag=etag,
                accept_ranges=True,
                transfer_chunked=True,
            )
            if not head_only:
                self._stream_file_gzip(target)
            return

        self._send_response_headers(
            status,
            content_type,
            size,
            headers,
            etag=etag,
            accept_ranges=True,
        )
        if not head_only:
            if (
                self.request_version == "HTTP/1.1"
                and _header_get(headers, "Content-Encoding") == "gzip"
            ):
                self._stream_file_gzip(target)
            else:
                self._stream_file_identity(target, 0, size)

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
        head_only: bool = False,
        etag: str | None = None,
    ) -> None:
        headers = dict(extra_headers or {})
        effective_etag = str(etag or _header_get(headers, "ETag") or "").strip()
        if effective_etag and _etag_matches(self.headers.get("If-None-Match"), effective_etag):
            self._send_not_modified(effective_etag, headers)
            return
        if status in (204, 304):
            self._send_response_headers(status, None, None, headers, etag=effective_etag)
            return
        if not _header_get(headers, "Content-Encoding") and self._can_gzip(content_type, len(data), headers):
            data = gzip.compress(data)
            _header_set(headers, "Content-Encoding", "gzip")
            _header_set(headers, "Vary", _merge_vary(_header_get(headers, "Vary")))
        self._send_response_headers(status, content_type, len(data), headers, etag=effective_etag)
        if not head_only and data:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _serve_static(self, raw_path: str, head_only: bool = False) -> None:
        parsed = urlparse(raw_path)
        rel = unquote(parsed.path).lstrip("/")
        web_root = config.WEB_DIR.resolve()
        if not web_root.exists():
            self._send_bytes(503, b"Frontend bundle not built", "text/plain; charset=utf-8", head_only=head_only)
            return

        target = (web_root / (rel or "index.html")).resolve()
        if os.path.commonpath([str(web_root), str(target)]) != str(web_root):
            self._send_bytes(403, b"Forbidden", "text/plain; charset=utf-8", head_only=head_only)
            return

        if not target.is_file():
            if rel.startswith(("assets/", "icons/")):
                self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8", head_only=head_only)
                return
            target = web_root / "index.html"
            if not target.is_file():
                self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8", head_only=head_only)
                return

        mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if mime.startswith("text/") or mime == "application/javascript":
            mime += "; charset=utf-8"
        cache = "public, max-age=31536000, immutable" if rel.startswith("assets/") else "no-cache, must-revalidate"
        self._send_file_response(
            200,
            target,
            mime,
            {"Cache-Control": cache},
            head_only=head_only,
        )

    def _dispatch(self, method: str) -> None:
        self._body_consumed = False
        try:
            raw_p = urlparse(self.path).path
            if raw_p.startswith("/api/") or raw_p == "/api" or raw_p == "/opds" or raw_p.startswith("/opds/"):
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                hdrs["x-remote-addr"] = self.client_address[0] if self.client_address else ""
                body = b""
                if method in ("POST", "PUT", "PATCH", "DELETE"):
                    body, err_code = self._read_body()
                    if err_code:
                        limit_mb = self._body_limit_for_path() // (1024 * 1024)
                        msg = f"请求体超过 {limit_mb} MB 上限" if err_code == 413 else "非法的 Content-Length 请求头"
                        raw = json.dumps({"ok": False, "error": msg}, ensure_ascii=False).encode("utf-8")
                        self._send_bytes(err_code, raw, "application/json; charset=utf-8")
                        return
                resp = handle_api(method, self.path, hdrs, body)
                file_path = getattr(resp, "file_path", None)
                etag = getattr(resp, "etag", None)
                if file_path:
                    self._send_file_response(
                        resp.status,
                        file_path,
                        resp.content_type,
                        resp.headers,
                        etag=etag,
                        head_only=(method == "HEAD"),
                    )
                else:
                    self._send_bytes(
                        resp.status,
                        resp.body,
                        resp.content_type,
                        resp.headers,
                        head_only=(method == "HEAD"),
                        etag=etag,
                    )
                return
            if method in ("GET", "HEAD"):
                self._serve_static(self.path, head_only=(method == "HEAD"))
                return
            self._send_bytes(405, b"Method Not Allowed", "text/plain; charset=utf-8")
        finally:
            # SQLite connections are thread-local and the fixed worker pool reuses
            # threads across requests, so keep them open for the worker lifetime.
            pass

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")


class ReaderHubServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    block_on_close = False
    timeout = 30
    max_workers = 32

    def __init__(self, server_address: tuple[str, int], handler_cls: type[BaseHTTPRequestHandler]):
        super().__init__(server_address, handler_cls)
        self._active_lock = threading.Lock()
        self._active_requests: set[object] = set()
        self._executor = ThreadPoolExecutor(
            max_workers=self.max_workers,
            thread_name_prefix="reader-http",
        )

    def process_request(self, request: object, client_address: tuple[str, int]) -> None:
        with self._active_lock:
            self._active_requests.add(request)
        try:
            self._executor.submit(self._process_request_thread, request, client_address)
        except RuntimeError:
            with self._active_lock:
                self._active_requests.discard(request)
            self.shutdown_request(request)

    def _process_request_thread(self, request: object, client_address: tuple[str, int]) -> None:
        try:
            self.finish_request(request, client_address)
        except Exception:
            logger.exception("Unhandled HTTP worker error for %s", client_address)
        finally:
            with self._active_lock:
                self._active_requests.discard(request)
            self.shutdown_request(request)

    def server_close(self) -> None:
        try:
            super().server_close()
        finally:
            # Wake worker threads blocked reading the next keep-alive request so
            # executor shutdown does not wait for their socket timeouts.
            with self._active_lock:
                active = list(self._active_requests)
            for request in active:
                try:
                    request.shutdown(2)  # socket.SHUT_RDWR
                except Exception:
                    pass
            executor = getattr(self, "_executor", None)
            if executor is not None:
                executor.shutdown(wait=True, cancel_futures=True)


def main() -> None:
    db.init_db()
    scheduler.start()

    def _reconcile_suwayomi() -> None:
        try:
            suwayomi_manager.reconcile_with_settings(db.get_settings())
        except Exception:
            logger.warning("Suwayomi 后台启动/同步失败", exc_info=True)

    threading.Thread(
        target=_reconcile_suwayomi,
        daemon=True,
        name="rdhub-suwayomi-reconcile",
    ).start()

    server = ReaderHubServer((config.HOST, config.PORT), ReaderHubHandler)
    shutdown_called = threading.Event()

    def _graceful(signum: int, _frame: object) -> None:
        if shutdown_called.is_set():
            return
        shutdown_called.set()
        print(f"[{APP_NAME}] Received signal {signum}, shutting down cleanly...", flush=True)
        scheduler.stop()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _graceful)
    signal.signal(signal.SIGINT, _graceful)

    print(f"[{APP_NAME} v{APP_VERSION}] Listening on http://{config.HOST}:{config.PORT}", flush=True)
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        scheduler.stop()
        try:
            suwayomi_manager.stop_managed()
        except Exception:
            logger.warning("停止 Suwayomi 托管进程失败", exc_info=True)
        server.server_close()
    sys.exit(0)


if __name__ == "__main__":
    main()
