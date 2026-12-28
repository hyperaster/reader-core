import json
import mimetypes
import os
import signal
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

from . import APP_NAME, APP_VERSION, config, db
from .api.router import handle_api
from .core import scheduler
from .sources import registry

mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")

_MAX_BODY_BYTES = 64 * 1024 * 1024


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
        if clen > _MAX_BODY_BYTES:
            return b"", 413
        if clen == 0:
            self._body_consumed = True
            return b"", 0
        raw = self.rfile.read(clen)
        self._body_consumed = True
        return raw, 0

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
        head_only: bool = False,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        if self._unread_body():
            self.send_header("Connection", "close")
            self.close_connection = True
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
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
        self._send_bytes(200, target.read_bytes(), mime, {"Cache-Control": cache}, head_only=head_only)

    def _dispatch(self, method: str) -> None:
        self._body_consumed = False
        try:
            if self.path.startswith("/api/") or self.path == "/api":
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                hdrs["x-remote-addr"] = self.client_address[0] if self.client_address else ""
                body = b""
                if method in ("POST", "PUT", "PATCH", "DELETE"):
                    body, err_code = self._read_body()
                    if err_code:
                        msg = "请求体超过 64 MB 上限" if err_code == 413 else "非法的 Content-Length 请求头"
                        raw = json.dumps({"ok": False, "error": msg}, ensure_ascii=False).encode("utf-8")
                        self._send_bytes(err_code, raw, "application/json; charset=utf-8")
                        return
                resp = handle_api(method, self.path, hdrs, body)
                self._send_bytes(resp.status, resp.body, resp.content_type, resp.headers, head_only=(method == "HEAD"))
                return
            if method in ("GET", "HEAD"):
                self._serve_static(self.path, head_only=(method == "HEAD"))
                return
            self._send_bytes(405, b"Method Not Allowed", "text/plain; charset=utf-8")
        finally:
            db.close_thread_conn()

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


def main() -> None:
    db.init_db()
    registry.reload_plugins_dir()
    scheduler.start()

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
        server.server_close()
    sys.exit(0)


if __name__ == "__main__":
    main()
