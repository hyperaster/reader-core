import base64
import json
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from .. import APP_NAME, APP_VERSION, auth, config, db
from ..core import http_client, notify, scheduler, thumb_cache
from ..library import archive_engine, ebook_engine, scanner
from ..sources import downloader, plugin_loader, registry, yaml_engine


class ApiResponse:
    def __init__(
        self,
        status: int = 200,
        body: bytes = b"{}",
        content_type: str = "application/json; charset=utf-8",
        headers: dict[str, str] | None = None,
    ):
        self.status = status
        self.body = body
        self.content_type = content_type
        self.headers = headers or {}


def json_resp(data: Any, status: int = 200, headers: dict[str, str] | None = None) -> ApiResponse:
    raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
    return ApiResponse(status=status, body=raw, content_type="application/json; charset=utf-8", headers=headers)


def bin_resp(data: bytes, content_type: str, cache_max_age: int = 3600) -> ApiResponse:
    hdrs = {"Cache-Control": f"private, max-age={cache_max_age}"} if cache_max_age > 0 else {"Cache-Control": "no-store"}
    return ApiResponse(status=200, body=data, content_type=content_type, headers=hdrs)


def err_resp(message: str, status: int = 400, extra: dict[str, Any] | None = None) -> ApiResponse:
    payload = {"ok": False, "error": message}
    if extra:
        payload.update(extra)
    return json_resp(payload, status=status)


def _parse_json(body: bytes) -> dict[str, Any]:
    if not body:
        return {}
    try:
        obj = json.loads(body.decode("utf-8"))
        return obj if isinstance(obj, dict) else {}
    except Exception as exc:
        raise ValueError(f"JSON 格式错误: {exc}") from exc


def _q1(qs: dict[str, list[str]], key: str, default: str = "") -> str:
    vals = qs.get(key)
    return vals[0] if vals else default


def _current_user(req_headers: dict[str, str]) -> dict[str, Any] | None:
    cookie = req_headers.get("cookie", "")
    tok = auth.parse_cookie_token(cookie)
    if not tok:
        authz = req_headers.get("authorization", "")
        if authz.lower().startswith("bearer "):
            tok = authz[7:].strip()
    return auth.verify_token(tok)


def _format_book_row(row: Any, progress: dict[str, Any] | None = None) -> dict[str, Any]:
    d = dict(row)
    try:
        d["tags"] = json.loads(d.pop("tags_json") or "[]")
    except Exception:
        d["tags"] = []
    d["manual_override"] = bool(d.get("manual_override"))
    d["is_multi_volume"] = bool(d.get("is_multi_volume"))
    d["cover_url"] = f"/api/library/cover/{d['id']}?v={int(d.get('updated_at') or 0)}"
    if progress:
        d["progress"] = progress
    return d


def handle_api(method: str, raw_path: str, req_headers: dict[str, str], body: bytes) -> ApiResponse:
    parsed = urlparse(raw_path)
    path = parsed.path.rstrip("/") or "/"
    qs = parse_qs(parsed.query, keep_blank_values=True)
    is_https = req_headers.get("x-forwarded-proto", "").lower() == "https"

    try:
        # 1. Public Health & Auth endpoints
        if method == "GET" and path == "/api/health":
            return json_resp({"ok": True, "name": APP_NAME, "version": APP_VERSION})

        if method == "GET" and path == "/api/auth/me":
            setup_required = not auth.has_any_user()
            user = _current_user(req_headers)
            if not user:
                return json_resp({"authenticated": False, "setup_required": setup_required, "version": APP_VERSION})
            return json_resp(
                {
                    "authenticated": True,
                    "setup_required": False,
                    "version": APP_VERSION,
                    "user": user,
                }
            )

        if method == "POST" and path == "/api/auth/setup":
            if auth.has_any_user():
                return err_resp("系统已初始化管理员，请直接登录", 409)
            data = _parse_json(body)
            user = auth.create_user(str(data.get("username") or ""), str(data.get("password") or ""), is_admin=True)
            tok = auth.issue_token(user)
            return json_resp(
                {"ok": True, "user": user},
                headers={"Set-Cookie": auth.make_set_cookie(tok, secure=is_https)},
            )

        if method == "POST" and path == "/api/auth/login":
            data = _parse_json(body)
            uname = str(data.get("username") or "").strip()
            pw = str(data.get("password") or "")
            raw_u = auth.get_user_by_username(uname)
            if not raw_u or not auth.verify_password(pw, raw_u["password_hash"]):
                return err_resp("账号或密码错误", 401)
            user = auth.get_user_by_id(int(raw_u["id"]))
            assert user is not None
            tok = auth.issue_token(user)
            return json_resp(
                {"ok": True, "user": user},
                headers={"Set-Cookie": auth.make_set_cookie(tok, secure=is_https)},
            )

        if method == "POST" and path == "/api/auth/logout":
            return json_resp({"ok": True}, headers={"Set-Cookie": auth.make_clear_cookie()})

        # All remaining /api/* require valid session
        user = _current_user(req_headers)
        if not user:
            return err_resp("未登录或会话已过期", 401, {"setup_required": not auth.has_any_user()})

        uid = int(user["id"])
        is_admin = bool(user["is_admin"])

        # Enforce strict RBAC on /api/admin/*
        if path.startswith("/api/admin") and not is_admin:
            return err_resp("仅管理员可执行此操作", 403)

        # 2. Current User Account & Preferences
        if method == "PUT" and path == "/api/auth/username":
            data = _parse_json(body)
            updated = auth.update_username(uid, str(data.get("username") or ""))
            return json_resp({"ok": True, "user": updated})

        if method == "PUT" and path == "/api/auth/password":
            data = _parse_json(body)
            updated, tok = auth.update_password(
                uid,
                str(data.get("current_password") or ""),
                str(data.get("new_password") or ""),
            )
            return json_resp(
                {"ok": True, "user": updated},
                headers={"Set-Cookie": auth.make_set_cookie(tok, secure=is_https)},
            )

        if method == "PUT" and path == "/api/auth/prefs":
            data = _parse_json(body)
            prefs = auth.update_user_prefs(uid, data)
            return json_resp({"ok": True, "prefs": prefs})

        # 3. Local Library Endpoints
        if method == "GET" and path == "/api/library/stats":
            conn = db.get_conn()
            total = conn.execute("SELECT COUNT(1) AS c, COALESCE(SUM(chapter_count),0) AS ch, COALESCE(SUM(size_bytes),0) AS sz FROM books").fetchone()
            manga_cnt = conn.execute("SELECT COUNT(1) AS c FROM books WHERE kind = 'manga'").fetchone()["c"]
            ebook_cnt = conn.execute("SELECT COUNT(1) AS c FROM books WHERE kind = 'ebook'").fetchone()["c"]
            reading_cnt = conn.execute(
                "SELECT COUNT(1) AS c FROM user_progress WHERE user_id = ? AND status = 'reading'", (uid,)
            ).fetchone()["c"]
            completed_cnt = conn.execute(
                "SELECT COUNT(1) AS c FROM user_progress WHERE user_id = ? AND status = 'completed'", (uid,)
            ).fetchone()["c"]
            shelf_cnt = conn.execute("SELECT COUNT(1) AS c FROM shelf_items WHERE user_id = ?", (uid,)).fetchone()["c"]
            unread_cloud = conn.execute(
                "SELECT COALESCE(SUM(unread_count),0) AS c FROM shelf_items WHERE user_id = ? AND item_type = 'cloud'", (uid,)
            ).fetchone()["c"]
            return json_resp(
                {
                    "ok": True,
                    "stats": {
                        "total_books": int(total["c"]),
                        "manga_count": int(manga_cnt),
                        "ebook_count": int(ebook_cnt),
                        "total_chapters": int(total["ch"]),
                        "total_size_bytes": int(total["sz"]),
                        "reading_count": int(reading_cnt),
                        "completed_count": int(completed_cnt),
                        "shelf_count": int(shelf_cnt),
                        "unread_cloud": int(unread_cloud),
                        "scan": scanner.get_scan_status(),
                    },
                }
            )

        if method == "GET" and path == "/api/library/facets":
            conn = db.get_conn()
            lib_f = _q1(qs, "library").strip()
            kind_f = _q1(qs, "kind").strip().lower()
            w = ["1=1"]
            p: list[Any] = []
            if lib_f:
                w.append("library_name = ?")
                p.append(lib_f)
            if kind_f in ("manga", "ebook"):
                w.append("kind = ?")
                p.append(kind_f)
            wsql = " AND ".join(w)

            libs = [
                {"name": r["library_name"], "count": int(r["c"])}
                for r in conn.execute(
                    "SELECT library_name, COUNT(1) AS c FROM books WHERE library_name != '' GROUP BY library_name ORDER BY c DESC, library_name ASC"
                ).fetchall()
            ]
            cats = [
                {"name": r["category"], "count": int(r["c"])}
                for r in conn.execute(
                    f"SELECT category, COUNT(1) AS c FROM books WHERE {wsql} AND category != '' GROUP BY category ORDER BY c DESC, category ASC",
                    p,
                ).fetchall()
            ]
            cols = [
                {"name": r["collection"], "count": int(r["c"])}
                for r in conn.execute(
                    f"SELECT collection, COUNT(1) AS c FROM books WHERE {wsql} AND collection != '' GROUP BY collection ORDER BY c DESC, collection ASC",
                    p,
                ).fetchall()
            ]
            langs = [
                {"name": r["lang"], "count": int(r["c"])}
                for r in conn.execute(
                    f"SELECT lang, COUNT(1) AS c FROM books WHERE {wsql} AND lang != '' GROUP BY lang ORDER BY c DESC, lang ASC",
                    p,
                ).fetchall()
            ]
            return json_resp({"ok": True, "libraries": libs, "categories": cats, "collections": cols, "langs": langs})

        if method == "GET" and path == "/api/library/books":
            q = _q1(qs, "q").strip()
            kind = _q1(qs, "kind").strip().lower()
            fmt = _q1(qs, "format").strip().lower()
            rating = _q1(qs, "rating").strip().lower()
            read_status = _q1(qs, "status").strip().lower()
            library_f = _q1(qs, "library").strip()
            category_f = _q1(qs, "category").strip()
            collection_f = _q1(qs, "collection").strip()
            lang_f = _q1(qs, "lang").strip().upper()
            sort = _q1(qs, "sort", "updated").strip().lower()
            page = max(1, int(_q1(qs, "page", "1") or 1))
            page_size = max(10, min(100, int(_q1(qs, "page_size", "30") or 30)))

            where: list[str] = ["1=1"]
            params: list[Any] = []
            if q:
                like = f"%{q}%"
                where.append("(b.title LIKE ? OR b.author LIKE ? OR b.tags_json LIKE ? OR b.original_title LIKE ? OR b.collection LIKE ? OR b.category LIKE ?)")
                params.extend([like, like, like, like, like, like])
            if kind in ("manga", "ebook"):
                where.append("b.kind = ?")
                params.append(kind)
            if library_f:
                where.append("b.library_name = ?")
                params.append(library_f)
            if category_f:
                where.append("b.category = ?")
                params.append(category_f)
            if collection_f:
                where.append("b.collection = ?")
                params.append(collection_f)
            if lang_f:
                where.append("b.lang = ?")
                params.append(lang_f)
            if fmt:
                if fmt == "zip":
                    where.append("b.format IN ('zip','cbz')")
                elif fmt == "rar":
                    where.append("b.format IN ('rar','cbr')")
                elif fmt == "7z":
                    where.append("b.format IN ('7z','cb7')")
                else:
                    where.append("b.format = ?")
                    params.append(fmt)
            if rating in ("all", "r15", "r18"):
                where.append("b.rating_age = ?")
                params.append(rating)
            if read_status == "unread":
                where.append("p.book_id IS NULL")
            elif read_status in ("reading", "completed"):
                where.append("p.status = ?")
                params.append(read_status)

            order_map = {
                "updated": "b.updated_at DESC, b.id DESC",
                "date": "b.publish_date DESC, b.id DESC",
                "title": "b.title COLLATE NOCASE ASC",
                "recent": "COALESCE(p.updated_at, 0) DESC, b.updated_at DESC",
                "chapters": "b.chapter_count DESC, b.id DESC",
                "size": "b.size_bytes DESC, b.id DESC",
            }
            order_sql = order_map.get(sort, order_map["updated"])
            where_sql = " AND ".join(where)

            conn = db.get_conn()
            total_row = conn.execute(
                f"SELECT COUNT(1) AS c FROM books b LEFT JOIN user_progress p ON p.book_id = b.id AND p.user_id = ? WHERE {where_sql}",
                [uid, *params],
            ).fetchone()
            total_cnt = int(total_row["c"]) if total_row else 0

            offset = (page - 1) * page_size
            rows = conn.execute(
                f"""
                SELECT b.*,
                       p.chapter_id AS prog_chapter_id,
                       p.chapter_index AS prog_chapter_index,
                       p.chapter_title AS prog_chapter_title,
                       p.page_index AS prog_page_index,
                       p.total_pages AS prog_total_pages,
                       p.scroll_pct AS prog_scroll_pct,
                       p.status AS prog_status,
                       p.updated_at AS prog_updated_at
                FROM books b
                LEFT JOIN user_progress p ON p.book_id = b.id AND p.user_id = ?
                WHERE {where_sql}
                ORDER BY {order_sql}
                LIMIT ? OFFSET ?
                """,
                [uid, *params, page_size, offset],
            ).fetchall()

            items = []
            for r in rows:
                rd = dict(r)
                prog = None
                if rd.get("prog_status"):
                    prog = {
                        "chapter_id": rd.pop("prog_chapter_id"),
                        "chapter_index": rd.pop("prog_chapter_index"),
                        "chapter_title": rd.pop("prog_chapter_title"),
                        "page_index": rd.pop("prog_page_index"),
                        "total_pages": rd.pop("prog_total_pages"),
                        "scroll_pct": rd.pop("prog_scroll_pct"),
                        "status": rd.pop("prog_status"),
                        "updated_at": rd.pop("prog_updated_at"),
                    }
                else:
                    for k in list(rd.keys()):
                        if k.startswith("prog_"):
                            rd.pop(k, None)
                items.append(_format_book_row(rd, prog))

            return json_resp(
                {
                    "ok": True,
                    "items": items,
                    "total": total_cnt,
                    "page": page,
                    "page_size": page_size,
                    "total_pages": max(1, (total_cnt + page_size - 1) // page_size),
                }
            )

        m = re.fullmatch(r"/api/library/books/(\d+)", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            conn = db.get_conn()
            brow = conn.execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                return err_resp("图书不存在", 404)
            ch_rows = conn.execute(
                "SELECT * FROM chapters WHERE book_id = ? ORDER BY sort_order ASC, id ASC",
                (book_id,),
            ).fetchall()
            prow = conn.execute(
                "SELECT * FROM user_progress WHERE user_id = ? AND book_id = ?",
                (uid, book_id),
            ).fetchone()
            srow = conn.execute(
                "SELECT id, shelf_id FROM shelf_items WHERE user_id = ? AND item_type = 'local' AND book_id = ? LIMIT 1",
                (uid, book_id),
            ).fetchone()
            book_dict = _format_book_row(brow, dict(prow) if prow else None)
            book_dict["in_shelf"] = bool(srow)
            book_dict["shelf_item_id"] = int(srow["id"]) if srow else None
            chapters = []
            for cr in ch_rows:
                cd = dict(cr)
                cd["is_solid"] = bool(cd["is_solid"])
                cd["is_downloaded"] = bool(cd["is_downloaded"])
                chapters.append(cd)
            return json_resp({"ok": True, "book": book_dict, "chapters": chapters})

        m = re.fullmatch(r"/api/library/cover/(\d+)", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            brow = db.get_conn().execute(
                "SELECT id, kind, title, format, cover_path, cover_hash, root_path, is_multi_volume FROM books WHERE id = ?",
                (book_id,),
            ).fetchone()
            if not brow:
                return err_resp("图书不存在", 404)
            key = brow["cover_hash"] or thumb_cache.make_key(f"book:{brow['root_path']}")
            dst = thumb_cache.thumb_path_for(key)
            if not dst.exists():
                raw_cov: bytes | None = None
                cpath_str = str(brow["cover_path"] or "")
                if cpath_str and Path(cpath_str).is_file():
                    try:
                        raw_cov = Path(cpath_str).read_bytes()
                    except OSError:
                        raw_cov = None
                if raw_cov is None:
                    fmt = str(brow["format"])
                    crow = db.get_conn().execute(
                        "SELECT file_path, format FROM chapters WHERE book_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1",
                        (book_id,),
                    ).fetchone()
                    target_path = Path(crow["file_path"]) if crow else Path(brow["root_path"])
                    target_fmt = str(crow["format"]) if crow else fmt
                    if target_fmt == "epub":
                        raw_cov = ebook_engine.read_epub_cover(target_path)
                    elif target_fmt == "pdf":
                        try:
                            raw_cov, _ = ebook_engine.render_pdf_page(target_path, 0, dpi=96, webp=False)
                        except Exception:
                            raw_cov = None
                    elif target_fmt in ("dir", "cbz", "zip", "cbr", "rar", "cb7", "7z"):
                        try:
                            raw_cov, _ = archive_engine.read_page(target_path, target_fmt, 0)
                        except Exception:
                            raw_cov = None
                if raw_cov:
                    try:
                        thumb_cache.save_cover_bytes(key, raw_cov)
                    except Exception:
                        thumb_cache.generate_placeholder_cover(key, brow["title"], brow["format"])
                else:
                    thumb_cache.generate_placeholder_cover(key, brow["title"], brow["format"])
            return bin_resp(dst.read_bytes(), "image/webp", cache_max_age=86400)

        # 4. Reader APIs (Image Manga / PDF + Reflowable EPUB / TXT)
        m = re.fullmatch(r"/api/reader/chapters/(\d+)/pages", path)
        if m and method == "GET":
            ch_id = int(m.group(1))
            crow = db.get_conn().execute("SELECT * FROM chapters WHERE id = ?", (ch_id,)).fetchone()
            if not crow:
                return err_resp("章节不存在", 404)
            cpath = Path(crow["file_path"])
            cfmt = str(crow["format"])
            if cfmt == "pdf":
                cnt = ebook_engine.pdf_page_count(cpath)
                pages = [{"index": i, "name": f"第 {i + 1} 页", "url": f"/api/reader/chapters/{ch_id}/page/{i}"} for i in range(cnt)]
            else:
                names = archive_engine.list_pages(cpath, cfmt)
                pages = [{"index": i, "name": nm, "url": f"/api/reader/chapters/{ch_id}/page/{i}"} for i, nm in enumerate(names)]
            return json_resp({"ok": True, "chapter_id": ch_id, "format": cfmt, "is_solid": bool(crow["is_solid"]), "pages": pages})

        m = re.fullmatch(r"/api/reader/chapters/(\d+)/page/(\d+)", path)
        if m and method == "GET":
            ch_id = int(m.group(1))
            page_idx = int(m.group(2))
            want_webp = _q1(qs, "webp", "0") in ("1", "true", "yes")
            crow = db.get_conn().execute("SELECT * FROM chapters WHERE id = ?", (ch_id,)).fetchone()
            if not crow:
                return err_resp("章节不存在", 404)
            cpath = Path(crow["file_path"])
            cfmt = str(crow["format"])
            if cfmt == "pdf":
                dpi = max(96, min(240, int(_q1(qs, "dpi", "150") or 150)))
                raw, mime = ebook_engine.render_pdf_page(cpath, page_idx, dpi=dpi, webp=want_webp)
                return bin_resp(raw, mime, cache_max_age=3600)
            raw, mime = archive_engine.read_page(cpath, cfmt, page_idx)
            if want_webp and mime != "image/webp" and mime != "image/gif":
                try:
                    raw = thumb_cache.transcode_page_webp(raw)
                    mime = "image/webp"
                except Exception:
                    pass
            return bin_resp(raw, mime, cache_max_age=3600)

        m = re.fullmatch(r"/api/reader/ebook/(\d+)/toc", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            vol_ch_id = int(_q1(qs, "chapter_id", "0") or 0)
            brow = db.get_conn().execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                return err_resp("图书不存在", 404)
            bpath = Path(brow["root_path"])
            fmt = str(brow["format"])
            display_title = str(brow["title"])
            if vol_ch_id > 0:
                crow = db.get_conn().execute("SELECT * FROM chapters WHERE id = ? AND book_id = ?", (vol_ch_id, book_id)).fetchone()
                if not crow:
                    return err_resp("分卷不存在", 404)
                bpath = Path(crow["file_path"])
                fmt = str(crow["format"])
                display_title = str(crow["title"])
            elif bool(brow["is_multi_volume"]):
                crow = db.get_conn().execute(
                    "SELECT * FROM chapters WHERE book_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1", (book_id,)
                ).fetchone()
                if crow:
                    vol_ch_id = int(crow["id"])
                    bpath = Path(crow["file_path"])
                    fmt = str(crow["format"])
                    display_title = str(crow["title"])

            if fmt == "epub":
                info = ebook_engine.parse_epub(bpath)
                toc = [{"index": i, "title": c["title"]} for i, c in enumerate(info.get("chapters") or [])]
            elif fmt == "txt":
                chs = ebook_engine.parse_txt_chapters(bpath)
                toc = [{"index": i, "title": c["title"]} for i, c in enumerate(chs)]
            else:
                return err_resp("该格式不支持流式目录", 400)
            return json_resp({"ok": True, "book_id": book_id, "chapter_id": vol_ch_id, "format": fmt, "title": display_title, "toc": toc})

        m = re.fullmatch(r"/api/reader/ebook/(\d+)/chapter/(\d+)", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            ch_idx = int(m.group(2))
            vol_ch_id = int(_q1(qs, "chapter_id", "0") or 0)
            brow = db.get_conn().execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                return err_resp("图书不存在", 404)
            bpath = Path(brow["root_path"])
            fmt = str(brow["format"])
            if vol_ch_id > 0:
                crow = db.get_conn().execute("SELECT * FROM chapters WHERE id = ? AND book_id = ?", (vol_ch_id, book_id)).fetchone()
                if not crow:
                    return err_resp("分卷不存在", 404)
                bpath = Path(crow["file_path"])
                fmt = str(crow["format"])
            elif bool(brow["is_multi_volume"]):
                crow = db.get_conn().execute(
                    "SELECT * FROM chapters WHERE book_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1", (book_id,)
                ).fetchone()
                if crow:
                    vol_ch_id = int(crow["id"])
                    bpath = Path(crow["file_path"])
                    fmt = str(crow["format"])
            if fmt == "epub":
                res = ebook_engine.render_epub_chapter(bpath, book_id, ch_idx, volume_chapter_id=vol_ch_id)
                return json_resp({"ok": True, **res})
            if fmt == "txt":
                chs = ebook_engine.parse_txt_chapters(bpath)
                if ch_idx < 0 or ch_idx >= len(chs):
                    return err_resp("章节越界", 404)
                return json_resp(
                    {
                        "ok": True,
                        "index": ch_idx,
                        "total": len(chs),
                        "title": chs[ch_idx]["title"],
                        "html": ebook_engine.render_txt_chapter_html(chs[ch_idx]),
                    }
                )
            return err_resp("该格式不支持流式阅读", 400)

        m = re.fullmatch(r"/api/reader/epub-asset/(\d+)/(.+)", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            rel = unquote(m.group(2))
            vol_ch_id = int(_q1(qs, "chapter_id", "0") or 0)
            brow = db.get_conn().execute("SELECT root_path, format, is_multi_volume FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                return err_resp("EPUB 不存在", 404)
            target_path = Path(brow["root_path"])
            if vol_ch_id > 0:
                crow = db.get_conn().execute("SELECT file_path, format FROM chapters WHERE id = ? AND book_id = ?", (vol_ch_id, book_id)).fetchone()
                if not crow or crow["format"] != "epub":
                    return err_resp("EPUB 分卷不存在", 404)
                target_path = Path(crow["file_path"])
            elif bool(brow["is_multi_volume"]):
                crow = db.get_conn().execute(
                    "SELECT file_path FROM chapters WHERE book_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1", (book_id,)
                ).fetchone()
                if crow:
                    target_path = Path(crow["file_path"])
            elif brow["format"] != "epub":
                return err_resp("EPUB 不存在", 404)
            raw, mime = ebook_engine.read_epub_asset(target_path, rel)
            return bin_resp(raw, mime, cache_max_age=86400)

        if method == "POST" and path == "/api/reader/progress":
            data = _parse_json(body)
            book_id = int(data.get("book_id") or 0)
            if book_id <= 0:
                return err_resp("缺少 book_id")
            ch_id = int(data.get("chapter_id") or 0)
            ch_idx = int(data.get("chapter_index") or 0)
            ch_title = str(data.get("chapter_title") or "")[:120]
            page_idx = max(0, int(data.get("page_index") or 0))
            total_pages = max(1, int(data.get("total_pages") or 1))
            scroll_pct = max(0.0, min(100.0, float(data.get("scroll_pct") or 0.0)))
            status = str(data.get("status") or "")
            if status not in ("reading", "completed"):
                status = "completed" if (page_idx + 1 >= total_pages and scroll_pct >= 92.0) else "reading"
            now = int(time.time())
            with db.write_tx() as conn:
                conn.execute(
                    """
                    INSERT INTO user_progress (
                        user_id, book_id, chapter_id, chapter_index, chapter_title,
                        page_index, total_pages, scroll_pct, status, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(user_id, book_id) DO UPDATE SET
                        chapter_id=excluded.chapter_id,
                        chapter_index=excluded.chapter_index,
                        chapter_title=excluded.chapter_title,
                        page_index=excluded.page_index,
                        total_pages=excluded.total_pages,
                        scroll_pct=excluded.scroll_pct,
                        status=excluded.status,
                        updated_at=excluded.updated_at
                    """,
                    (uid, book_id, ch_id, ch_idx, ch_title, page_idx, total_pages, scroll_pct, status, now),
                )
            return json_resp({"ok": True})

        # 5. History Endpoints (Per-User Isolated)
        if method == "GET" and path == "/api/history":
            rows = db.get_conn().execute(
                """
                SELECT p.*, b.title, b.author, b.kind, b.format, b.rating_age, b.chapter_count, b.updated_at AS book_updated_at
                FROM user_progress p
                JOIN books b ON b.id = p.book_id
                WHERE p.user_id = ?
                ORDER BY p.updated_at DESC
                LIMIT 200
                """,
                (uid,),
            ).fetchall()
            items = []
            for r in rows:
                d = dict(r)
                d["cover_url"] = f"/api/library/cover/{d['book_id']}?v={int(d.get('book_updated_at') or 0)}"
                items.append(d)
            return json_resp({"ok": True, "items": items})

        m = re.fullmatch(r"/api/history/(\d+)", path)
        if m and method == "DELETE":
            book_id = int(m.group(1))
            with db.write_tx() as conn:
                conn.execute("DELETE FROM user_progress WHERE user_id = ? AND book_id = ?", (uid, book_id))
            return json_resp({"ok": True})

        # 6. Unified Bookshelf Endpoints (Per-User Isolated)
        if method == "GET" and path == "/api/shelves":
            default_sid = db.ensure_default_shelf(uid)
            conn = db.get_conn()
            shelves = [dict(r) for r in conn.execute("SELECT * FROM shelves WHERE user_id = ? ORDER BY sort_order ASC, id ASC", (uid,)).fetchall()]
            items_rows = conn.execute(
                """
                SELECT si.*,
                       b.title AS local_title, b.author AS local_author, b.kind AS local_kind,
                       b.format AS local_format, b.chapter_count AS local_chapters, b.rating_age AS local_rating,
                       b.updated_at AS local_updated_at,
                       p.chapter_title AS prog_chapter_title, p.page_index AS prog_page_index,
                       p.total_pages AS prog_total_pages, p.status AS prog_status
                FROM shelf_items si
                LEFT JOIN books b ON b.id = si.book_id
                LEFT JOIN user_progress p ON p.book_id = si.book_id AND p.user_id = si.user_id
                WHERE si.user_id = ?
                ORDER BY si.added_at DESC
                """,
                (uid,),
            ).fetchall()
            items = []
            for r in items_rows:
                d = dict(r)
                d["track_updates"] = bool(d["track_updates"])
                if d["item_type"] == "local" and d.get("book_id"):
                    d["title"] = d.get("local_title") or d["title"]
                    d["author"] = d.get("local_author") or d["author"]
                    d["cover_url"] = f"/api/library/cover/{d['book_id']}?v={int(d.get('local_updated_at') or 0)}"
                items.append(d)
            return json_resp({"ok": True, "default_shelf_id": default_sid, "shelves": shelves, "items": items})

        if method == "POST" and path == "/api/shelves":
            data = _parse_json(body)
            name = str(data.get("name") or "").strip()
            if not name or len(name) > 40:
                return err_resp("书架名称不能为空且不超过 40 字")
            now = int(time.time())
            with db.write_tx() as conn:
                cur = conn.execute(
                    "INSERT INTO shelves (user_id, name, sort_order, created_at) VALUES (?, ?, 10, ?)",
                    (uid, name, now),
                )
                row = conn.execute("SELECT * FROM shelves WHERE id = ?", (int(cur.lastrowid),)).fetchone()
            return json_resp({"ok": True, "shelf": dict(row)})

        m = re.fullmatch(r"/api/shelves/(\d+)", path)
        if m and method == "DELETE":
            sid = int(m.group(1))
            with db.write_tx() as conn:
                cnt = conn.execute("SELECT COUNT(1) AS c FROM shelves WHERE user_id = ?", (uid,)).fetchone()["c"]
                if cnt <= 1:
                    return err_resp("至少保留一个书架分组", 400)
                conn.execute("DELETE FROM shelves WHERE id = ? AND user_id = ?", (sid, uid))
            return json_resp({"ok": True})

        if method == "POST" and path == "/api/shelves/items":
            data = _parse_json(body)
            shelf_id = int(data.get("shelf_id") or 0) or db.ensure_default_shelf(uid)
            # Ensure shelf belongs to user
            srow = db.get_conn().execute("SELECT id FROM shelves WHERE id = ? AND user_id = ?", (shelf_id, uid)).fetchone()
            if not srow:
                return err_resp("目标书架不存在", 404)
            itype = str(data.get("item_type") or "local")
            now = int(time.time())
            with db.write_tx() as conn:
                if itype == "local":
                    bid = int(data.get("book_id") or 0)
                    brow = conn.execute("SELECT id, title, author FROM books WHERE id = ?", (bid,)).fetchone()
                    if not brow:
                        return err_resp("本地图书不存在", 404)
                    dup = conn.execute(
                        "SELECT id FROM shelf_items WHERE user_id = ? AND item_type = 'local' AND book_id = ?",
                        (uid, bid),
                    ).fetchone()
                    if dup:
                        conn.execute("UPDATE shelf_items SET shelf_id = ? WHERE id = ?", (shelf_id, dup["id"]))
                        return json_resp({"ok": True, "id": int(dup["id"])})
                    cur = conn.execute(
                        """
                        INSERT INTO shelf_items (
                            shelf_id, user_id, item_type, book_id, title, author, added_at
                        ) VALUES (?, ?, 'local', ?, ?, ?, ?)
                        """,
                        (shelf_id, uid, bid, brow["title"], brow["author"], now),
                    )
                    return json_resp({"ok": True, "id": int(cur.lastrowid)})
                else:
                    csid = str(data.get("cloud_source_id") or "").strip()
                    crid = str(data.get("cloud_remote_id") or "").strip()
                    title = str(data.get("title") or crid).strip()
                    if not csid or not crid:
                        return err_resp("缺少云端书源或作品 ID")
                    dup = conn.execute(
                        "SELECT id FROM shelf_items WHERE user_id = ? AND item_type = 'cloud' AND cloud_source_id = ? AND cloud_remote_id = ?",
                        (uid, csid, crid),
                    ).fetchone()
                    if dup:
                        conn.execute(
                            "UPDATE shelf_items SET shelf_id = ?, track_updates = ? WHERE id = ?",
                            (shelf_id, 1 if data.get("track_updates", True) else 0, dup["id"]),
                        )
                        return json_resp({"ok": True, "id": int(dup["id"])})
                    cur = conn.execute(
                        """
                        INSERT INTO shelf_items (
                            shelf_id, user_id, item_type, book_id, cloud_source_id, cloud_remote_id,
                            title, author, cover_url, track_updates, latest_chapter, known_chapter_count, added_at
                        ) VALUES (?, ?, 'cloud', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            shelf_id,
                            uid,
                            csid,
                            crid,
                            title,
                            str(data.get("author") or ""),
                            str(data.get("cover_url") or ""),
                            1 if data.get("track_updates", True) else 0,
                            str(data.get("latest_chapter") or ""),
                            int(data.get("known_chapter_count") or 0),
                            now,
                        ),
                    )
                    return json_resp({"ok": True, "id": int(cur.lastrowid)})

        m = re.fullmatch(r"/api/shelves/items/(\d+)", path)
        if m and method == "DELETE":
            iid = int(m.group(1))
            with db.write_tx() as conn:
                conn.execute("DELETE FROM shelf_items WHERE id = ? AND user_id = ?", (iid, uid))
            return json_resp({"ok": True})

        if method == "POST" and path == "/api/shelves/check-updates":
            res = scheduler.check_cloud_shelf_updates(user_id=uid)
            return json_resp({"ok": True, **res})

        # 7. Cloud Source Browsing & Reading Endpoints
        if method == "GET" and path == "/api/sources":
            return json_resp({"ok": True, "items": registry.list_sources()})

        if method == "GET" and path == "/api/sources/yaml-spec":
            return json_resp({"ok": True, "spec": yaml_engine.YAML_SOURCE_SPEC})

        if method == "GET" and path == "/api/sources/search":
            q = _q1(qs, "q").strip()
            if not q:
                return json_resp({"ok": True, "items": [], "errors": []})
            sids_raw = _q1(qs, "source_ids").strip()
            sids = [s.strip() for s in sids_raw.split(",") if s.strip()] if sids_raw else None
            page = max(1, int(_q1(qs, "page", "1") or 1))
            res = registry.aggregate_search(q, source_ids=sids, page=page)
            return json_resp({"ok": True, **res})

        m = re.fullmatch(r"/api/sources/([^/]+)/(popular|latest|search|detail|chapters|pages|image)", path)
        if m and method == "GET":
            sid, action = unquote(m.group(1)), m.group(2)
            if action == "image":
                target = _q1(qs, "url")
                raw, ctype = registry.fetch_proxied_image(sid, target)
                return bin_resp(raw, ctype, cache_max_age=3600)
            ad = registry.build_adapter(sid)
            page = max(1, int(_q1(qs, "page", "1") or 1))
            if action == "popular":
                return json_resp({"ok": True, "items": ad.popular(page=page)})
            if action == "latest":
                return json_resp({"ok": True, "items": ad.latest(page=page)})
            if action == "search":
                return json_resp({"ok": True, "items": ad.search(_q1(qs, "q"), page=page)})
            if action == "detail":
                rid = _q1(qs, "remote_id")
                return json_resp({"ok": True, "detail": ad.detail(rid)})
            if action == "chapters":
                rid = _q1(qs, "remote_id")
                return json_resp({"ok": True, "chapters": ad.chapters(rid)})
            if action == "pages":
                cid = _q1(qs, "chapter_id")
                urls = ad.pages(cid)
                proxied = [
                    {
                        "index": i,
                        "raw_url": u,
                        "url": f"/api/sources/{sid}/image?url={u}",
                    }
                    for i, u in enumerate(urls)
                ]
                return json_resp({"ok": True, "pages": proxied})

        # 8. CBZ Downloads Queue
        if method == "GET" and path == "/api/downloads":
            return json_resp({"ok": True, "items": downloader.list_jobs(uid, is_admin)})

        if method == "POST" and path == "/api/downloads":
            data = _parse_json(body)
            job = downloader.enqueue_chapter_download(
                user_id=uid,
                source_id=str(data.get("source_id") or ""),
                remote_book_id=str(data.get("remote_book_id") or ""),
                remote_chapter_id=str(data.get("remote_chapter_id") or ""),
                book_title=str(data.get("book_title") or "未命名漫画"),
                chapter_title=str(data.get("chapter_title") or "第 1 话"),
            )
            return json_resp({"ok": True, "job": job})

        # 9. Settings (read)
        if method == "GET" and path == "/api/settings":
            s = db.get_settings()
            if not is_admin:
                # Non-admin receives display preferences only (no tokens/proxy/paths)
                safe = {
                    "browse_layout": s["browse_layout"],
                    "page_size": s["page_size"],
                    "default_reader_mode": s["default_reader_mode"],
                    "webp_transcode": s["webp_transcode"],
                    "show_r18_default": s["show_r18_default"],
                }
                return json_resp({"ok": True, "settings": safe, "is_admin": False})
            return json_resp(
                {
                    "ok": True,
                    "settings": s,
                    "cache": thumb_cache.get_cache_stats(),
                    "scan": scanner.get_scan_status(),
                    "is_admin": True,
                }
            )

        # ================== ADMIN-ONLY ROUTES (/api/admin/*) ==================
        if method == "POST" and path == "/api/admin/scan":
            data = _parse_json(body)
            st = scanner.start_scan_async(force=bool(data.get("force", False)))
            return json_resp({"ok": True, "scan": st})

        if method == "GET" and path == "/api/admin/scan/status":
            return json_resp({"ok": True, **scanner.get_scan_status()})

        m = re.fullmatch(r"/api/admin/books/(\d+)", path)
        if m and method == "PUT":
            book_id = int(m.group(1))
            data = _parse_json(body)
            conn = db.get_conn()
            brow = conn.execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                return err_resp("图书不存在", 404)
            title = str(data.get("title", brow["title"])).strip() or brow["title"]
            author = str(data.get("author", brow["author"])).strip()
            desc = str(data.get("description", brow["description"])).strip()
            region = str(data.get("region", brow["region"])).strip()
            status = str(data.get("status", brow["status"])).strip() or "completed"
            rating_age = str(data.get("rating_age", brow["rating_age"])).strip()
            if rating_age not in ("all", "r15", "r18"):
                rating_age = "all"
            category = str(data.get("category", brow["category"])).strip()
            collection = str(data.get("collection", brow["collection"])).strip()
            tags = data.get("tags")
            if isinstance(tags, str):
                tags_list = [t.strip() for t in re.split(r"[,，;/]", tags) if t.strip()]
            elif isinstance(tags, list):
                tags_list = [str(t).strip() for t in tags if str(t).strip()]
            else:
                tags_list = json.loads(brow["tags_json"] or "[]")
            now = int(time.time())
            with db.write_tx() as wconn:
                wconn.execute(
                    """
                    UPDATE books
                    SET title = ?, author = ?, description = ?, tags_json = ?,
                        rating_age = ?, region = ?, status = ?, category = ?, collection = ?, manual_override = 1, updated_at = ?
                    WHERE id = ?
                    """,
                    (title, author, desc, json.dumps(tags_list[:20], ensure_ascii=False), rating_age, region, status, category, collection, now, book_id),
                )
            updated = db.get_conn().execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            return json_resp({"ok": True, "book": _format_book_row(updated)})

        if m and method == "DELETE":
            book_id = int(m.group(1))
            with db.write_tx() as conn:
                conn.execute("DELETE FROM books WHERE id = ?", (book_id,))
            return json_resp({"ok": True})

        if method == "PUT" and path == "/api/admin/settings":
            data = _parse_json(body)
            if "proxy_url" in data and str(data["proxy_url"]).strip():
                http_client.validate_http_url(str(data["proxy_url"]))
            if "page_size" in data:
                ps = int(data["page_size"])
                if ps not in (30, 50, 80, 100):
                    data["page_size"] = 30
            if "browse_layout" in data and data["browse_layout"] not in ("pagination", "waterfall"):
                data["browse_layout"] = "pagination"
            updated = db.update_settings(data)
            return json_resp({"ok": True, "settings": updated})

        if method == "POST" and path == "/api/admin/ntfy/test":
            data = _parse_json(body)
            ok, msg = notify.test_ntfy(data)
            return json_resp({"ok": ok, "message": msg}, status=200 if ok else 400)

        if method == "GET" and path == "/api/admin/cache":
            return json_resp({"ok": True, "cache": thumb_cache.get_cache_stats()})

        if method == "POST" and path == "/api/admin/cache/clear":
            data = _parse_json(body)
            res = thumb_cache.clear_all_caches(
                clear_thumbs=bool(data.get("thumbs", True)),
                clear_extracted=bool(data.get("extracted", True)),
            )
            return json_resp({"ok": True, **res, "cache": thumb_cache.get_cache_stats()})

        # Admin Multi-User RBAC Management
        if method == "GET" and path == "/api/admin/users":
            rows = db.get_conn().execute(
                "SELECT id, username, is_admin, created_at, updated_at FROM users ORDER BY id ASC"
            ).fetchall()
            users = [{**dict(r), "is_admin": bool(r["is_admin"])} for r in rows]
            return json_resp({"ok": True, "items": users})

        if method == "POST" and path == "/api/admin/users":
            data = _parse_json(body)
            new_u = auth.create_user(
                str(data.get("username") or ""),
                str(data.get("password") or ""),
                is_admin=bool(data.get("is_admin", False)),
            )
            return json_resp({"ok": True, "user": new_u})

        m = re.fullmatch(r"/api/admin/users/(\d+)", path)
        if m and method == "DELETE":
            target_id = int(m.group(1))
            if target_id == uid:
                return err_resp("不能删除当前登录的管理员账号", 400)
            with db.write_tx() as conn:
                conn.execute("DELETE FROM users WHERE id = ?", (target_id,))
            return json_resp({"ok": True})

        # Admin Cloud Sources & Repo Management
        if method == "POST" and path == "/api/admin/sources":
            data = _parse_json(body)
            item = registry.save_source(data, is_update=False)
            return json_resp({"ok": True, "item": item})

        if method == "POST" and path == "/api/admin/sources/test-all":
            results = registry.test_all_sources()
            return json_resp({"ok": True, "results": results})

        if method == "POST" and path == "/api/admin/sources/plugin-upload":
            data = _parse_json(body)
            b64 = str(data.get("zip_base64") or "")
            if not b64:
                return err_resp("缺少插件 zip_base64 内容")
            raw_zip = base64.b64decode(b64)
            meta = plugin_loader.install_plugin_zip(raw_zip)
            item = registry.save_source(
                {
                    "id": meta["id"],
                    "name": meta["name"],
                    "adapter_type": "plugin",
                    "base_url": meta["base_url"],
                    "lang": meta["lang"],
                    "nsfw": meta["nsfw"],
                    "version": meta["version"],
                    "enabled": True,
                }
            )
            return json_resp({"ok": True, "item": item})

        m = re.fullmatch(r"/api/admin/sources/([^/]+)", path)
        if m and method == "PUT":
            sid = unquote(m.group(1))
            data = _parse_json(body)
            data["id"] = sid
            item = registry.save_source(data, is_update=True)
            return json_resp({"ok": True, "item": item})

        if m and method == "DELETE":
            sid = unquote(m.group(1))
            registry.delete_source(sid)
            return json_resp({"ok": True})

        m = re.fullmatch(r"/api/admin/sources/([^/]+)/test", path)
        if m and method == "POST":
            sid = unquote(m.group(1))
            res = registry.test_source(sid)
            return json_resp({"ok": res["ok"], **res})

        if method == "GET" and path == "/api/admin/repos":
            return json_resp({"ok": True, "items": registry.list_repos()})

        if method == "POST" and path == "/api/admin/repos":
            data = _parse_json(body)
            repo = registry.add_repo(str(data.get("url") or ""), str(data.get("name") or ""))
            return json_resp({"ok": True, "repo": repo})

        m = re.fullmatch(r"/api/admin/repos/(\d+)", path)
        if m and method == "DELETE":
            registry.delete_repo(int(m.group(1)))
            return json_resp({"ok": True})

        m = re.fullmatch(r"/api/admin/repos/(\d+)/catalog", path)
        if m and method == "GET":
            use_proxy = _q1(qs, "use_proxy", "0") in ("1", "true")
            res = registry.fetch_repo_catalog(int(m.group(1)), use_proxy=use_proxy)
            return json_resp({"ok": True, **res})

        if method == "POST" and path == "/api/admin/repos/install":
            data = _parse_json(body)
            yaml_url = str(data.get("yaml_url") or "").strip()
            download_url = str(data.get("download_url") or "").strip()
            use_proxy = bool(data.get("use_proxy", False))
            repo_url = str(data.get("repo_url") or "").strip()
            if yaml_url:
                http_client.validate_http_url(yaml_url)
                st, _, raw, _ = http_client.fetch(yaml_url, timeout=20.0, use_proxy=use_proxy)
                if st >= 400:
                    return err_resp(f"拉取 YAML 失败 HTTP {st}", 502)
                item = registry.save_source(
                    {
                        "id": data.get("id") or "",
                        "name": data.get("name") or "",
                        "adapter_type": "yaml",
                        "yaml_content": raw.decode("utf-8", errors="replace"),
                        "use_proxy": use_proxy,
                        "repo_url": repo_url,
                        "version": data.get("version") or "1.0.0",
                        "enabled": True,
                    }
                )
                return json_resp({"ok": True, "item": item})
            if download_url:
                http_client.validate_http_url(download_url)
                st, _, raw, _ = http_client.fetch(download_url, timeout=30.0, use_proxy=use_proxy)
                if st >= 400:
                    return err_resp(f"拉取插件包失败 HTTP {st}", 502)
                meta = plugin_loader.install_plugin_zip(raw)
                item = registry.save_source(
                    {
                        **meta,
                        "adapter_type": "plugin",
                        "use_proxy": use_proxy,
                        "repo_url": repo_url,
                        "enabled": True,
                    }
                )
                return json_resp({"ok": True, "item": item})
            return err_resp("缺少 yaml_url 或 download_url")

        return err_resp(f"未找到接口: {method} {path}", 404)

    except KeyError as exc:
        return err_resp(str(exc).strip("'"), 404)
    except PermissionError as exc:
        return err_resp(str(exc), 403)
    except (ValueError, IndexError) as exc:
        return err_resp(str(exc), 400)
    except FileNotFoundError as exc:
        return err_resp(str(exc), 404)
    except Exception as exc:
        return err_resp(f"服务器内部错误: {exc}", 500)
