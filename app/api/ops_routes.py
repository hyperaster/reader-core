from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import shutil
import sqlite3
import time
from pathlib import Path
from typing import Any

from PIL import Image, UnidentifiedImageError

from .. import config, db
from ..core import thumb_cache

_MAX_COVER_BYTES = 10 * 1024 * 1024
_MAX_COVER_SIDE = 900


def _json_body(body: bytes) -> dict[str, Any]:
    if not body:
        return {}
    try:
        data = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise ValueError(f"JSON 格式错误: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("JSON 对象格式错误")
    return data


def _int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return default


def _resolve_book(conn: sqlite3.Connection, row: dict[str, Any]) -> int | None:
    root_path = str(row.get("root_path") or "").strip()
    if root_path:
        hit = conn.execute("SELECT id FROM books WHERE root_path = ?", (root_path,)).fetchone()
        if hit:
            return int(hit["id"])
    book_id = row.get("book_id")
    if book_id is None:
        return None
    bid = _int(book_id)
    if bid <= 0:
        return None
    hit = conn.execute("SELECT id FROM books WHERE id = ?", (bid,)).fetchone()
    return int(hit["id"]) if hit else None


def _export_user(uid: int) -> dict[str, Any]:
    conn = db.get_conn()
    shelves = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM shelves WHERE user_id = ? ORDER BY sort_order ASC, id ASC", (uid,)
        ).fetchall()
    ]
    shelf_items: list[dict[str, Any]] = []
    for r in conn.execute(
        "SELECT si.*, b.root_path AS book_root_path, b.title AS book_title "
        "FROM shelf_items si LEFT JOIN books b ON b.id = si.book_id "
        "WHERE si.user_id = ? ORDER BY si.added_at ASC, si.id ASC",
        (uid,),
    ).fetchall():
        item = dict(r)
        item["root_path"] = item.pop("book_root_path", None) or ""
        book_title = item.pop("book_title", None)
        if book_title:
            item["title"] = book_title
        shelf_items.append(item)

    user_progress = [
        dict(r)
        for r in conn.execute(
            "SELECT p.*, b.root_path AS root_path, b.title AS title "
            "FROM user_progress p LEFT JOIN books b ON b.id = p.book_id "
            "WHERE p.user_id = ? ORDER BY p.updated_at DESC",
            (uid,),
        ).fetchall()
    ]
    cloud_progress = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM cloud_progress WHERE user_id = ? ORDER BY updated_at DESC", (uid,)
        ).fetchall()
    ]
    user_bookmarks = [
        dict(r)
        for r in conn.execute(
            "SELECT m.*, b.root_path AS root_path, b.title AS title "
            "FROM user_bookmarks m LEFT JOIN books b ON b.id = m.book_id "
            "WHERE m.user_id = ? ORDER BY m.created_at DESC",
            (uid,),
        ).fetchall()
    ]
    return {
        "version": 1,
        "exported_at": int(time.time()),
        "shelves": shelves,
        "shelf_items": shelf_items,
        "user_progress": user_progress,
        "cloud_progress": cloud_progress,
        "user_bookmarks": user_bookmarks,
    }


def _import_user(uid: int, body: bytes) -> dict[str, int]:
    data = _json_body(body)
    shelves_in = data.get("shelves") or []
    items_in = data.get("shelf_items") or data.get("items") or []
    progress_in = data.get("user_progress") or data.get("progress") or []
    cloud_in = data.get("cloud_progress") or []
    bookmarks_in = data.get("user_bookmarks") or data.get("bookmarks") or []
    imported = {"shelves": 0, "shelf_items": 0, "progress": 0, "cloud_progress": 0, "bookmarks": 0}

    def rows(value: Any) -> list[dict[str, Any]]:
        return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []

    now = int(time.time())
    with db.write_tx() as conn:
        default_shelf = db.ensure_default_shelf(uid)
        shelf_map: dict[int, int] = {}
        for row in rows(shelves_in):
            name = str(row.get("name") or "").strip()[:40]
            if not name:
                continue
            old_id = _int(row.get("id"))
            existing = conn.execute(
                "SELECT id FROM shelves WHERE user_id = ? AND name = ?", (uid, name)
            ).fetchone()
            if existing:
                if old_id:
                    shelf_map[old_id] = int(existing["id"])
                continue
            cur = conn.execute(
                "INSERT INTO shelves (user_id, name, sort_order, created_at) VALUES (?, ?, ?, ?)",
                (uid, name, _int(row.get("sort_order")), _int(row.get("created_at")) or now),
            )
            local_id = int(cur.lastrowid)
            if old_id:
                shelf_map[old_id] = local_id
            imported["shelves"] += 1

        def shelf_id_for(row: dict[str, Any]) -> int:
            sid = _int(row.get("shelf_id"))
            if sid in shelf_map:
                return shelf_map[sid]
            if sid > 0:
                own = conn.execute(
                    "SELECT id FROM shelves WHERE id = ? AND user_id = ?", (sid, uid)
                ).fetchone()
                if own:
                    return int(own["id"])
            return default_shelf

        for row in rows(items_in):
            item_type = str(row.get("item_type") or "local").strip().lower()
            book_id: int | None = None
            csid = str(row.get("cloud_source_id") or "").strip()
            crid = str(row.get("cloud_remote_id") or "").strip()
            if item_type == "local":
                book_id = _resolve_book(conn, row)
                if book_id is None:
                    continue
                dup = conn.execute(
                    "SELECT 1 FROM shelf_items WHERE user_id = ? AND item_type = 'local' AND book_id = ?",
                    (uid, book_id),
                ).fetchone()
            else:
                item_type = "cloud"
                if not csid or not crid:
                    continue
                dup = conn.execute(
                    "SELECT 1 FROM shelf_items WHERE user_id = ? AND item_type = 'cloud' "
                    "AND cloud_source_id = ? AND cloud_remote_id = ?",
                    (uid, csid, crid),
                ).fetchone()
            if dup:
                continue
            conn.execute(
                "INSERT INTO shelf_items (shelf_id, user_id, item_type, book_id, cloud_source_id, "
                "cloud_remote_id, title, author, cover_url, track_updates, latest_chapter, "
                "known_chapter_count, unread_count, last_checked_at, added_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    shelf_id_for(row),
                    uid,
                    item_type,
                    book_id,
                    csid,
                    crid,
                    str(row.get("title") or "")[:200],
                    str(row.get("author") or "")[:200],
                    str(row.get("cover_url") or ""),
                    1 if row.get("track_updates") else 0,
                    str(row.get("latest_chapter") or "")[:200],
                    max(0, _int(row.get("known_chapter_count"))),
                    max(0, _int(row.get("unread_count"))),
                    _int(row.get("last_checked_at")),
                    _int(row.get("added_at")) or now,
                ),
            )
            imported["shelf_items"] += 1

        for row in rows(progress_in):
            book_id = _resolve_book(conn, row)
            if book_id is None:
                continue
            incoming_ts = _int(row.get("updated_at"))
            existing = conn.execute(
                "SELECT updated_at FROM user_progress WHERE user_id = ? AND book_id = ?",
                (uid, book_id),
            ).fetchone()
            if existing and incoming_ts <= _int(existing["updated_at"]):
                continue
            vals = (
                _int(row.get("chapter_id")),
                max(0, _int(row.get("chapter_index"))),
                str(row.get("chapter_title") or "")[:200],
                max(0, _int(row.get("page_index"))),
                max(0, _int(row.get("total_pages"))),
                max(0.0, min(100.0, float(row.get("scroll_pct") or 0.0))),
                str(row.get("status") or "reading") if str(row.get("status") or "") in ("reading", "completed") else "reading",
                incoming_ts,
            )
            if existing:
                conn.execute(
                    "UPDATE user_progress SET chapter_id = ?, chapter_index = ?, chapter_title = ?, "
                    "page_index = ?, total_pages = ?, scroll_pct = ?, status = ?, updated_at = ? "
                    "WHERE user_id = ? AND book_id = ?",
                    (*vals, uid, book_id),
                )
            else:
                conn.execute(
                    "INSERT INTO user_progress (chapter_id, chapter_index, chapter_title, page_index, "
                    "total_pages, scroll_pct, status, updated_at, user_id, book_id) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (*vals, uid, book_id),
                )
            imported["progress"] += 1

        for row in rows(cloud_in):
            source_id = str(row.get("source_id") or "").strip()
            remote_id = str(row.get("remote_id") or "").strip()
            if not source_id or not remote_id:
                continue
            incoming_ts = _int(row.get("updated_at"))
            existing = conn.execute(
                "SELECT updated_at FROM cloud_progress WHERE user_id = ? AND source_id = ? AND remote_id = ?",
                (uid, source_id, remote_id),
            ).fetchone()
            if existing and incoming_ts <= _int(existing["updated_at"]):
                continue
            vals = (
                str(row.get("title") or ""),
                str(row.get("cover_url") or ""),
                str(row.get("chapter_id") or ""),
                _int(row.get("chapter_index")),
                str(row.get("chapter_title") or ""),
                max(0, _int(row.get("page_index"))),
                max(0, _int(row.get("total_pages"))),
                incoming_ts,
            )
            if existing:
                conn.execute(
                    "UPDATE cloud_progress SET title = ?, cover_url = ?, chapter_id = ?, chapter_index = ?, "
                    "chapter_title = ?, page_index = ?, total_pages = ?, updated_at = ? "
                    "WHERE user_id = ? AND source_id = ? AND remote_id = ?",
                    (*vals, uid, source_id, remote_id),
                )
            else:
                conn.execute(
                    "INSERT INTO cloud_progress (title, cover_url, chapter_id, chapter_index, chapter_title, "
                    "page_index, total_pages, updated_at, user_id, source_id, remote_id) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (*vals, uid, source_id, remote_id),
                )
            imported["cloud_progress"] += 1

        for row in rows(bookmarks_in):
            book_id = _resolve_book(conn, row)
            if book_id is None:
                continue
            vals = (
                _int(row.get("chapter_id")),
                max(0, _int(row.get("chapter_index"))),
                str(row.get("chapter_title") or "")[:200],
                max(0, _int(row.get("page_index"))),
                _int(row.get("paragraph_index"), -1),
                max(0.0, min(100.0, float(row.get("scroll_pct") or 0.0))),
                str(row.get("label") or "")[:120],
                _int(row.get("created_at")) or now,
            )
            dup = conn.execute(
                "SELECT 1 FROM user_bookmarks WHERE user_id = ? AND book_id = ? AND chapter_id = ? "
                "AND chapter_index = ? AND chapter_title = ? AND page_index = ? AND paragraph_index = ? "
                "AND scroll_pct = ? AND label = ? AND created_at = ?",
                (uid, book_id, *vals),
            ).fetchone()
            if dup:
                continue
            conn.execute(
                "INSERT INTO user_bookmarks (user_id, book_id, chapter_id, chapter_index, chapter_title, "
                "page_index, paragraph_index, scroll_pct, label, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (uid, book_id, *vals),
            )
            imported["bookmarks"] += 1

    return imported


def _diagnostics() -> dict[str, Any]:
    tools = {
        "7z": bool(shutil.which("7zz") or shutil.which("7z")),
        "bsdtar": bool(shutil.which("bsdtar")),
        "pypdfium2": False,
        "avif_supported": bool(getattr(thumb_cache, "_AVIF_SUPPORTED", False)),
        "fts_enabled": False,
    }
    suwayomi_manager = None
    try:
        from ..suwayomi import manager as suwayomi_manager
        tools["java21"] = bool(suwayomi_manager.find_java_21()[0])
        tools["suwayomi"] = str(
            suwayomi_manager.get_status().get("state") or "disabled"
        )
    except Exception:
        tools["java21"] = False
        tools["suwayomi"] = "disabled"
    try:
        tools["pypdfium2"] = importlib.util.find_spec("pypdfium2") is not None
    except Exception:
        tools["pypdfium2"] = False
    try:
        tools["fts_enabled"] = bool(db.fts_enabled())
    except Exception:
        tools["fts_enabled"] = False

    usage = shutil.disk_usage(config.DATA_DIR)
    total_mb = round(usage.total / (1024 * 1024), 1)
    free_mb = round(usage.free / (1024 * 1024), 1)
    used_pct = round((usage.used / usage.total) * 100, 1) if usage.total > 0 else 0.0
    disk = {"total_mb": total_mb, "free_mb": free_mb, "used_pct": used_pct}

    settings = db.get_settings()
    raw_roots = settings.get("library_roots") or []
    if not isinstance(raw_roots, list):
        raw_roots = []
    roots: list[dict[str, Any]] = []
    for item in raw_roots:
        path_str = item.get("path") if isinstance(item, dict) else item
        path_str = str(path_str or "").strip()
        if not path_str:
            continue
        p = Path(path_str).expanduser()
        exists = p.exists()
        roots.append(
            {"path": path_str, "exists": exists, "readable": exists and os.access(p, os.R_OK)}
        )

    conn = db.get_conn()
    counts = {}
    for table in ("books", "chapters", "users"):
        row = conn.execute(f"SELECT COUNT(1) AS c FROM {table}").fetchone()
        counts[table] = int(row["c"]) if row else 0
    suwayomi_sources = 0
    try:
        if suwayomi_manager is not None and str(
            suwayomi_manager.get_status().get("state") or ""
        ) == "running":
            from ..suwayomi import client as suwayomi_client
            listed = suwayomi_client.list_sources()
            if isinstance(listed, list):
                suwayomi_sources = len(listed)
    except Exception:
        suwayomi_sources = 0
    counts["sources"] = suwayomi_sources
    cache_stats = thumb_cache.get_cache_stats()
    cache = {
        "thumbs_mb": round(int(cache_stats.get("thumb_bytes") or 0) / (1024 * 1024), 2),
        "extract_mb": round(int(cache_stats.get("extracted_bytes") or 0) / (1024 * 1024), 2),
    }
    return {"tools": tools, "disk": disk, "roots": roots, "counts": counts, "cache": cache}


def handle_ops_routes(
    method: str,
    path: str,
    qs: dict[str, list[str]],
    req_headers: dict[str, str],
    body: bytes,
    user: dict,
) -> ApiResponse | None:
    from .router import ApiResponse, err_resp, json_resp

    del qs, req_headers
    route = path.rstrip("/") or "/"

    if method == "GET" and route == "/api/auth/export":
        if not isinstance(user, dict) or not user.get("id"):
            return err_resp("未登录或会话已过期", 401)
        return json_resp(_export_user(int(user["id"])))

    if method == "POST" and route == "/api/auth/import":
        if not isinstance(user, dict) or not user.get("id"):
            return err_resp("未登录或会话已过期", 401)
        try:
            imported = _import_user(int(user["id"]), body)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        return json_resp({"ok": True, "imported": imported})

    admin_route = route in (
        "/api/admin/diagnostics",
        "/api/admin/scrape/reset",
    )
    cover_match = re.fullmatch(r"/api/admin/books/(\d+)/cover", route)
    if not admin_route and not cover_match:
        return None
    if not isinstance(user, dict) or not user.get("is_admin"):
        return err_resp("仅管理员可执行此操作", 403)

    if method == "GET" and route == "/api/admin/diagnostics":
        return json_resp(_diagnostics())

    if method == "POST" and route == "/api/admin/scrape/reset":
        try:
            data = _json_body(body)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        book_id_raw = data.get("book_id")
        with db.write_tx() as conn:
            if book_id_raw is not None and str(book_id_raw).strip() != "":
                try:
                    book_id = int(book_id_raw)
                except (TypeError, ValueError, OverflowError):
                    return err_resp("book_id 必须为整数", 400)
                cur = conn.execute("UPDATE books SET scraped_at = 0 WHERE id = ?", (book_id,))
            else:
                cur = conn.execute("UPDATE books SET scraped_at = 0")
        return json_resp({"ok": True, "reset": cur.rowcount})

    if cover_match and method == "POST":
        book_id = int(cover_match.group(1))
        if not body:
            return err_resp("封面图片不能为空", 400)
        if len(body) > _MAX_COVER_BYTES:
            return err_resp("封面图片不能超过 10 MB", 413)
        row = db.get_conn().execute(
            "SELECT cover_hash, root_path FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if not row:
            return err_resp("图书不存在", 404)
        try:
            with Image.open(io.BytesIO(body)) as im:
                im.load()
                if im.mode not in ("RGB", "RGBA"):
                    im = im.convert("RGB")
                w, h = im.size
                longest = max(w, h)
                if longest > _MAX_COVER_SIDE:
                    scale = _MAX_COVER_SIDE / float(longest)
                    im = im.resize(
                        (max(1, round(w * scale)), max(1, round(h * scale))),
                        Image.Resampling.LANCZOS,
                    )
                dst = config.DATA_DIR / "custom_covers" / f"book_{book_id}.webp"
                dst.parent.mkdir(parents=True, exist_ok=True)
                tmp_dst = dst.with_suffix(".webp.tmp")
                im.save(tmp_dst, format="WEBP", quality=85)
                os.replace(tmp_dst, dst)
        except (UnidentifiedImageError, OSError, ValueError) as exc:
            return err_resp(f"无法解析封面图片: {exc}", 400)
        now = int(time.time())
        old_key = str(row["cover_hash"] or "") or thumb_cache.make_key(f"book:{row['root_path']}")
        try:
            thumb_cache.thumb_path_for(old_key).unlink(missing_ok=True)
        except OSError:
            pass
        new_hash = thumb_cache.make_key(f"custom:{book_id}:{now}")
        with db.write_tx() as conn:
            conn.execute(
                "UPDATE books SET cover_path = ?, cover_hash = ?, updated_at = ? WHERE id = ?",
                (str(dst), new_hash, now, book_id),
            )
        return json_resp({"ok": True})

    if cover_match and method == "DELETE":
        book_id = int(cover_match.group(1))
        row = db.get_conn().execute(
            "SELECT id, cover_hash, updated_at FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if not row:
            return err_resp("图书不存在", 404)
        dst = config.DATA_DIR / "custom_covers" / f"book_{book_id}.webp"
        try:
            dst.unlink(missing_ok=True)
            old_key = str(row["cover_hash"] or "")
            if old_key:
                thumb_cache.thumb_path_for(old_key).unlink(missing_ok=True)
        except OSError as exc:
            return err_resp(f"无法删除自定义封面: {exc}", 500)
        now = max(int(time.time()), int(row["updated_at"] or 0) + 1)
        with db.write_tx() as conn:
            conn.execute(
                "UPDATE books SET cover_path = '', cover_hash = '', updated_at = ? WHERE id = ?",
                (now, book_id),
            )
        return json_resp({"ok": True})

    return None
