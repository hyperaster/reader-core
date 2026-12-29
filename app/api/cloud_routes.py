from __future__ import annotations
import concurrent.futures, json, mimetypes, re, time
from pathlib import Path
from typing import Any
from urllib.parse import quote
from .. import config, db
from ..library import scanner
from ..sources import registry

_SEARCH_TIMEOUT = 8.0

def _as_int(value: Any) -> int:
    try: return int(value or 0)
    except (TypeError, ValueError): return 0

def _parse_json(body: bytes) -> dict[str, Any]:
    if not body: return {}
    try:
        data = json.loads(body.decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception as exc: raise ValueError(f"JSON 格式错误: {exc}") from exc

def _library_roots() -> list[Path]:
    try: configured = scanner.resolve_library_roots(db.get_settings())
    except Exception: configured = []
    roots: list[Path] = []
    for item in configured:
        raw = str(item.get("path") or "").strip()
        if raw:
            try: roots.append(Path(raw).expanduser().resolve())
            except (OSError, RuntimeError): continue
    try:
        fallback = Path(config.LIBRARY_DIR).expanduser().resolve()
        if fallback not in roots: roots.append(fallback)
    except (OSError, RuntimeError): pass
    return roots

def _content_disposition(filename: str) -> str:
    clean = "".join(ch for ch in filename if ch not in '\r\n"\\')
    ascii_name = "".join(ch if 32 <= ord(ch) < 127 else "_" for ch in clean) or "download"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(clean, safe='')}"

def _search_source(source_id: str, source_name: str, query: str) -> dict[str, Any]:
    try:
        adapter = registry.build_adapter(source_id)
        raw_items = list(adapter.search(query, page=1) or [])
        items = registry.attach_signed_covers(source_id, raw_items, adapter.base_url)
        for item in items:
            if isinstance(item, dict):
                item.setdefault("source_id", source_id)
                item.setdefault("source_name", source_name)
        return {"source_id": source_id, "source_name": source_name, "ok": True, "items": items, "error": ""}
    except Exception as exc:
        return {"source_id": source_id, "source_name": source_name, "ok": False, "items": [], "error": str(exc)}

def handle_cloud_and_download(
    method: str, path: str, qs: dict[str, list[str]],
    req_headers: dict[str, str], body: bytes, user: dict,
) -> "ApiResponse | None":
    from .router import ApiResponse, bin_resp, err_resp, json_resp
    uid = int(user["id"])
    if method == "GET" and path == "/api/cloud/progress":
        sql, params = "SELECT * FROM cloud_progress WHERE user_id = ?", [uid]
        for key in ("source_id", "remote_id"):
            value = (qs.get(key) or [""])[0].strip()
            if value:
                sql += f" AND {key} = ?"
                params.append(value)
        rows = db.get_conn().execute(sql + " ORDER BY updated_at DESC LIMIT 200", params).fetchall()
        return json_resp({"items": [dict(row) for row in rows]})
    if method == "PUT" and path == "/api/cloud/progress":
        try: data = _parse_json(body)
        except ValueError as exc: return err_resp(str(exc), 400)
        source_id = str(data.get("source_id") or "").strip()
        remote_id = str(data.get("remote_id") or "").strip()
        if not source_id or not remote_id:
            return err_resp("source_id 和 remote_id 不能为空", 400)
        values = (
            uid, source_id, remote_id, str(data.get("title") or ""), str(data.get("cover_url") or ""),
            str(data.get("chapter_id") or ""), _as_int(data.get("chapter_index")),
            str(data.get("chapter_title") or ""), _as_int(data.get("page_index")),
            _as_int(data.get("total_pages")), _as_int(data.get("updated_at")) or int(time.time()),
        )
        with db.write_tx() as conn:
            conn.execute(
                "INSERT INTO cloud_progress(user_id, source_id, remote_id, title, cover_url, chapter_id, "
                "chapter_index, chapter_title, page_index, total_pages, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(user_id, source_id, remote_id) DO UPDATE SET title=excluded.title, "
                "cover_url=excluded.cover_url, chapter_id=excluded.chapter_id, chapter_index=excluded.chapter_index, "
                "chapter_title=excluded.chapter_title, page_index=excluded.page_index, "
                "total_pages=excluded.total_pages, updated_at=excluded.updated_at", values,
            )
        row = db.get_conn().execute(
            "SELECT * FROM cloud_progress WHERE user_id = ? AND source_id = ? AND remote_id = ?",
            (uid, source_id, remote_id),
        ).fetchone()
        return json_resp({"ok": True, "item": dict(row) if row else {}})
    if method == "GET" and path == "/api/sources/search-all":
        query = (qs.get("q") or [""])[0].strip()
        if not query: return json_resp({"query": "", "results": []})
        rows = db.get_conn().execute(
            "SELECT id, name FROM sources WHERE enabled = 1 ORDER BY created_at DESC, id ASC"
        ).fetchall()
        sources = [(str(row["id"]), str(row["name"] or row["id"])) for row in rows]
        results: list[dict[str, Any]] = []
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=min(6, len(sources) or 1))
        try:
            futures = {executor.submit(_search_source, sid, name, query): (sid, name) for sid, name in sources}
            done, pending = concurrent.futures.wait(futures, timeout=_SEARCH_TIMEOUT)
            for future in done:
                try: results.append(future.result())
                except Exception as exc:
                    sid, name = futures[future]
                    results.append({"source_id": sid, "source_name": name, "ok": False, "items": [], "error": str(exc)})
            for future in pending:
                future.cancel(); sid, name = futures[future]
                results.append({"source_id": sid, "source_name": name, "ok": False, "items": [], "error": "请求超时"})
        finally: executor.shutdown(wait=False, cancel_futures=True)
        order = {sid: index for index, (sid, _name) in enumerate(sources)}
        results.sort(key=lambda item: order.get(item["source_id"], 0))
        return json_resp({"query": query, "results": results})
    match = re.fullmatch(r"/api/library/books/(\d+)/download", path)
    if not match or method != "GET": return None
    book_id = int(match.group(1)); conn = db.get_conn()
    book = conn.execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
    if not book: return err_resp("图书不存在", 404)
    chapter_id = (qs.get("chapter_id") or [""])[0].strip()
    if chapter_id:
        chapter = conn.execute("SELECT * FROM chapters WHERE id = ? AND book_id = ?", (chapter_id, book_id)).fetchone()
        if not chapter: return err_resp("章节不存在", 404)
    else:
        chapter = conn.execute("SELECT * FROM chapters WHERE book_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1", (book_id,)).fetchone()
    fmt = str((chapter["format"] if chapter else book["format"]) or "").strip().lower()
    raw_path = str((chapter["file_path"] if chapter else book["root_path"]) or "")
    if not raw_path: return err_resp("文件不存在", 404)
    try:
        fpath = Path(raw_path).expanduser().resolve(strict=False)
        in_library = any(fpath == root or fpath.is_relative_to(root) for root in _library_roots())
    except (OSError, RuntimeError, ValueError): return err_resp("文件路径非法", 403)
    if fpath.is_dir() or fmt in ("dir", "directory", "folder"):
        return err_resp("文件夹漫画暂不支持直接单文件下载", 400)
    if not in_library: return err_resp("禁止访问书库目录之外的文件", 403)
    try: st = fpath.stat()
    except (FileNotFoundError, NotADirectoryError): return err_resp("文件不存在", 404)
    except OSError: return err_resp("文件不存在", 404)
    if not fpath.is_file():
        return err_resp("文件夹漫画暂不支持直接单文件下载", 400)
    mime = mimetypes.guess_type(fpath.name)[0] or "application/octet-stream"
    etag = f'"{st.st_mtime_ns}-{st.st_size}"'
    return bin_resp(b"", mime, cache_max_age=3600, etag=etag, file_path=str(fpath), headers={"Content-Disposition": _content_disposition(fpath.name)})
