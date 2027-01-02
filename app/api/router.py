import base64
import concurrent.futures
import importlib.util
import io
import json
import math
import mimetypes
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlencode, urlparse

from .. import APP_NAME, APP_VERSION, auth, config, db
from ..core import http_client, notify, scheduler, thumb_cache
from ..library import archive_engine, ebook_engine, scanner
from ..metadata import scraper as meta_scraper
from ..suwayomi import client as suwayomi_client, manager as suwayomi_manager
from . import suwayomi_routes

_ARCHIVE_FMT_SET = ("zip", "cbz", "rar", "cbr", "7z", "cb7")
_scan_notify_lock = threading.Lock()
_scan_notify_watched: set[int] = set()
_USER_PREF_KEYS = (
    "browse_layout",
    "card_density",
    "page_size",
    "reader_category_prefs",
    "transcode_mode",
    "transcode_format",
    "transcode_quality",
    "webp_transcode",
)

_LEGACY_READER_PREF_KEYS = (
    "default_reader_mode",
    "default_local_manga_mode",
    "default_cloud_manga_mode",
    "default_reader_dir",
    "default_ebook_mode",
    "default_epub_mode",
    "default_txt_mode",
    "default_pdf_mode",
    "webtoon_gap_px",
)
_READER_IMAGE_CATEGORIES = ("local_manga", "cloud_manga", "pdf")
_READER_EBOOK_CATEGORIES = ("epub", "txt")
_IMAGE_READER_MODES = ("single", "spread", "webtoon", "webtoon_gap")
_READER_DIRS = ("rtl", "ltr")
_IMAGE_SCALE_MODES = ("fit_screen", "fit_width", "fit_height", "original")
_READER_PAPER_THEMES = ("ivory", "warm", "gray", "dark")
_EBOOK_VIEW_MODES = ("paginated", "scroll")
_EBOOK_COLS_MODES = ("single", "double")
_EBOOK_FONTS = ("syht", "syst", "lxgw", "zqfs", "hcqy")


@dataclass
class ApiResponse:
    status: int = 200
    body: bytes = b"{}"
    content_type: str = "application/json; charset=utf-8"
    headers: dict[str, str] | None = None
    file_path: str | None = None
    etag: str | None = None

    def __post_init__(self) -> None:
        if self.headers is None:
            self.headers = {}


def json_resp(data: Any, status: int = 200, headers: dict[str, str] | None = None) -> ApiResponse:
    raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
    return ApiResponse(status=status, body=raw, content_type="application/json; charset=utf-8", headers=headers)


def bin_resp(
    data: bytes,
    content_type: str,
    cache_max_age: int = 3600,
    *,
    etag: str | None = None,
    file_path: str | None = None,
    headers: dict[str, str] | None = None,
) -> ApiResponse:
    hdrs = dict(headers or {})
    if "Cache-Control" not in hdrs:
        hdrs["Cache-Control"] = (
            f"private, max-age={cache_max_age}" if cache_max_age > 0 else "no-store"
        )
    return ApiResponse(
        status=200,
        body=data,
        content_type=content_type,
        headers=hdrs,
        file_path=file_path,
        etag=etag,
    )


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


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _escape_fts_query(q: str) -> str:
    cleaned = "".join(ch if ch != "\x00" else " " for ch in (q or ""))
    terms = [t.replace('"', "") for t in re.split(r"\s+", cleaned.strip()) if t]
    terms = [t for t in terms if t]
    if not terms:
        return ""
    return " AND ".join('"' + t + '"*' for t in terms)


def _fts_available() -> bool:
    checker = getattr(db, "fts_enabled", None)
    if not callable(checker):
        return False
    try:
        return bool(checker())
    except Exception:
        return False


def _get_cached_page_compat(
    cache_key: str,
    *,
    fmt: str,
    quality_preset: str,
) -> tuple[bytes, str, Path | None] | None:
    getter = getattr(thumb_cache, "get_cached_page", None)
    if not callable(getter):
        return None
    try:
        cached = getter(cache_key, fmt=fmt, quality_preset=quality_preset)
    except TypeError:
        try:
            cached = getter(cache_key, fmt=fmt, quality=quality_preset)
        except Exception:
            return None
    except Exception:
        return None
    if not cached:
        return None
    try:
        raw, mime = cached[0], cached[1]
    except (TypeError, IndexError):
        return None
    if not isinstance(raw, (bytes, bytearray)):
        return None
    cached_path = cached[2] if len(cached) >= 3 else None
    if isinstance(cached_path, (str, os.PathLike)):
        cached_path = Path(cached_path)
    return bytes(raw), str(mime or "image/webp"), cached_path if isinstance(cached_path, Path) else None


def _file_etag(path: Path, suffix: str = "") -> str:
    try:
        st = path.stat()
        tag = f"{st.st_mtime_ns:x}-{st.st_size:x}"
        if suffix:
            tag += f"-{thumb_cache.make_key(suffix)}"
        return f'"{tag}"'
    except OSError:
        return f'"{thumb_cache.make_key(str(path) + suffix)}"'


def _cached_page_response(
    cached: tuple[bytes, str, Path | None],
    fallback_etag: str,
) -> ApiResponse:
    raw, mime, cached_path = cached
    return bin_resp(
        raw,
        mime,
        cache_max_age=3600,
        etag=fallback_etag,
        file_path=str(cached_path) if cached_path else None,
    )


def _watch_scan_notify(started_at: int) -> None:
    if started_at <= 0:
        return
    with _scan_notify_lock:
        if started_at in _scan_notify_watched:
            return
        _scan_notify_watched.add(started_at)

    def _wait_and_notify() -> None:
        try:
            while True:
                st = scanner.get_scan_status()
                if int(st.get("started_at") or 0) != started_at:
                    return
                if not st.get("running"):
                    added = int(st.get("added") or 0)
                    if added > 0:
                        notify.notify_new_books(added)
                    return
                time.sleep(0.5)
        except Exception:
            pass
        finally:
            with _scan_notify_lock:
                _scan_notify_watched.discard(started_at)
            close_conn = getattr(db, "close_thread_conn", None)
            if callable(close_conn):
                try:
                    close_conn()
                except Exception:
                    pass

    try:
        threading.Thread(
            target=_wait_and_notify,
            daemon=True,
            name="rdhub-scan-notify",
        ).start()
    except Exception:
        with _scan_notify_lock:
            _scan_notify_watched.discard(started_at)


def _save_cached_page_compat(
    cache_key: str,
    raw: bytes,
    *,
    fmt: str,
    quality_preset: str,
) -> bool:
    saver = getattr(thumb_cache, "save_cached_page", None)
    if not callable(saver):
        return False
    try:
        saver(cache_key, raw, fmt=fmt, quality_preset=quality_preset)
        return True
    except TypeError:
        try:
            saver(cache_key, raw, fmt=fmt, quality=quality_preset)
            return True
        except Exception:
            return False
    except Exception:
        return False


def _current_user(req_headers: dict[str, str]) -> dict[str, Any] | None:
    cookie = req_headers.get("cookie", "")
    tok = auth.parse_cookie_token(cookie)
    if not tok:
        authz = req_headers.get("authorization", "")
        if authz.lower().startswith("bearer "):
            tok = authz[7:].strip()
    return auth.verify_token(tok)


def _format_display_badge(fmt: str) -> str:
    f = (fmt or "dir").lower()
    if f in _ARCHIVE_FMT_SET:
        return "ARC"
    if f == "dir":
        return "IMG"
    return f.upper()


def _format_book_row(
    row: Any,
    progress: dict[str, Any] | None = None,
    *,
    in_shelf: bool | None = None,
    shelf_item_id: int | None = None,
) -> dict[str, Any]:
    d = dict(row)
    try:
        d["tags"] = json.loads(d.pop("tags_json") or "[]")
    except Exception:
        d["tags"] = []
    try:
        d["provider_ids"] = json.loads(d.pop("provider_ids_json") or "{}")
    except Exception:
        d["provider_ids"] = {}
    d["manual_override"] = bool(d.get("manual_override"))
    d["is_multi_volume"] = bool(d.get("is_multi_volume"))
    d["format_badge"] = _format_display_badge(str(d.get("format") or "dir"))
    d["cover_url"] = f"/api/library/cover/{d['id']}?v={int(d.get('updated_at') or 0)}"
    if progress is not None:
        d["progress"] = progress
    if in_shelf is not None:
        d["in_shelf"] = in_shelf
        d["shelf_item_id"] = shelf_item_id
    return d


def _sanitize_reader_category_prefs(raw: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for category in _READER_IMAGE_CATEGORIES:
        src = raw.get(category)
        if not isinstance(src, dict):
            continue
        item: dict[str, Any] = {}
        value = src.get("mode")
        if isinstance(value, str) and value in _IMAGE_READER_MODES:
            item["mode"] = value
        value = src.get("readDir")
        if isinstance(value, str) and value in _READER_DIRS:
            item["readDir"] = value
        value = src.get("scaleMode")
        if isinstance(value, str) and value in _IMAGE_SCALE_MODES:
            item["scaleMode"] = value
        value = src.get("paperTheme")
        if isinstance(value, str) and value in _READER_PAPER_THEMES:
            item["paperTheme"] = value
        value = src.get("offsetFirstPage")
        if isinstance(value, bool):
            item["offsetFirstPage"] = value
        value = src.get("webtoonPadding")
        if isinstance(value, int) and not isinstance(value, bool):
            item["webtoonPadding"] = max(0, min(10, value))
        value = src.get("webtoonGap")
        if isinstance(value, int) and not isinstance(value, bool):
            item["webtoonGap"] = max(0, min(20, value))
        if item:
            out[category] = item

    for category in _READER_EBOOK_CATEGORIES:
        src = raw.get(category)
        if not isinstance(src, dict):
            continue
        item = {}
        value = src.get("viewMode")
        if isinstance(value, str) and value in _EBOOK_VIEW_MODES:
            item["viewMode"] = value
        value = src.get("colsMode")
        if isinstance(value, str) and value in _EBOOK_COLS_MODES:
            item["colsMode"] = value
        value = src.get("verticalMode")
        if isinstance(value, bool):
            item["verticalMode"] = value
        value = src.get("paperTheme")
        if isinstance(value, str) and value in _READER_PAPER_THEMES:
            item["paperTheme"] = value
        value = src.get("fontFamily")
        if isinstance(value, str) and value in _EBOOK_FONTS:
            item["fontFamily"] = value
        value = src.get("fontSize")
        if isinstance(value, int) and not isinstance(value, bool):
            item["fontSize"] = max(15, min(30, value))
        value = src.get("lineHeight")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            num = float(value)
            if math.isfinite(num):
                item["lineHeight"] = round(max(1.5, min(2.0, num)), 1)
        value = src.get("paraGap")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            num = float(value)
            if math.isfinite(num):
                item["paraGap"] = round(max(0.5, min(1.5, num)), 1)
        value = src.get("marginPx")
        if isinstance(value, int) and not isinstance(value, bool):
            item["marginPx"] = max(8, min(160, value))
        value = src.get("justify")
        if isinstance(value, bool):
            item["justify"] = value
        value = src.get("tapLookupEnabled")
        if isinstance(value, bool):
            item["tapLookupEnabled"] = value
        if item:
            out[category] = item
    return out


def _merge_reader_category_prefs(
    base: dict[str, dict[str, Any]],
    patch: dict[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    merged = {category: dict(fields) for category, fields in base.items()}
    for category, fields in patch.items():
        if category in merged:
            merged[category].update(fields)
        elif fields:
            merged[category] = dict(fields)
    return merged


def _sanitize_legacy_reader_prefs(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for key in (
        "default_reader_mode",
        "default_local_manga_mode",
        "default_cloud_manga_mode",
        "default_pdf_mode",
    ):
        value = raw.get(key)
        if isinstance(value, str) and value in _IMAGE_READER_MODES:
            out[key] = value
    value = raw.get("default_reader_dir")
    if isinstance(value, str) and value in _READER_DIRS:
        out["default_reader_dir"] = value
    for key in ("default_ebook_mode", "default_epub_mode", "default_txt_mode"):
        value = raw.get(key)
        if isinstance(value, str) and value in _EBOOK_VIEW_MODES:
            out[key] = value
    value = raw.get("webtoon_gap_px")
    if isinstance(value, int) and not isinstance(value, bool):
        out["webtoon_gap_px"] = max(0, min(20, value))
    return out


def _synthesize_reader_category_prefs(legacy: dict[str, Any]) -> dict[str, dict[str, Any]]:
    if not legacy:
        return {}
    out: dict[str, dict[str, Any]] = {}
    image_mode_fallback = legacy.get("default_reader_mode")
    read_dir = legacy.get("default_reader_dir")
    webtoon_gap = legacy.get("webtoon_gap_px")
    for category, mode_key in (
        ("local_manga", "default_local_manga_mode"),
        ("cloud_manga", "default_cloud_manga_mode"),
        ("pdf", "default_pdf_mode"),
    ):
        item: dict[str, Any] = {}
        mode = legacy.get(mode_key) or image_mode_fallback
        if mode:
            item["mode"] = mode
        if read_dir:
            item["readDir"] = read_dir
        if webtoon_gap is not None:
            item["webtoonGap"] = webtoon_gap
        if item:
            out[category] = item
    ebook_view_fallback = legacy.get("default_ebook_mode")
    for category, view_key in (
        ("epub", "default_epub_mode"),
        ("txt", "default_txt_mode"),
    ):
        view_mode = legacy.get(view_key) or ebook_view_fallback
        if view_mode:
            out[category] = {"viewMode": view_mode}
    return out


def _merge_user_settings(global_s: dict[str, Any], user_prefs: dict[str, Any], is_admin: bool) -> dict[str, Any]:
    if not isinstance(global_s, dict):
        global_s = {}
    if not isinstance(user_prefs, dict):
        user_prefs = {}
    if is_admin:
        merged = dict(global_s)
        merged.pop("ntfy_url", None)
    else:
        merged = {
            k: global_s.get(k)
            for k in (
                "browse_layout",
                "card_density",
                "page_size",
                "transcode_mode",
                "transcode_format",
                "transcode_quality",
                "webp_transcode",
            )
        }
        merged["cloud_enabled"] = bool(global_s.get("cloud_enabled"))
    for key in _LEGACY_READER_PREF_KEYS:
        merged.pop(key, None)

    base_category_prefs = _sanitize_reader_category_prefs(global_s.get("reader_category_prefs"))
    user_category_prefs = _sanitize_reader_category_prefs(user_prefs.get("reader_category_prefs"))
    legacy_defaults: dict[str, Any] = {}
    try:
        if config.DB_PATH.exists():
            legacy_defaults.update(db.load_legacy_reader_defaults(db.get_conn()))
    except Exception:
        pass
    legacy_defaults.update(_sanitize_legacy_reader_prefs(global_s))
    legacy_defaults.update(_sanitize_legacy_reader_prefs(user_prefs))
    for category, fields in _synthesize_reader_category_prefs(legacy_defaults).items():
        if category not in base_category_prefs and category not in user_category_prefs:
            base_category_prefs[category] = fields
    merged["reader_category_prefs"] = _merge_reader_category_prefs(
        base_category_prefs, user_category_prefs
    )

    for k in _USER_PREF_KEYS:
        if k == "reader_category_prefs":
            continue
        if k in user_prefs and user_prefs[k] is not None:
            merged[k] = user_prefs[k]
    if is_admin:
        merged["stream_mode"] = (
            "EMAIL"
            if str(global_s.get("notify_channel") or "ntfy").strip().lower() == "email"
            else "NTFY"
        ) if global_s.get("ntfy_enabled") else "NONE"
    return merged


def _mask_admin_settings(merged: dict[str, Any], source_s: dict[str, Any]) -> None:
    merged["suwayomi_has_auth_pass"] = bool(source_s.get("suwayomi_auth_pass"))
    merged["suwayomi_auth_pass"] = ""
    merged["mail_has_password"] = bool(
        source_s.get("mail_has_password", bool(source_s.get("mail_password")))
    )
    merged["mail_relay_env_configured"] = bool(source_s.get("mail_relay_env_configured"))
    merged["mail_from_env_configured"] = bool(source_s.get("mail_from_env_configured"))
    merged["mail_password"] = ""
    merged.pop("ntfy_url", None)


def _build_books_where(
    *,
    q: str = "",
    kind: str = "",
    category: str = "",
    author: str = "",
    lang: str = "",
    fmt: str = "",
    rating: str = "",
    read_status: str = "",
    exclude: str = "",
) -> tuple[str, list[Any]]:
    where: list[str] = ["1=1"]
    params: list[Any] = []
    if q and exclude != "q":
        fts_q = _escape_fts_query(q)
        if fts_q and _fts_available():
            try:
                db.get_conn().execute(
                    "SELECT 1 FROM books_fts WHERE books_fts MATCH ? LIMIT 1",
                    (fts_q,),
                ).fetchone()
            except sqlite3.Error:
                like = f"%{q}%"
                where.append(
                    "(b.title LIKE ? OR b.author LIKE ? OR b.tags_json LIKE ? OR b.original_title LIKE ? OR b.collection LIKE ? OR b.category LIKE ? OR b.description LIKE ?)"
                )
                params.extend([like, like, like, like, like, like, like])
            else:
                where.append(
                    "b.id IN (SELECT rowid FROM books_fts WHERE books_fts MATCH ?)"
                )
                params.append(fts_q)
        else:
            like = f"%{q}%"
            where.append(
                "(b.title LIKE ? OR b.author LIKE ? OR b.tags_json LIKE ? OR b.original_title LIKE ? OR b.collection LIKE ? OR b.category LIKE ? OR b.description LIKE ?)"
            )
            params.extend([like, like, like, like, like, like, like])
    if kind in ("manga", "ebook") and exclude != "kind":
        where.append("b.kind = ?")
        params.append(kind)
    if category and exclude != "category":
        where.append("b.category = ?")
        params.append(category)
    if author and exclude != "author":
        where.append("b.author = ?")
        params.append(author)
    if lang and exclude != "lang":
        where.append("b.lang = ?")
        params.append(lang)
    if fmt and exclude != "format":
        if fmt == "arc":
            where.append("b.format IN ('zip','cbz','rar','cbr','7z','cb7')")
        elif fmt in ("img", "dir"):
            where.append("b.format = 'dir'")
        elif fmt in ("epub", "pdf", "txt"):
            where.append("b.format = ?")
            params.append(fmt)
    if rating in ("all", "r15", "r18") and exclude != "rating":
        where.append("b.rating_age = ?")
        params.append(rating)
    if exclude != "status":
        if read_status == "unread":
            where.append("p.book_id IS NULL")
        elif read_status in ("reading", "completed"):
            where.append("p.status = ?")
            params.append(read_status)
    return " AND ".join(where), params


def handle_api(method: str, raw_path: str, req_headers: dict[str, str], body: bytes) -> ApiResponse:
    parsed = urlparse(raw_path)
    path = parsed.path.rstrip("/") or "/"
    qs = parse_qs(parsed.query, keep_blank_values=True)
    is_https = req_headers.get("x-forwarded-proto", "").lower() == "https"
    # Prefer the socket peer address injected by the HTTP handler; never let a caller spoof XFF to reset rate limits.
    client_ip = req_headers.get("x-remote-addr", "").strip() or "unknown"

    try:
        # 1. Public Health & Auth endpoints
        if method == "GET" and path == "/api/health":
            if not db.check_health():
                return json_resp({"ok": False, "error": "database unavailable"}, status=503)
            return json_resp({"ok": True, "name": APP_NAME, "version": APP_VERSION})

        if path.rstrip("/") in ("/opds", "/opds/books"):
            from . import opds_routes

            res = opds_routes.handle_opds(method, path, qs, req_headers)
            if res is not None:
                return res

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
            data = _parse_json(body)
            try:
                user = auth.create_first_admin(str(data.get("username") or ""), str(data.get("password") or ""))
            except RuntimeError as exc:
                if str(exc) == "ALREADY_INITIALIZED":
                    return err_resp("系统已初始化管理员，请直接登录", 403)
                raise
            tok = auth.issue_token(user)
            return json_resp(
                {"ok": True, "user": user},
                headers={"Set-Cookie": auth.make_set_cookie(tok, secure=is_https)},
            )

        if method == "POST" and path == "/api/auth/login":
            data = _parse_json(body)
            uname = str(data.get("username") or "").strip()
            pw = str(data.get("password") or "")
            rl_key = f"{client_ip}|{uname.lower()}"
            allowed, retry_sec = auth.begin_login_attempt(rl_key)
            if not allowed:
                return err_resp(f"登录失败次数过多，请 {retry_sec} 秒后再试", 429)
            raw_u = auth.get_user_by_username(uname)
            if not raw_u or not auth.verify_password(pw, raw_u["password_hash"]):
                return err_resp("账号或密码错误", 401)
            auth.clear_login_failures(rl_key)
            user = auth.get_user_by_id(int(raw_u["id"]))
            assert user is not None
            tok = auth.issue_token(user)
            return json_resp(
                {"ok": True, "user": user},
                headers={"Set-Cookie": auth.make_set_cookie(tok, secure=is_https)},
            )

        if method == "POST" and path == "/api/auth/logout":
            cur_u = _current_user(req_headers)
            if cur_u:
                auth.revoke_user_sessions(int(cur_u["id"]))
            return json_resp({"ok": True}, headers={"Set-Cookie": auth.make_clear_cookie()})

        # All remaining /api/* require valid session
        user = _current_user(req_headers)
        is_opds_asset = method == "GET" and (
            re.fullmatch(r"/api/library/books/\d+/download", path) is not None
            or re.fullmatch(r"/api/library/cover/\d+", path) is not None
        )
        if not user and is_opds_asset:
            from . import opds_routes

            user = opds_routes._user_from_headers(req_headers)
            if not user and str(req_headers.get("authorization", "")).lower().startswith("basic "):
                resp = err_resp(
                    "未登录或会话已过期",
                    401,
                    {"setup_required": not auth.has_any_user()},
                )
                resp.headers = {
                    **(resp.headers or {}),
                    "WWW-Authenticate": 'Basic realm="READER HUB OPDS"',
                }
                return resp
        if not user:
            return err_resp("未登录或会话已过期", 401, {"setup_required": not auth.has_any_user()})

        uid = int(user["id"])
        is_admin = bool(user["is_admin"])

        # Enforce strict RBAC on /api/admin/*
        if path.startswith("/api/admin") and not is_admin:
            return err_resp("仅管理员可执行此操作", 403)

        from . import cloud_routes

        res = cloud_routes.handle_cloud_and_download(
            method, path, qs, req_headers, body, user
        )
        if res is not None:
            return res

        res = suwayomi_routes.handle_suwayomi_routes(
            method, path, qs, req_headers, body, user
        )
        if res is not None:
            return res

        from . import ops_routes

        res = ops_routes.handle_ops_routes(
            method, path, qs, req_headers, body, user
        )
        if res is not None:
            return res

        try:
            from . import dict_routes
        except ImportError:
            dict_routes = None
        if dict_routes is not None:
            res = dict_routes.handle_dict_routes(
                method, path, qs, req_headers, body, user
            )
            if res is not None:
                return res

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
            filtered: dict[str, Any] = {}
            for k in _USER_PREF_KEYS:
                if k in data:
                    val = data[k]
                    if k == "page_size":
                        iv = int(val)
                        val = iv if iv in (30, 50, 80, 100) else 30
                    elif k == "reader_category_prefs":
                        val = _sanitize_reader_category_prefs(val)
                    elif k == "browse_layout":
                        val = val if val in ("pagination", "waterfall") else "pagination"
                    elif k == "card_density":
                        val = val if val in ("comfortable", "standard", "compact") else "standard"
                    elif k == "transcode_mode":
                        val = val if val in ("always", "cellular", "off") else "always"
                    elif k == "transcode_format":
                        val = val if val in ("webp", "avif", "jpeg") else "webp"
                    elif k == "transcode_quality":
                        val = val if val in ("standard", "high", "lossless") else "standard"
                    filtered[k] = val
            if "reader_category_prefs" in filtered:
                current_prefs = user.get("prefs") if isinstance(user, dict) else {}
                existing_category_prefs = (
                    current_prefs.get("reader_category_prefs")
                    if isinstance(current_prefs, dict)
                    else None
                )
                filtered["reader_category_prefs"] = _merge_reader_category_prefs(
                    _sanitize_reader_category_prefs(existing_category_prefs),
                    filtered["reader_category_prefs"],
                )
            prefs = auth.update_user_prefs(uid, filtered)
            s = db.get_settings()
            merged = _merge_user_settings(s, prefs, is_admin)
            if is_admin:
                _mask_admin_settings(merged, s)
            return json_resp({"ok": True, "prefs": prefs, "settings": merged})

        # 3. Local Library Endpoints
        if method == "GET" and path == "/api/library/stats":
            conn = db.get_conn()
            total = conn.execute(
                "SELECT COUNT(1) AS c, COALESCE(SUM(chapter_count),0) AS ch, COALESCE(SUM(size_bytes),0) AS sz FROM books"
            ).fetchone()
            manga_cnt = conn.execute("SELECT COUNT(1) AS c FROM books WHERE kind = 'manga'").fetchone()["c"]
            ebook_cnt = conn.execute("SELECT COUNT(1) AS c FROM books WHERE kind = 'ebook'").fetchone()["c"]
            scraped_cnt = conn.execute("SELECT COUNT(1) AS c FROM books WHERE description != ''").fetchone()["c"]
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
                        "scraped_count": int(scraped_cnt),
                        "total_chapters": int(total["ch"]),
                        "total_size_bytes": int(total["sz"]),
                        "reading_count": int(reading_cnt),
                        "completed_count": int(completed_cnt),
                        "unread_count": max(0, int(total["c"]) - int(reading_cnt) - int(completed_cnt)),
                        "shelf_count": int(shelf_cnt),
                        "unread_cloud": int(unread_cloud),
                        "scan": scanner.get_scan_status(),
                        "scrape": meta_scraper.get_scrape_status(),
                    },
                }
            )

        if method == "GET" and path == "/api/library/facets":
            conn = db.get_conn()
            q = _q1(qs, "q").strip()
            kind_f = _q1(qs, "kind").strip().lower()
            category_f = _q1(qs, "category").strip()
            author_f = _q1(qs, "author").strip()
            lang_f = (_q1(qs, "lang") or _q1(qs, "language")).strip().upper()
            fmt_f = _q1(qs, "format").strip().lower()
            rating_f = (_q1(qs, "rating") or _q1(qs, "rating_age")).strip().lower()
            status_f = _q1(qs, "status").strip().lower()

            base_kwargs = dict(
                q=q,
                kind=kind_f,
                category=category_f,
                author=author_f,
                lang=lang_f,
                fmt=fmt_f,
                rating=rating_f,
                read_status=status_f,
            )
            join_sql = "FROM books b LEFT JOIN user_progress p ON p.book_id = b.id AND p.user_id = ?"

            w_cat, p_cat = _build_books_where(**base_kwargs, exclude="category")
            cats = [
                {"name": r["category"], "count": int(r["c"])}
                for r in conn.execute(
                    f"SELECT b.category, COUNT(1) AS c {join_sql} WHERE {w_cat} AND b.category != '' GROUP BY b.category ORDER BY c DESC, b.category ASC",
                    [uid, *p_cat],
                ).fetchall()
            ]

            w_au, p_au = _build_books_where(**base_kwargs, exclude="author")
            authors = [
                {"name": r["author"], "count": int(r["c"])}
                for r in conn.execute(
                    f"SELECT b.author, COUNT(1) AS c {join_sql} WHERE {w_au} AND b.author != '' GROUP BY b.author ORDER BY c DESC, b.author ASC",
                    [uid, *p_au],
                ).fetchall()
            ]

            w_lg, p_lg = _build_books_where(**base_kwargs, exclude="lang")
            langs = [
                {"name": r["lang"], "count": int(r["c"])}
                for r in conn.execute(
                    f"SELECT b.lang, COUNT(1) AS c {join_sql} WHERE {w_lg} AND b.lang != '' GROUP BY b.lang ORDER BY c DESC, b.lang ASC",
                    [uid, *p_lg],
                ).fetchall()
            ]

            # Dynamic format facets: group archives into 'arc' and folder manga ('dir') into 'img'.
            w_fm, p_fm = _build_books_where(**base_kwargs, exclude="format")
            fmt_rows = conn.execute(
                f"SELECT b.format, COUNT(1) AS c {join_sql} WHERE {w_fm} GROUP BY b.format",
                [uid, *p_fm],
            ).fetchall()
            fmt_acc: dict[str, int] = {}
            for r in fmt_rows:
                raw_f = str(r["format"] or "").lower()
                if raw_f in _ARCHIVE_FMT_SET:
                    bucket = "arc"
                elif raw_f == "dir":
                    bucket = "img"
                else:
                    bucket = raw_f
                if bucket in ("arc", "img", "epub", "pdf", "txt"):
                    fmt_acc[bucket] = fmt_acc.get(bucket, 0) + int(r["c"])
            fmt_order = ("arc", "img", "epub", "pdf", "txt")
            formats = [{"name": k, "count": fmt_acc[k]} for k in fmt_order if fmt_acc.get(k, 0) > 0]

            w_rt, p_rt = _build_books_where(**base_kwargs, exclude="rating")
            ratings = [
                {"name": r["rating_age"], "count": int(r["c"])}
                for r in conn.execute(
                    f"SELECT b.rating_age, COUNT(1) AS c {join_sql} WHERE {w_rt} AND b.rating_age != '' GROUP BY b.rating_age ORDER BY c DESC",
                    [uid, *p_rt],
                ).fetchall()
            ]

            w_st, p_st = _build_books_where(**base_kwargs, exclude="status")
            st_rows = conn.execute(
                f"SELECT COALESCE(p.status, 'unread') AS st, COUNT(1) AS c {join_sql} WHERE {w_st} GROUP BY st",
                [uid, *p_st],
            ).fetchall()
            st_acc = {str(r["st"]): int(r["c"]) for r in st_rows}
            statuses = [
                {"name": k, "count": st_acc.get(k, 0)}
                for k in ("unread", "reading", "completed")
            ]

            return json_resp(
                {
                    "ok": True,
                    "categories": cats,
                    "authors": authors,
                    "langs": langs,
                    "formats": formats,
                    "ratings": ratings,
                    "statuses": statuses,
                }
            )

        if method == "GET" and path == "/api/library/books":
            q = _q1(qs, "q").strip()
            kind = _q1(qs, "kind").strip().lower()
            fmt = _q1(qs, "format").strip().lower()
            rating = (_q1(qs, "rating") or _q1(qs, "rating_age")).strip().lower()
            read_status = _q1(qs, "status").strip().lower()
            category_f = _q1(qs, "category").strip()
            author_f = _q1(qs, "author").strip()
            lang_f = (_q1(qs, "lang") or _q1(qs, "language")).strip().upper()
            sort = _q1(qs, "sort", "updated_desc").strip().lower()
            page = max(1, min(100000, int(_q1(qs, "page", "1") or 1)))
            page_size = max(1, min(100, int(_q1(qs, "page_size", "30") or 30)))

            where_sql, params = _build_books_where(
                q=q,
                kind=kind,
                category=category_f,
                author=author_f,
                lang=lang_f,
                fmt=fmt,
                rating=rating,
                read_status=read_status,
            )

            order_map = {
                "updated_desc": "b.updated_at DESC, b.id DESC",
                "updated_asc": "b.updated_at ASC, b.id ASC",
                "updated": "b.updated_at DESC, b.id DESC",
                "title_asc": "b.title COLLATE NOCASE ASC, b.id ASC",
                "title_desc": "b.title COLLATE NOCASE DESC, b.id DESC",
                "title": "b.title COLLATE NOCASE ASC, b.id ASC",
                "date_desc": "CASE WHEN b.publish_date = '' THEN 1 ELSE 0 END ASC, b.publish_date DESC, b.id DESC",
                "date_asc": "CASE WHEN b.publish_date = '' THEN 1 ELSE 0 END ASC, b.publish_date ASC, b.id ASC",
                "date": "CASE WHEN b.publish_date = '' THEN 1 ELSE 0 END ASC, b.publish_date DESC, b.id DESC",
                "recent": "COALESCE(p.updated_at, 0) DESC, b.updated_at DESC",
                "random": "RANDOM()",
            }
            order_sql = order_map.get(sort, order_map["updated_desc"])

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
                       p.updated_at AS prog_updated_at,
                       shelf_match.shelf_item_id AS shelf_item_id
                FROM books b
                LEFT JOIN user_progress p ON p.book_id = b.id AND p.user_id = ?
                LEFT JOIN (
                    SELECT book_id, MIN(id) AS shelf_item_id
                    FROM shelf_items
                    WHERE user_id = ? AND item_type = 'local' AND book_id IS NOT NULL
                    GROUP BY book_id
                ) shelf_match ON shelf_match.book_id = b.id
                WHERE {where_sql}
                ORDER BY {order_sql}
                LIMIT ? OFFSET ?
                """,
                [uid, uid, *params, page_size, offset],
            ).fetchall()

            items = []
            for r in rows:
                rd = dict(r)
                sid_val = rd.pop("shelf_item_id", None)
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
                items.append(
                    _format_book_row(
                        rd,
                        prog,
                        in_shelf=sid_val is not None,
                        shelf_item_id=int(sid_val) if sid_val is not None else None,
                    )
                )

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
            book_dict = _format_book_row(
                brow,
                dict(prow) if prow else None,
                in_shelf=bool(srow),
                shelf_item_id=int(srow["id"]) if srow else None,
            )
            chapters = []
            for cr in ch_rows:
                cd = dict(cr)
                cd["section"] = "bonus" if cd.get("section") == "bonus" else "main"
                cd["is_solid"] = bool(cd["is_solid"])
                cd.pop("is_downloaded", None)
                chapters.append(cd)
            return json_resp({"ok": True, "book": book_dict, "chapters": chapters})

        m = re.fullmatch(r"/api/library/books/(\d+)/status", path)
        if m and method == "PUT":
            book_id = int(m.group(1))
            data = _parse_json(body)
            st = str(data.get("status") or "").strip().lower()
            if st not in ("unread", "reading", "completed"):
                return err_resp("阅读状态仅支持 unread / reading / completed")
            brow = db.get_conn().execute("SELECT id, chapter_count, page_count FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                return err_resp("图书不存在", 404)
            now = int(time.time())
            with db.write_tx() as conn:
                if st == "unread":
                    conn.execute("DELETE FROM user_progress WHERE user_id = ? AND book_id = ?", (uid, book_id))
                else:
                    existing = conn.execute(
                        "SELECT * FROM user_progress WHERE user_id = ? AND book_id = ?",
                        (uid, book_id),
                    ).fetchone()
                    if existing:
                        conn.execute(
                            "UPDATE user_progress SET status = ?, scroll_pct = ?, updated_at = ? WHERE user_id = ? AND book_id = ?",
                            (
                                st,
                                100.0 if st == "completed" else float(existing["scroll_pct"] or 0.0),
                                now,
                                uid,
                                book_id,
                            ),
                        )
                    else:
                        total_p = max(1, int(brow["page_count"] or 1))
                        conn.execute(
                            """
                            INSERT INTO user_progress (
                                user_id, book_id, chapter_id, chapter_index, chapter_title,
                                page_index, total_pages, scroll_pct, status, updated_at
                            ) VALUES (?, ?, 0, 0, '', ?, ?, ?, ?, ?)
                            """,
                            (
                                uid,
                                book_id,
                                total_p - 1 if st == "completed" else 0,
                                total_p,
                                100.0 if st == "completed" else 0.0,
                                st,
                                now,
                            ),
                        )
            prow = db.get_conn().execute(
                "SELECT * FROM user_progress WHERE user_id = ? AND book_id = ?", (uid, book_id)
            ).fetchone()
            return json_resp({"ok": True, "progress": dict(prow) if prow else None})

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
                # Single-flight guard per cover key so 50 parallel requests never duplicate heavy PDF/archive work
                with thumb_cache.get_key_lock(f"gen:{key}"):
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
                                try:
                                    raw_cov = ebook_engine.read_epub_cover(target_path)
                                except Exception:
                                    raw_cov = None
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
                                thumb_cache.generate_placeholder_cover(key, brow["title"], _format_display_badge(brow["format"]))
                        else:
                            thumb_cache.generate_placeholder_cover(key, brow["title"], _format_display_badge(brow["format"]))
            cover_headers = (
                {"Cache-Control": "private, max-age=31536000, immutable"}
                if qs.get("v")
                else None
            )
            return bin_resp(
                dst.read_bytes(),
                "image/webp",
                cache_max_age=86400,
                etag=_file_etag(dst),
                file_path=str(dst),
                headers=cover_headers,
            )

        # 4. Reader APIs (Image Manga / PDF + Reflowable EPUB / TXT + Bookmarks)
        m = re.fullmatch(r"/api/reader/bookmarks/(\d+)", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            rows = db.get_conn().execute(
                "SELECT * FROM user_bookmarks WHERE user_id = ? AND book_id = ? ORDER BY created_at DESC LIMIT 100",
                (uid, book_id),
            ).fetchall()
            return json_resp({"ok": True, "items": [dict(r) for r in rows]})

        if m and method == "POST":
            book_id = int(m.group(1))
            data = _parse_json(body)
            if not db.get_conn().execute("SELECT 1 FROM books WHERE id = ?", (book_id,)).fetchone():
                return err_resp("图书不存在", 404)
            now = int(time.time())
            with db.write_tx() as wconn:
                cur = wconn.execute(
                    """
                    INSERT INTO user_bookmarks (
                        user_id, book_id, chapter_id, chapter_index, chapter_title,
                        page_index, paragraph_index, scroll_pct, label, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        uid,
                        book_id,
                        int(data.get("chapter_id") or 0),
                        int(data.get("chapter_index") or 0),
                        str(data.get("chapter_title") or "")[:120],
                        max(0, int(data.get("page_index") or 0)),
                        int(data["paragraph_index"]) if data.get("paragraph_index") is not None else -1,
                        max(0.0, min(100.0, float(data.get("scroll_pct") or 0.0))),
                        str(data.get("label") or "")[:120],
                        now,
                    ),
                )
                row = wconn.execute("SELECT * FROM user_bookmarks WHERE id = ?", (int(cur.lastrowid),)).fetchone()
            return json_resp({"ok": True, "item": dict(row)})

        m = re.fullmatch(r"/api/reader/bookmarks/(\d+)/(\d+)", path)
        if m and method == "DELETE":
            book_id, bm_id = int(m.group(1)), int(m.group(2))
            with db.write_tx() as wconn:
                wconn.execute(
                    "DELETE FROM user_bookmarks WHERE id = ? AND book_id = ? AND user_id = ?",
                    (bm_id, book_id, uid),
                )
            return json_resp({"ok": True})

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
                pages = [{"index": i, "name": f"P{i + 1}", "url": f"/api/reader/chapters/{ch_id}/page/{i}"} for i in range(cnt)]
            else:
                names = archive_engine.list_pages(cpath, cfmt)
                pages = [{"index": i, "name": nm, "url": f"/api/reader/chapters/{ch_id}/page/{i}"} for i, nm in enumerate(names)]
            return json_resp({"ok": True, "chapter_id": ch_id, "format": cfmt, "is_solid": bool(crow["is_solid"]), "pages": pages})

        m = re.fullmatch(r"/api/reader/chapters/(\d+)/page/(\d+)", path)
        if m and method == "GET":
            ch_id = int(m.group(1))
            page_idx = int(m.group(2))
            fmt_q = _q1(qs, "fmt", "").strip().lower()
            qual_q = _q1(qs, "quality", "standard").strip().lower()
            want_webp = _q1(qs, "webp", "0") in ("1", "true", "yes")
            if not fmt_q and want_webp:
                fmt_q = "webp"
            crow = db.get_conn().execute("SELECT * FROM chapters WHERE id = ?", (ch_id,)).fetchone()
            if not crow:
                return err_resp("章节不存在", 404)
            cpath = Path(crow["file_path"])
            cfmt = str(crow["format"])
            cache_k = f"{ch_id}:{page_idx}:{int(crow['mtime'] or 0)}"
            transcode_fmt = fmt_q if fmt_q in ("webp", "avif", "jpeg") else ""
            fallback_etag = f'"{thumb_cache.make_key(cache_k + "|" + (transcode_fmt or "raw") + "|" + qual_q)}"'
            key_lock_getter = getattr(thumb_cache, "get_key_lock", None)
            if cfmt == "pdf":
                dpi = max(96, min(240, int(_q1(qs, "dpi", "150") or 150)))
                pdf_cache_key = f"pdf:{cache_k}:{dpi}"
                target_fmt = transcode_fmt or "png"
                pdf_fallback_etag = (
                    f'"{thumb_cache.make_key(pdf_cache_key + "|" + target_fmt + "|" + qual_q)}"'
                )
                lock = (
                    key_lock_getter(f"page:{pdf_cache_key}:{target_fmt}:{qual_q}")
                    if callable(key_lock_getter)
                    else None
                )
                if lock is not None:
                    lock.acquire()
                try:
                    cached = _get_cached_page_compat(
                        pdf_cache_key, fmt=target_fmt, quality_preset=qual_q
                    )
                    if cached is not None:
                        return _cached_page_response(cached, pdf_fallback_etag)
                    raw, mime = ebook_engine.render_pdf_page(cpath, page_idx, dpi=dpi, webp=False)
                    if transcode_fmt:
                        tc_kwargs: dict[str, Any] = {
                            "fmt": transcode_fmt,
                            "quality_preset": qual_q,
                        }
                        if not callable(getattr(thumb_cache, "save_cached_page", None)):
                            tc_kwargs["cache_key"] = pdf_cache_key
                        try:
                            raw, mime = thumb_cache.transcode_page_image(raw, **tc_kwargs)
                        except Exception:
                            pass
                        else:
                            _save_cached_page_compat(
                                pdf_cache_key, raw, fmt=transcode_fmt, quality_preset=qual_q
                            )
                    else:
                        _save_cached_page_compat(
                            pdf_cache_key, raw, fmt="png", quality_preset=qual_q
                        )
                    return bin_resp(raw, mime, cache_max_age=3600, etag=pdf_fallback_etag)
                finally:
                    if lock is not None:
                        lock.release()
            lock = (
                key_lock_getter(f"page:{cache_k}:{transcode_fmt or 'raw'}:{qual_q}")
                if callable(key_lock_getter)
                else None
            )
            if lock is not None:
                lock.acquire()
            try:
                if transcode_fmt:
                    cached = _get_cached_page_compat(
                        cache_k, fmt=transcode_fmt, quality_preset=qual_q
                    )
                    if cached is not None:
                        return _cached_page_response(cached, fallback_etag)
                raw, mime = archive_engine.read_page(cpath, cfmt, page_idx)
                if transcode_fmt and mime != "image/gif":
                    tc_kwargs = {"fmt": transcode_fmt, "quality_preset": qual_q}
                    if not callable(getattr(thumb_cache, "save_cached_page", None)):
                        tc_kwargs["cache_key"] = cache_k
                    try:
                        raw, mime = thumb_cache.transcode_page_image(raw, **tc_kwargs)
                    except Exception:
                        pass
                    else:
                        _save_cached_page_compat(
                            cache_k, raw, fmt=transcode_fmt, quality_preset=qual_q
                        )
                return bin_resp(raw, mime, cache_max_age=3600, etag=fallback_etag)
            finally:
                if lock is not None:
                    lock.release()

        def _resolve_ebook_target(book_id: int, vol_ch_id: int) -> tuple[Path, str, str, int]:
            brow = db.get_conn().execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                raise KeyError("图书不存在")
            bpath = Path(brow["root_path"])
            fmt = str(brow["format"])
            display_title = str(brow["title"])
            if vol_ch_id > 0:
                crow = db.get_conn().execute(
                    "SELECT * FROM chapters WHERE id = ? AND book_id = ?", (vol_ch_id, book_id)
                ).fetchone()
                if not crow:
                    raise KeyError("分卷不存在")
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
            return bpath, fmt, display_title, vol_ch_id

        m = re.fullmatch(r"/api/reader/ebook/(\d+)/toc", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            vol_ch_id = int(_q1(qs, "chapter_id", "0") or 0)
            bpath, fmt, display_title, vol_ch_id = _resolve_ebook_target(book_id, vol_ch_id)
            if fmt == "epub":
                try:
                    info = ebook_engine.parse_epub(bpath)
                except (FileNotFoundError, PermissionError):
                    raise
                except Exception as exc:
                    return err_resp(f"EPUB 文件损坏或解析失败：{exc}", 422)
                toc = [{"index": i, "title": c["title"]} for i, c in enumerate(info.get("chapters") or [])]
            elif fmt == "txt":
                try:
                    chs = ebook_engine.parse_txt_chapters(bpath)
                except (FileNotFoundError, PermissionError):
                    raise
                except Exception as exc:
                    return err_resp(f"TXT 文件读取失败：{exc}", 422)
                toc = [{"index": i, "title": c["title"]} for i, c in enumerate(chs)]
            else:
                return err_resp("该格式不支持流式目录", 400)
            return json_resp({"ok": True, "book_id": book_id, "chapter_id": vol_ch_id, "format": fmt, "title": display_title, "toc": toc})

        m = re.fullmatch(r"/api/reader/ebook/(\d+)/chapter/(\d+)", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            ch_idx = int(m.group(2))
            vol_ch_id = int(_q1(qs, "chapter_id", "0") or 0)
            bpath, fmt, _, vol_ch_id = _resolve_ebook_target(book_id, vol_ch_id)
            if fmt == "epub":
                try:
                    res = ebook_engine.render_epub_chapter(bpath, book_id, ch_idx, volume_chapter_id=vol_ch_id)
                except (FileNotFoundError, PermissionError, IndexError):
                    raise
                except Exception as exc:
                    return err_resp(f"EPUB 文件损坏或解析失败：{exc}", 422)
                return json_resp({"ok": True, **res})
            if fmt == "txt":
                try:
                    chs = ebook_engine.parse_txt_chapters(bpath)
                except (FileNotFoundError, PermissionError):
                    raise
                except Exception as exc:
                    return err_resp(f"TXT 文件读取失败：{exc}", 422)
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

        m = re.fullmatch(r"/api/reader/ebook/(\d+)/search", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            vol_ch_id = int(_q1(qs, "chapter_id", "0") or 0)
            q = _q1(qs, "q").strip()
            bpath, fmt, _, _ = _resolve_ebook_target(book_id, vol_ch_id)
            try:
                hits = ebook_engine.search_ebook_text(bpath, fmt, q, max_hits=60)
            except (FileNotFoundError, PermissionError):
                raise
            except Exception as exc:
                return err_resp(f"电子书解析失败：{exc}", 422)
            return json_resp({"ok": True, "hits": hits})

        m = re.fullmatch(r"/api/reader/epub-asset/(\d+)/(.+)", path)
        if m and method == "GET":
            book_id = int(m.group(1))
            rel = unquote(m.group(2))
            vol_ch_id = int(_q1(qs, "chapter_id", "0") or 0)
            target_path, fmt, _, _ = _resolve_ebook_target(book_id, vol_ch_id)
            if fmt != "epub":
                return err_resp("EPUB 不存在", 404)
            try:
                raw, mime = ebook_engine.read_epub_asset(target_path, rel)
            except (FileNotFoundError, PermissionError):
                raise
            except Exception as exc:
                return err_resp(f"EPUB 文件损坏或解析失败：{exc}", 422)
            return bin_resp(
                raw,
                mime,
                cache_max_age=86400,
                etag=_file_etag(target_path, rel),
            )

        if method == "POST" and path == "/api/reader/progress":
            data = _parse_json(body)
            now = int(time.time())
            book_id = int(data.get("book_id") or 0)
            if book_id <= 0:
                return err_resp("缺少 book_id")
            if not db.get_conn().execute("SELECT 1 FROM books WHERE id = ?", (book_id,)).fetchone():
                return err_resp("图书不存在", 404)
            ch_id = int(data.get("chapter_id") or 0)
            ch_idx = int(data.get("chapter_index") or 0)
            ch_title = str(data.get("chapter_title") or "")[:120]
            page_idx = max(0, int(data.get("page_index") or 0))
            total_pages = max(1, int(data.get("total_pages") or 1))
            scroll_pct = max(0.0, min(100.0, float(data.get("scroll_pct") or 0.0)))
            status = str(data.get("status") or "")
            if status not in ("reading", "completed"):
                status = "completed" if (page_idx + 1 >= total_pages and scroll_pct >= 92.0) else "reading"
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

        # 5. Unified Bookshelf Endpoints (Per-User Isolated)
        if method == "GET" and path == "/api/shelves":
            default_local_sid = db.ensure_default_shelf(uid, "local")
            default_cloud_sid = db.ensure_default_shelf(uid, "cloud")
            scope_filter = _q1(qs, "scope", "").strip().lower()
            if scope_filter and scope_filter not in ("local", "cloud"):
                return err_resp("scope 必须为 local 或 cloud", 400)
            conn = db.get_conn()
            shelf_sql = "SELECT * FROM shelves WHERE user_id = ?"
            shelf_params: list[Any] = [uid]
            if scope_filter:
                shelf_sql += " AND scope = ?"
                shelf_params.append(scope_filter)
            shelf_sql += " ORDER BY sort_order ASC, id ASC"
            shelves = [
                dict(r)
                for r in conn.execute(shelf_sql, shelf_params).fetchall()
            ]
            item_sql = """
                SELECT si.*,
                       s.scope AS shelf_scope,
                       b.title AS local_title, b.author AS local_author, b.kind AS local_kind,
                       b.format AS local_format, b.chapter_count AS local_chapters, b.page_count AS local_pages,
                       b.rating_age AS local_rating, b.lang AS local_lang, b.updated_at AS local_updated_at,
                       COALESCE(cp.chapter_title, p.chapter_title) AS prog_chapter_title,
                       COALESCE(cp.page_index, p.page_index) AS prog_page_index,
                       COALESCE(cp.total_pages, p.total_pages) AS prog_total_pages,
                       COALESCE(cp.status, p.status) AS prog_status
                FROM shelf_items si
                JOIN shelves s ON s.id = si.shelf_id AND s.user_id = si.user_id
                LEFT JOIN books b ON b.id = si.book_id
                LEFT JOIN user_progress p ON p.book_id = si.book_id AND p.user_id = si.user_id
                LEFT JOIN cloud_progress cp ON cp.user_id = si.user_id
                    AND cp.source_id = si.cloud_source_id
                    AND cp.remote_id = si.cloud_remote_id
                WHERE si.user_id = ?
            """
            item_params: list[Any] = [uid]
            if scope_filter:
                item_sql += " AND s.scope = ?"
                item_params.append(scope_filter)
            item_sql += " ORDER BY si.added_at DESC"
            items_rows = conn.execute(item_sql, item_params).fetchall()
            items = []
            for r in items_rows:
                d = dict(r)
                d["track_updates"] = bool(d["track_updates"])
                if d["item_type"] == "local" and d.get("book_id"):
                    d["title"] = d.get("local_title") or d["title"]
                    d["author"] = d.get("local_author") or d["author"]
                    d["format_badge"] = _format_display_badge(str(d.get("local_format") or "dir"))
                    d["cover_url"] = f"/api/library/cover/{d['book_id']}?v={int(d.get('local_updated_at') or 0)}"
                elif d["item_type"] == "cloud":
                    d["format_badge"] = "CLOUD"
                    raw_cov = str(d.get("cover_url") or "")
                    if raw_cov.startswith("/api/suwayomi/image"):
                        d["cover_url"] = raw_cov
                    elif raw_cov.startswith("/api/"):
                        d["cover_url"] = suwayomi_client.make_proxy_image_url(raw_cov)
                    else:
                        d["cover_url"] = raw_cov
                items.append(d)
            return json_resp(
                {
                    "ok": True,
                    "default_shelf_id": default_local_sid,
                    "default_local_shelf_id": default_local_sid,
                    "default_cloud_shelf_id": default_cloud_sid,
                    "shelves": shelves,
                    "items": items,
                }
            )

        if method == "POST" and path == "/api/shelves":
            data = _parse_json(body)
            name = str(data.get("name") or "").strip()
            scope = "cloud" if str(data.get("scope") or "").strip().lower() == "cloud" else "local"
            if not name or len(name) > 40:
                return err_resp("书架名称不能为空且不超过 40 字")
            now = int(time.time())
            with db.write_tx() as conn:
                dup = conn.execute(
                    "SELECT 1 FROM shelves WHERE user_id = ? AND scope = ? AND name = ?",
                    (uid, scope, name),
                ).fetchone()
                if dup:
                    return err_resp("书架名称已存在", 409)
                cur = conn.execute(
                    "INSERT INTO shelves (user_id, name, scope, sort_order, created_at) "
                    "VALUES (?, ?, ?, 10, ?)",
                    (uid, name, scope, now),
                )
                row = conn.execute("SELECT * FROM shelves WHERE id = ?", (int(cur.lastrowid),)).fetchone()
            return json_resp({"ok": True, "shelf": dict(row)})

        m = re.fullmatch(r"/api/shelves/(\d+)", path)
        if m and method == "PUT":
            sid = int(m.group(1))
            data = _parse_json(body)
            name = str(data.get("name") or "").strip()
            if not name or len(name) > 40:
                return err_resp("书架名称不能为空且不超过 40 字")
            with db.write_tx() as conn:
                existing = conn.execute(
                    "SELECT scope FROM shelves WHERE id = ? AND user_id = ?",
                    (sid, uid),
                ).fetchone()
                if not existing:
                    return err_resp("书架分组不存在", 404)
                scope = str(existing["scope"] or "local")
                dup = conn.execute(
                    "SELECT 1 FROM shelves WHERE user_id = ? AND scope = ? AND name = ? AND id != ?",
                    (uid, scope, name, sid),
                ).fetchone()
                if dup:
                    return err_resp("书架名称已存在", 409)
                conn.execute(
                    "UPDATE shelves SET name = ? WHERE id = ? AND user_id = ?",
                    (name, sid, uid),
                )
                row = conn.execute("SELECT * FROM shelves WHERE id = ?", (sid,)).fetchone()
            return json_resp({"ok": True, "shelf": dict(row)})

        if m and method == "DELETE":
            sid = int(m.group(1))
            shelf = db.get_conn().execute(
                "SELECT scope FROM shelves WHERE id = ? AND user_id = ?",
                (sid, uid),
            ).fetchone()
            if not shelf:
                return err_resp("书架分组不存在", 404)
            scope = "cloud" if str(shelf["scope"] or "") == "cloud" else "local"
            default_sid = db.ensure_default_shelf(uid, scope)
            if sid == default_sid:
                return err_resp("默认书架不可删除", 400)
            keep_items = _q1(qs, "delete_items", "") in ("1", "true", "yes")
            with db.write_tx() as conn:
                owned = conn.execute(
                    "SELECT 1 FROM shelves WHERE id = ? AND user_id = ? AND scope = ?",
                    (sid, uid, scope),
                ).fetchone()
                if not owned:
                    return err_resp("书架分组不存在", 404)
                cnt = conn.execute(
                    "SELECT COUNT(1) AS c FROM shelves WHERE user_id = ? AND scope = ?",
                    (uid, scope),
                ).fetchone()["c"]
                if cnt <= 1:
                    return err_resp("至少保留一个书架分组", 400)
                if not keep_items:
                    rows = conn.execute(
                        "SELECT id, item_type, book_id, cloud_source_id, cloud_remote_id, track_updates, "
                        "title, author, cover_url, latest_chapter, known_chapter_count, unread_count, "
                        "last_checked_at, added_at "
                        "FROM shelf_items WHERE shelf_id = ? AND user_id = ? ORDER BY added_at ASC, id ASC",
                        (sid, uid),
                    ).fetchall()
                    default_items = conn.execute(
                        "SELECT id, item_type, book_id, cloud_source_id, cloud_remote_id "
                        "FROM shelf_items WHERE shelf_id = ? AND user_id = ?",
                        (default_sid, uid),
                    ).fetchall()
                    existing_local = {
                        int(r["book_id"])
                        for r in default_items
                        if r["item_type"] == "local" and r["book_id"] is not None
                    }
                    existing_cloud = {
                        (str(r["cloud_source_id"]), str(r["cloud_remote_id"]))
                        for r in default_items
                        if r["item_type"] == "cloud"
                    }
                    for r in rows:
                        if r["item_type"] == "local" and r["book_id"] is not None:
                            bid = int(r["book_id"])
                            if bid in existing_local:
                                conn.execute("DELETE FROM shelf_items WHERE id = ?", (int(r["id"]),))
                                continue
                            existing_local.add(bid)
                        elif r["item_type"] == "cloud":
                            key = (str(r["cloud_source_id"] or ""), str(r["cloud_remote_id"] or ""))
                            if key in existing_cloud:
                                conn.execute("DELETE FROM shelf_items WHERE id = ?", (int(r["id"]),))
                                continue
                            existing_cloud.add(key)
                        conn.execute(
                            "UPDATE shelf_items SET shelf_id = ? WHERE id = ? AND user_id = ?",
                            (default_sid, int(r["id"]), uid),
                        )
                conn.execute("DELETE FROM shelves WHERE id = ? AND user_id = ?", (sid, uid))
            return json_resp({"ok": True})

        if method == "POST" and path == "/api/shelves/items":
            data = _parse_json(body)
            itype = "cloud" if str(data.get("item_type") or "").strip().lower() == "cloud" else "local"
            target_scope = "cloud" if itype == "cloud" else "local"
            shelf_id = int(data.get("shelf_id") or 0) or db.ensure_default_shelf(uid, target_scope)
            srow = db.get_conn().execute(
                "SELECT id, scope FROM shelves WHERE id = ? AND user_id = ?",
                (shelf_id, uid),
            ).fetchone()
            if not srow:
                return err_resp("目标书架不存在", 404)
            if str(srow["scope"] or "") != target_scope:
                return err_resp("本地作品与云端作品不可混放书架", 400)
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
        if m and method == "PUT":
            iid = int(m.group(1))
            data = _parse_json(body)
            current = db.get_conn().execute(
                "SELECT * FROM shelf_items WHERE id = ? AND user_id = ?", (iid, uid)
            ).fetchone()
            if not current:
                return err_resp("书架条目不存在", 404)
            updates: list[str] = []
            params: list[Any] = []
            if "shelf_id" in data:
                target_shelf = int(data.get("shelf_id") or 0)
                srow = db.get_conn().execute(
                    "SELECT id, scope FROM shelves WHERE id = ? AND user_id = ?",
                    (target_shelf, uid),
                ).fetchone()
                if not srow:
                    return err_resp("目标书架不存在", 404)
                item_scope = "cloud" if str(current["item_type"] or "") == "cloud" else "local"
                if str(srow["scope"] or "") != item_scope:
                    return err_resp("本地作品与云端作品不可混放书架", 400)
                updates.append("shelf_id = ?")
                params.append(target_shelf)
            if "track_updates" in data:
                updates.append("track_updates = ?")
                params.append(1 if _as_bool(data.get("track_updates")) else 0)
            if _as_bool(data.get("mark_read")):
                updates.append("unread_count = 0")
            elif "unread_count" in data:
                try:
                    unread_val = max(0, int(data.get("unread_count") or 0))
                except (TypeError, ValueError):
                    return err_resp("unread_count 必须为非负整数")
                updates.append("unread_count = ?")
                params.append(unread_val)
            if updates:
                params.extend([iid, uid])
                with db.write_tx() as conn:
                    conn.execute(
                        f"UPDATE shelf_items SET {', '.join(updates)} "
                        "WHERE id = ? AND user_id = ?",
                        params,
                    )
            updated = db.get_conn().execute(
                "SELECT * FROM shelf_items WHERE id = ? AND user_id = ?", (iid, uid)
            ).fetchone()
            item = dict(updated) if updated else dict(current)
            if item.get("item_type") == "cloud":
                item["track_updates"] = bool(item.get("track_updates"))
            return json_resp({"ok": True, "item": item})
        if m and method == "DELETE":
            iid = int(m.group(1))
            with db.write_tx() as conn:
                conn.execute("DELETE FROM shelf_items WHERE id = ? AND user_id = ?", (iid, uid))
            return json_resp({"ok": True})

        if method == "POST" and path == "/api/shelves/check-updates":
            result = scheduler.check_cloud_shelf_updates(user_id=uid)
            return json_resp({"ok": True, **result})

        # 8. Settings (read — merges per-user display/reader prefs!)
        if method == "GET" and path == "/api/settings":
            s = db.get_settings()
            merged = _merge_user_settings(s, user.get("prefs") or {}, is_admin)
            if not is_admin:
                return json_resp({"ok": True, "settings": merged, "is_admin": False})
            _mask_admin_settings(merged, s)
            return json_resp(
                {
                    "ok": True,
                    "settings": merged,
                    "cache": thumb_cache.get_cache_stats(),
                    "scan": scanner.get_scan_status(),
                    "scrape": meta_scraper.get_scrape_status(),
                    "suwayomi": suwayomi_manager.get_status(),
                    "is_admin": True,
                }
            )

        # ================== ADMIN-ONLY ROUTES (/api/admin/*) ==================
        if method == "POST" and path == "/api/admin/scan":
            data = _parse_json(body)
            st = scanner.start_scan_async(
                force=bool(data.get("force", False)),
                scrape_after=bool(data.get("scrape", False)),
            )
            _watch_scan_notify(int(st.get("started_at") or 0))
            return json_resp({"ok": True, "scan": st})

        if method == "GET" and path == "/api/admin/scan/status":
            return json_resp({"ok": True, **scanner.get_scan_status()})

        if method == "POST" and path == "/api/admin/scrape/missing":
            data = _parse_json(body)
            limit = max(1, min(1000, int(data.get("limit") or 300)))
            st = meta_scraper.start_scrape_missing_async(limit=limit)
            return json_resp({"ok": True, "scrape": st})

        if method == "GET" and path == "/api/admin/scrape/status":
            return json_resp({"ok": True, **meta_scraper.get_scrape_status()})

        m = re.fullmatch(r"/api/admin/books/(\d+)", path)
        if m and method == "PUT":
            book_id = int(m.group(1))
            data = _parse_json(body)
            conn = db.get_conn()
            brow = conn.execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            if not brow:
                return err_resp("图书不存在", 404)
            def _book_field(key: str) -> str:
                if key not in data:
                    return str(brow[key] or "").strip()
                val = data.get(key)
                return "" if val is None else str(val).strip()

            title = _book_field("title") or brow["title"]
            author = _book_field("author")
            desc = _book_field("description")
            publisher = _book_field("publisher")
            isbn = _book_field("isbn")
            publish_date = _book_field("publish_date")
            lang = _book_field("lang").upper()
            rating_age = _book_field("rating_age").lower()
            if rating_age not in ("all", "r15", "r18"):
                rating_age = "all"
            category = _book_field("category")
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
                        rating_age = ?, publisher = ?, isbn = ?, publish_date = ?,
                        lang = ?, category = ?, manual_override = 1, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        title,
                        author,
                        desc,
                        json.dumps(tags_list[:20], ensure_ascii=False),
                        rating_age,
                        publisher,
                        isbn,
                        publish_date,
                        lang,
                        category,
                        now,
                        book_id,
                    ),
                )
                db.sync_book_fts(wconn, book_id)
            updated = db.get_conn().execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
            return json_resp({"ok": True, "book": _format_book_row(updated)})

        if method == "PUT" and path == "/api/admin/settings":
            data = _parse_json(body)
            data.pop("ntfy_url", None)
            if data.get("suwayomi_auth_pass") == "__KEEP__":
                data["suwayomi_auth_pass"] = str(db.get_settings().get("suwayomi_auth_pass") or "")
            if data.get("mail_password") in ("__KEEP__", "********"):
                data.pop("mail_password", None)
            if "notify_channel" in data:
                ch = str(data.get("notify_channel") or "").strip().lower()
                data["notify_channel"] = ch if ch in ("ntfy", "email") else "ntfy"
            if "mail_security" in data:
                sec = str(data.get("mail_security") or "").strip().lower()
                data["mail_security"] = sec if sec in ("none", "starttls", "ssl") else "none"
            if "proxy_url" in data and str(data["proxy_url"]).strip():
                http_client.validate_proxy_url(str(data["proxy_url"]))
            if "page_size" in data:
                ps = int(data["page_size"])
                if ps not in (30, 50, 80, 100):
                    data["page_size"] = 30
            if "browse_layout" in data and data["browse_layout"] not in ("pagination", "waterfall"):
                data["browse_layout"] = "pagination"
            if "transcode_quality" in data and data["transcode_quality"] not in ("standard", "high", "lossless"):
                data["transcode_quality"] = "standard"
            if "thumb_cache_max_mb" in data:
                try:
                    tcm = int(data["thumb_cache_max_mb"])
                except (TypeError, ValueError):
                    tcm = 512
                data["thumb_cache_max_mb"] = max(32, min(65536, tcm))
            if "library_roots" in data and isinstance(data["library_roots"], list):
                cleaned_roots = []
                for item in data["library_roots"]:
                    if not isinstance(item, dict):
                        continue
                    p = str(item.get("path") or "").strip()
                    if not p:
                        continue
                    cleaned_roots.append(
                        {
                            "path": p,
                            "kind_hint": str(item.get("kind_hint") or "auto").strip().lower(),
                            "structure": str(item.get("structure") or "auto").strip().lower(),
                        }
                    )
                data["library_roots"] = cleaned_roots
            updated = db.update_settings(data)
            reconcile_keys = (
                "cloud_enabled",
                "suwayomi_auto_download",
                "suwayomi_port",
                "suwayomi_external_url",
                "suwayomi_auth_user",
                "suwayomi_auth_pass",
                "suwayomi_github_mirror",
                "proxy_enabled",
                "proxy_url",
            )
            if any(k in data for k in reconcile_keys):
                try:
                    suwayomi_manager.reconcile_with_settings(updated)
                except Exception:
                    pass
            merged = _merge_user_settings(updated, user.get("prefs") or {}, True)
            _mask_admin_settings(merged, updated)
            return json_resp(
                {
                    "ok": True,
                    "settings": merged,
                    "suwayomi": suwayomi_manager.get_status(),
                }
            )

        if method == "POST" and path == "/api/admin/ntfy/test":
            data = _parse_json(body)
            draft_keys = (
                "notify_channel",
                "ntfy_host",
                "ntfy_base",
                "ntfy_topic",
                "ntfy_token",
                "mail_to",
                "mail_relay_host",
                "mail_from",
                "mail_security",
                "mail_username",
                "mail_password",
                "mail_subject_prefix",
            )
            draft = {k: data[k] for k in draft_keys if k in data}
            ok, msg = notify.test_ntfy(draft)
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

        # Admin Multi-User RBAC Management (with rename, password reset, role toggle & last-admin guard)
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
        if m and method == "PUT":
            target_id = int(m.group(1))
            data = _parse_json(body)
            updated_u, rotated = auth.admin_update_user(
                target_id,
                username=str(data["username"]) if "username" in data and data["username"] is not None else None,
                password=str(data["password"]) if "password" in data and data["password"] is not None else None,
                is_admin=bool(data["is_admin"]) if "is_admin" in data and data["is_admin"] is not None else None,
            )
            hdrs: dict[str, str] = {}
            if rotated and target_id == uid:
                hdrs["Set-Cookie"] = auth.make_set_cookie(auth.issue_token(updated_u), secure=is_https)
            return json_resp({"ok": True, "user": updated_u}, headers=hdrs)

        if m and method == "DELETE":
            target_id = int(m.group(1))
            auth.admin_delete_user(target_id, uid)
            return json_resp({"ok": True})

        return err_resp(f"未找到接口: {method} {path}", 404)

    except KeyError as exc:
        return err_resp(str(exc).strip("'"), 404)
    except PermissionError as exc:
        return err_resp(str(exc), 403)
    except sqlite3.IntegrityError:
        return err_resp("数据冲突：记录已存在", 409)
    except (ValueError, IndexError, TypeError, OverflowError) as exc:
        return err_resp(str(exc), 400)
    except FileNotFoundError as exc:
        return err_resp(str(exc), 404)
    except Exception as exc:
        return err_resp(f"服务器内部错误: {exc}", 500)
