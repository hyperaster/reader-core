from __future__ import annotations
import json, mimetypes, re, time
from pathlib import Path
from typing import Any
from urllib.parse import quote
from .. import config, db
from ..library import scanner
from ..suwayomi import client as suwayomi_client

_CLOUD_PROGRESS_STATUSES = ("unread", "reading", "completed")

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

def handle_cloud_and_download(
    method: str, path: str, qs: dict[str, list[str]],
    req_headers: dict[str, str], body: bytes, user: dict,
) -> "ApiResponse | None":
    from .router import ApiResponse, bin_resp, err_resp, json_resp
    uid = int(user["id"])
    if method == "GET" and path == "/api/cloud/progress":
        where_sql, params = " FROM cloud_progress WHERE user_id = ?", [uid]
        for key in ("source_id", "remote_id"):
            value = (qs.get(key) or [""])[0].strip()
            if value:
                where_sql += f" AND {key} = ?"
                params.append(value)
        status = (qs.get("status") or [""])[0].strip().lower()
        if status:
            if status not in _CLOUD_PROGRESS_STATUSES:
                return err_resp("status 必须为 unread、reading 或 completed", 400)
            where_sql += " AND status = ?"
            params.append(status)
        limit_raw = (qs.get("limit") or [""])[0].strip()
        limit = _as_int(limit_raw) if limit_raw else 200
        limit = max(1, min(500, limit or 200))
        offset = max(0, _as_int((qs.get("offset") or [""])[0]))
        conn = db.get_conn()
        total_row = conn.execute("SELECT COUNT(1) AS c" + where_sql, params).fetchone()
        total = int(total_row["c"]) if total_row else 0
        rows = conn.execute(
            "SELECT *" + where_sql + " ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?",
            [*params, limit, offset],
        ).fetchall()
        items: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            raw_cov = str(item.get("cover_url") or "")
            if raw_cov.startswith("/api/") and not raw_cov.startswith("/api/suwayomi/image"):
                item["cover_url"] = suwayomi_client.make_proxy_image_url(raw_cov)
            items.append(item)
        counts = {"reading": 0, "completed": 0}
        count_rows = conn.execute(
            "SELECT status, COUNT(1) AS c FROM cloud_progress "
            "WHERE user_id = ? GROUP BY status",
            (uid,),
        ).fetchall()
        for row in count_rows:
            key = str(row["status"] or "")
            if key in counts:
                counts[key] = int(row["c"])
        return json_resp({"ok": True, "items": items, "total": total, "counts": counts})
    if method == "PUT" and path == "/api/cloud/progress":
        try: data = _parse_json(body)
        except ValueError as exc: return err_resp(str(exc), 400)
        source_id = str(data.get("source_id") or "").strip()
        remote_id = str(data.get("remote_id") or "").strip()
        if not source_id or not remote_id:
            return err_resp("source_id 和 remote_id 不能为空", 400)
        status = str(data.get("status") or "").strip().lower()
        if status not in _CLOUD_PROGRESS_STATUSES:
            status = "reading"
        values = (
            uid, source_id, remote_id, str(data.get("title") or ""), str(data.get("cover_url") or ""),
            str(data.get("chapter_id") or ""), _as_int(data.get("chapter_index")),
            str(data.get("chapter_title") or ""), _as_int(data.get("page_index")),
            _as_int(data.get("total_pages")), status, _as_int(data.get("updated_at")) or int(time.time()),
        )
        with db.write_tx() as conn:
            conn.execute(
                "INSERT INTO cloud_progress(user_id, source_id, remote_id, title, cover_url, chapter_id, "
                "chapter_index, chapter_title, page_index, total_pages, status, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(user_id, source_id, remote_id) DO UPDATE SET title=excluded.title, "
                "cover_url=excluded.cover_url, chapter_id=excluded.chapter_id, chapter_index=excluded.chapter_index, "
                "chapter_title=excluded.chapter_title, page_index=excluded.page_index, "
                "total_pages=excluded.total_pages, status=excluded.status, updated_at=excluded.updated_at", values,
            )
        row = db.get_conn().execute(
            "SELECT * FROM cloud_progress WHERE user_id = ? AND source_id = ? AND remote_id = ?",
            (uid, source_id, remote_id),
        ).fetchone()
        return json_resp({"ok": True, "item": dict(row) if row else {}})
    if method == "PUT" and path == "/api/cloud/progress/status":
        try: data = _parse_json(body)
        except ValueError as exc: return err_resp(str(exc), 400)
        source_id = str(data.get("source_id") or "").strip()
        remote_id = str(data.get("remote_id") or "").strip()
        status = str(data.get("status") or "").strip().lower()
        if not source_id or not remote_id:
            return err_resp("source_id 和 remote_id 不能为空", 400)
        if status not in _CLOUD_PROGRESS_STATUSES:
            return err_resp("status 必须为 unread、reading 或 completed", 400)
        title = str(data.get("title") or "").strip()
        cover_url = str(data.get("cover_url") or "").strip()
        now = int(time.time())
        with db.write_tx() as conn:
            existing = conn.execute(
                "SELECT * FROM cloud_progress WHERE user_id = ? AND source_id = ? AND remote_id = ?",
                (uid, source_id, remote_id),
            ).fetchone()
            if status == "unread":
                if existing:
                    conn.execute(
                        "UPDATE cloud_progress SET status = 'unread', updated_at = ? "
                        "WHERE user_id = ? AND source_id = ? AND remote_id = ?",
                        (now, uid, source_id, remote_id),
                    )
            elif existing:
                updates = ["status = ?", "updated_at = ?"]
                update_params: list[Any] = [status, now]
                if title:
                    updates.append("title = ?")
                    update_params.append(title)
                if cover_url:
                    updates.append("cover_url = ?")
                    update_params.append(cover_url)
                update_params.extend([uid, source_id, remote_id])
                conn.execute(
                    f"UPDATE cloud_progress SET {', '.join(updates)} "
                    "WHERE user_id = ? AND source_id = ? AND remote_id = ?",
                    update_params,
                )
            else:
                conn.execute(
                    "INSERT INTO cloud_progress (user_id, source_id, remote_id, title, cover_url, "
                    "chapter_index, page_index, total_pages, status, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?)",
                    (uid, source_id, remote_id, title, cover_url, status, now),
                )
            row = conn.execute(
                "SELECT * FROM cloud_progress WHERE user_id = ? AND source_id = ? AND remote_id = ?",
                (uid, source_id, remote_id),
            ).fetchone()
        return json_resp({"ok": True, "item": dict(row) if row else None})
    if method == "GET" and path == "/api/sources/search-all":
        query = (qs.get("q") or [""])[0].strip()
        if not query: return json_resp({"query": "", "results": []})
        if not db.get_settings().get("cloud_enabled"):
            return json_resp({"query": query, "results": []})
        lang = (qs.get("lang") or [""])[0].strip()
        try:
            results = suwayomi_client.search_all_sources(query, lang=lang)
        except suwayomi_client.SuwayomiError as exc:
            return err_resp(str(exc), exc.status_code)
        except Exception as exc:
            return err_resp(f"全源搜索失败: {exc}", 502)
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
    if not in_library: return err_resp("禁止访问书库目录之外的文件", 403)
    if fpath.is_dir() or fmt in ("dir", "directory", "folder"):
        return err_resp("文件夹漫画暂不支持直接单文件下载", 400)
    try: st = fpath.stat()
    except (FileNotFoundError, NotADirectoryError): return err_resp("文件不存在", 404)
    except OSError: return err_resp("文件不存在", 404)
    if not fpath.is_file():
        return err_resp("文件夹漫画暂不支持直接单文件下载", 400)
    mime = mimetypes.guess_type(fpath.name)[0] or "application/octet-stream"
    etag = f'"{st.st_mtime_ns}-{st.st_size}"'
    return bin_resp(b"", mime, cache_max_age=3600, etag=etag, file_path=str(fpath), headers={"Content-Disposition": _content_disposition(fpath.name)})
