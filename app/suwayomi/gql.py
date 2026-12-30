from __future__ import annotations
import base64, json, re, time, urllib.error, urllib.request, uuid
from typing import Any
from urllib.parse import quote, unquote, urlparse
from .. import db
from . import manager
from . import normalize_http_url

_LIMIT = 30 * 1024 * 1024

class SuwayomiError(RuntimeError):
    def __init__(self, message: str, status_code: int = 502, upstream_status: int | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.upstream_status = upstream_status

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def _direct_opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

def is_missing_graphql_feature(exc: BaseException) -> bool:
    if not isinstance(exc, SuwayomiError):
        return False
    if exc.upstream_status in (404, 405, 501):
        return True
    msg = str(exc).lower()
    return bool(
        "fieldundefined" in msg
        or "unknown field" in msg
        or "cannot query field" in msg
        or re.search(r"field ['\"][^'\"]+['\"].*(?:is )?undefined", msg)
    )

def _endpoint(override: tuple[str, dict[str, str]] | None = None):
    try:
        base_url, headers = override or manager.get_active_endpoint()
    except RuntimeError as exc:
        raise SuwayomiError(f"Suwayomi 内核未就绪: {exc}", status_code=503) from exc
    try:
        base_url = normalize_http_url(str(base_url or ""), label="Suwayomi 地址", allow_query=False)
    except ValueError as exc:
        raise SuwayomiError(str(exc), status_code=503) from exc
    return base_url.rstrip("/"), dict(headers or {})

def _post(url: str, body: bytes, headers: dict[str, str], timeout: float) -> bytes:
    try:
        req = urllib.request.Request(url, data=body, headers=headers)
        with _direct_opener().open(req, timeout=timeout) as resp:
            raw = resp.read(_LIMIT + 1)
            if len(raw) > _LIMIT:
                raise SuwayomiError("Suwayomi 响应超过 30MB 限制")
            return raw
    except urllib.error.HTTPError as exc:
        try: detail = exc.read(4096).decode("utf-8", "replace").strip()[:500]
        except Exception: detail = ""
        raise SuwayomiError(f"Suwayomi HTTP {exc.code}: {detail or exc.reason}", upstream_status=exc.code) from exc
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        raise SuwayomiError(f"Suwayomi 请求失败: {exc}") from exc

def _decode(raw: bytes) -> dict[str, Any]:
    try: payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SuwayomiError(f"Suwayomi 返回非 JSON 响应: {exc}") from exc
    if not isinstance(payload, dict): raise SuwayomiError("Suwayomi 返回格式错误")
    errors = payload.get("errors")
    if errors:
        message = "; ".join(str(e.get("message") or e) if isinstance(e, dict) else str(e) for e in errors) if isinstance(errors, list) else str(errors)
        raise SuwayomiError(f"GraphQL 错误: {message or 'unknown error'}")
    data = payload.get("data") or {}
    return data if isinstance(data, dict) else {}

def graphql(query: str, variables: dict[str, Any] | None = None, timeout: float = 30.0, endpoint_override: tuple[str, dict[str, str]] | None = None) -> dict[str, Any]:
    base_url, auth = _endpoint(endpoint_override)
    body = json.dumps({"query": query, "variables": variables or {}}, ensure_ascii=False).encode("utf-8")
    headers = {**auth, "Content-Type": "application/json", "Accept": "application/json"}
    return _decode(_post(f"{base_url}/api/graphql", body, headers, timeout))

def _multipart(parts: list[tuple[str, str | bytes, str, str]], boundary: str) -> bytes:
    out: list[bytes] = []
    for name, value, filename, content_type in parts:
        disposition = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            safe = filename.replace("\\", "_").replace("/", "_").replace('"', "_").replace("\r", "").replace("\n", "")
            disposition += f'; filename="{safe}"'
        out.append(f"--{boundary}\r\n{disposition}\r\n".encode("utf-8"))
        if content_type: out.append(f"Content-Type: {content_type}\r\n".encode("utf-8"))
        out.extend((b"\r\n", value.encode("utf-8") if isinstance(value, str) else value, b"\r\n"))
    out.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(out)

def graphql_multipart(query: str, variables: dict[str, Any], file_var_path: str, filename: str, content: bytes, content_type: str = "application/vnd.android.package-archive", timeout: float = 120.0) -> dict[str, Any]:
    base_url, auth = _endpoint()
    boundary = uuid.uuid4().hex
    operations = json.dumps({"query": query, "variables": variables or {}}, ensure_ascii=False)
    body = _multipart([("operations", operations, "", "application/json"), ("map", json.dumps({"0": [file_var_path]}), "", "application/json"), ("0", content, filename, content_type)], boundary)
    headers = {**auth, "Content-Type": f"multipart/form-data; boundary={boundary}", "Accept": "application/json"}
    return _decode(_post(f"{base_url}/api/graphql", body, headers, timeout))

def rest_upload_apk(filename: str, content: bytes, timeout: float = 120.0) -> None:
    base_url, auth = _endpoint()
    boundary = uuid.uuid4().hex
    body = _multipart([("file", content, filename, "application/vnd.android.package-archive")], boundary)
    headers = {**auth, "Content-Type": f"multipart/form-data; boundary={boundary}"}
    _post(f"{base_url}/api/v1/extension/install", body, headers, timeout)

def _validate_image_path(path: str) -> str:
    raw = str(path or "").strip()
    if len(raw) > 4096:
        raise ValueError("非法图片路径")
    decoded = raw
    for _ in range(3):
        next_value = unquote(decoded)
        if next_value == decoded:
            break
        decoded = next_value
    forbidden = ("..", "//", "://", "\\", "@", "\r", "\n")
    if (
        not raw.startswith("/api/")
        or not decoded.startswith("/api/")
        or any(t in raw or t in decoded for t in forbidden)
        or any(ord(ch) < 32 for ch in decoded)
    ):
        raise ValueError("非法图片路径")
    return raw

def _is_safe_image_path(path: str) -> bool:
    try:
        _validate_image_path(path)
        return True
    except ValueError:
        return False

def make_proxy_image_url(raw_path: str) -> str:
    if not raw_path: return ""
    if raw_path.startswith("/api/suwayomi/image"):
        return raw_path if _is_safe_image_path(raw_path) else ""
    if raw_path.startswith("/api/"):
        return f"/api/suwayomi/image?path={quote(raw_path, safe='')}" if _is_safe_image_path(raw_path) else ""
    if raw_path.startswith(("http://", "https://")):
        parsed = urlparse(raw_path)
        rel = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        if rel.startswith("/api/") and _is_safe_image_path(rel):
            return f"/api/suwayomi/image?path={quote(rel, safe='')}"
    return ""

def proxy_image(path: str, timeout: float = 30.0) -> tuple[bytes, str]:
    path = _validate_image_path(path)
    base_url, auth = _endpoint()
    try:
        req = urllib.request.Request(f"{base_url}{path}", headers=auth, method="GET")
        with _direct_opener().open(req, timeout=timeout) as resp:
            length = str(resp.headers.get("Content-Length") or "")
            if length.isdigit() and int(length) > _LIMIT: raise SuwayomiError("图片超过 30MB 限制")
            chunks, total = [], 0
            while chunk := resp.read(64 * 1024):
                total += len(chunk)
                if total > _LIMIT: raise SuwayomiError("图片超过 30MB 限制")
                chunks.append(chunk)
            return b"".join(chunks), resp.headers.get("Content-Type") or "application/octet-stream"
    except SuwayomiError: raise
    except urllib.error.HTTPError as exc:
        raise SuwayomiError(f"Suwayomi HTTP {exc.code}: {exc.reason}") from exc
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        raise SuwayomiError(f"图片代理请求失败: {exc}") from exc

def test_connection(override_url: str = "", override_user: str = "", override_pass: str = "") -> dict[str, Any]:
    started = time.monotonic()
    try:
        override = None
        if override_url.strip():
            base_url = normalize_http_url(override_url.strip(), label="Suwayomi 地址", allow_query=False)
            password = override_pass
            if password == "__KEEP__": password = str(db.get_settings().get("suwayomi_auth_pass") or "")
            token = base64.b64encode(f"{override_user}:{password}".encode()).decode("ascii")
            headers = {"Authorization": f"Basic {token}"} if (override_user or password) else {}
            override = (base_url.rstrip("/"), headers)
        about: dict[str, Any] = {}
        try:
            data = graphql("query { aboutServer { name version revision buildType } }", endpoint_override=override)
            if isinstance(data.get("aboutServer"), dict): about = data["aboutServer"]
        except SuwayomiError as exc:
            if not is_missing_graphql_feature(exc):
                raise
        if not about:
            data = graphql("query { settings { ip port } }", endpoint_override=override)
            about = data.get("settings") if isinstance(data.get("settings"), dict) else {}
        version = str(about.get("version") or "")
        return {"ok": True, "name": str(about.get("name") or ""), "version": version, "revision": str(about.get("revision") or ""), "latency_ms": int((time.monotonic() - started) * 1000), "message": f"连接成功 ({version})" if version else "连接成功"}
    except Exception as exc:
        return {"ok": False, "message": str(exc), "latency_ms": int((time.monotonic() - started) * 1000)}
