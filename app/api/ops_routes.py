from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import shutil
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
