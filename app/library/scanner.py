import json
import os
import threading
import time
from pathlib import Path
from typing import Any

from .. import config, db
from ..core import thumb_cache
from . import archive_engine, ebook_engine

_scan_lock = threading.Lock()
_scan_state: dict[str, Any] = {
    "running": False,
    "started_at": 0,
    "finished_at": 0,
    "scanned": 0,
    "added": 0,
    "updated": 0,
    "removed": 0,
    "errors": [],
}


def get_scan_status() -> dict[str, Any]:
    with _scan_lock:
        return dict(_scan_state)


def _dir_size(path: Path) -> int:
    total = 0
    for root, _, files in os.walk(path):
        for fn in files:
            try:
                total += os.path.getsize(os.path.join(root, fn))
            except OSError:
                pass
    return total


def _is_r18_hint(path_str: str) -> bool:
    low = path_str.lower()
    return any(tok in low for tok in ("[r18]", "(r18)", "r-18", "nsfw", "成人", "18禁"))


def _upsert_book_and_chapters(
    *,
    kind: str,
    fmt: str,
    title: str,
    author: str,
    description: str,
    tags: list[str],
    rating_age: str,
    root_path: str,
    dir_mtime: float,
    size_bytes: int,
    chapters_data: list[dict[str, Any]],
    cover_bytes: bytes | None,
) -> str:
    now = int(time.time())
    conn = db.get_conn()
    existing = conn.execute("SELECT * FROM books WHERE root_path = ?", (root_path,)).fetchone()
    cover_key = thumb_cache.make_key(f"book:{root_path}")
    cover_dst = thumb_cache.thumb_path_for(cover_key)

    if cover_bytes:
        try:
            thumb_cache.save_cover_bytes(cover_key, cover_bytes)
        except Exception:
            if not cover_dst.exists():
                thumb_cache.generate_placeholder_cover(cover_key, title, fmt)
    elif not cover_dst.exists():
        thumb_cache.generate_placeholder_cover(cover_key, title, fmt)

    total_pages = sum(int(c.get("page_count") or 0) for c in chapters_data)
    ch_count = len(chapters_data)

    with db.write_tx() as wconn:
        if existing:
            book_id = int(existing["id"])
            manual = bool(existing["manual_override"])
            wconn.execute(
                """
                UPDATE books
                SET kind = ?, format = ?,
                    title = CASE WHEN ? = 1 THEN title ELSE ? END,
                    author = CASE WHEN ? = 1 THEN author ELSE ? END,
                    description = CASE WHEN ? = 1 THEN description ELSE ? END,
                    tags_json = CASE WHEN ? = 1 THEN tags_json ELSE ? END,
                    rating_age = CASE WHEN ? = 1 THEN rating_age ELSE ? END,
                    dir_mtime = ?, cover_hash = ?, chapter_count = ?, page_count = ?, size_bytes = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    kind,
                    fmt,
                    1 if manual else 0,
                    title,
                    1 if manual else 0,
                    author,
                    1 if manual else 0,
                    description,
                    1 if manual else 0,
                    json.dumps(tags, ensure_ascii=False),
                    1 if manual else 0,
                    rating_age,
                    dir_mtime,
                    cover_key,
                    ch_count,
                    total_pages,
                    size_bytes,
                    now,
                    book_id,
                ),
            )
            wconn.execute("DELETE FROM chapters WHERE book_id = ?", (book_id,))
            action = "updated"
        else:
            cur = wconn.execute(
                """
                INSERT INTO books (
                    kind, format, title, original_title, author, description, tags_json,
                    rating_age, region, status, root_path, dir_mtime, cover_path, cover_hash,
                    chapter_count, page_count, size_bytes, manual_override, source_type, created_at, updated_at
                ) VALUES (?, ?, ?, '', ?, ?, ?, ?, '', 'completed', ?, ?, '', ?, ?, ?, ?, 0, 'local', ?, ?)
                """,
                (
                    kind,
                    fmt,
                    title,
                    author,
                    description,
                    json.dumps(tags, ensure_ascii=False),
                    rating_age,
                    root_path,
                    dir_mtime,
                    cover_key,
                    ch_count,
                    total_pages,
                    size_bytes,
                    now,
                    now,
                ),
            )
            book_id = int(cur.lastrowid)
            action = "added"

        for idx, ch in enumerate(chapters_data):
            wconn.execute(
                """
                INSERT INTO chapters (
                    book_id, title, chapter_num, sort_order, file_path, format,
                    page_count, size_bytes, mtime, is_solid, remote_id, is_downloaded, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 1, ?)
                """,
                (
                    book_id,
                    ch["title"],
                    float(ch.get("chapter_num", idx + 1)),
                    idx,
                    ch["file_path"],
                    ch["format"],
                    int(ch.get("page_count") or 0),
                    int(ch.get("size_bytes") or 0),
                    float(ch.get("mtime") or 0),
                    1 if ch.get("is_solid") else 0,
                    now,
                ),
            )
    return action


def _extract_cover_from_chapter(ch_path: Path, ch_fmt: str) -> bytes | None:
    try:
        raw, _ = archive_engine.read_page(ch_path, ch_fmt, 0)
        return raw
    except Exception:
        return None


def _scan_single_file(file_path: Path, force: bool, seen_paths: set[str]) -> str | None:
    ext = file_path.suffix.lower()
    if ext not in config.ARCHIVE_EXTS and ext not in config.EBOOK_EXTS:
        return None

    rp = str(file_path.resolve())
    seen_paths.add(rp)
    st = file_path.stat()
    existing = db.get_conn().execute(
        "SELECT dir_mtime, size_bytes FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if existing and not force and abs(float(existing["dir_mtime"]) - st.st_mtime) < 0.5 and int(existing["size_bytes"]) == st.st_size:
        return None

    fmt = ext.lstrip(".")
    title = file_path.stem
    author = ""
    description = ""
    tags: list[str] = []
    rating_age = "r18" if _is_r18_hint(rp) else "all"
    cover_bytes: bytes | None = None
    chapters_data: list[dict[str, Any]] = []

    if ext in config.ARCHIVE_EXTS:
        kind = "manga"
        ci = archive_engine.read_comic_info(file_path, fmt)
        title = ci.get("title") or title
        author = ci.get("author") or ""
        description = ci.get("description") or ""
        tags = ci.get("tags") or []
        if ci.get("rating_age"):
            rating_age = ci["rating_age"]
        pages = archive_engine.list_pages(file_path, fmt)
        if not pages:
            return None
        solid = archive_engine.is_solid_archive(file_path, fmt)
        cover_bytes = _extract_cover_from_chapter(file_path, fmt)
        chapters_data.append(
            {
                "title": title,
                "chapter_num": 1.0,
                "file_path": rp,
                "format": fmt,
                "page_count": len(pages),
                "size_bytes": st.st_size,
                "mtime": st.st_mtime,
                "is_solid": solid,
            }
        )
    elif ext == ".epub":
        kind = "ebook"
        info = ebook_engine.parse_epub(file_path)
        title = info.get("title") or title
        author = info.get("author") or ""
        description = info.get("description") or ""
        tags = info.get("tags") or []
        cover_bytes = ebook_engine.read_epub_cover(file_path)
        epub_chs = info.get("chapters") or [{"title": "正文", "member": ""}]
        for idx, c in enumerate(epub_chs):
            chapters_data.append(
                {
                    "title": c["title"],
                    "chapter_num": float(idx + 1),
                    "file_path": rp,
                    "format": "epub",
                    "page_count": 1,
                    "size_bytes": st.st_size,
                    "mtime": st.st_mtime,
                    "is_solid": False,
                }
            )
    elif ext == ".pdf":
        kind = "ebook"
        pcount = ebook_engine.pdf_page_count(file_path)
        try:
            cover_bytes, _ = ebook_engine.render_pdf_page(file_path, 0, dpi=96, webp=False)
        except Exception:
            cover_bytes = None
        chapters_data.append(
            {
                "title": title,
                "chapter_num": 1.0,
                "file_path": rp,
                "format": "pdf",
                "page_count": pcount,
                "size_bytes": st.st_size,
                "mtime": st.st_mtime,
                "is_solid": False,
            }
        )
    elif ext == ".txt":
        kind = "ebook"
        txt_chs = ebook_engine.parse_txt_chapters(file_path)
        for idx, c in enumerate(txt_chs):
            chapters_data.append(
                {
                    "title": c["title"],
                    "chapter_num": float(idx + 1),
                    "file_path": rp,
                    "format": "txt",
                    "page_count": 1,
                    "size_bytes": st.st_size,
                    "mtime": st.st_mtime,
                    "is_solid": False,
                }
            )
    else:
        return None

    return _upsert_book_and_chapters(
        kind=kind,
        fmt=fmt,
        title=title,
        author=author,
        description=description,
        tags=tags,
        rating_age=rating_age,
        root_path=rp,
        dir_mtime=st.st_mtime,
        size_bytes=st.st_size,
        chapters_data=chapters_data,
        cover_bytes=cover_bytes,
    )


def _scan_manga_series_dir(series_dir: Path, force: bool, seen_paths: set[str]) -> str | None:
    rp = str(series_dir.resolve())
    direct_imgs = [p for p in series_dir.iterdir() if p.is_file() and archive_engine.is_image_name(p.name)]
    child_archives = [p for p in series_dir.iterdir() if p.is_file() and p.suffix.lower() in config.ARCHIVE_EXTS]
    child_dirs = [p for p in series_dir.iterdir() if p.is_dir() and not p.name.startswith(".")]
    chapter_subdirs = [
        d for d in child_dirs
        if any(f.is_file() and archive_engine.is_image_name(f.name) for f in d.iterdir())
    ]

    if not direct_imgs and not child_archives and not chapter_subdirs:
        return None

    seen_paths.add(rp)
    # Compute composite mtime across series dir and direct children
    mtimes = [series_dir.stat().st_mtime]
    for p in child_archives + chapter_subdirs:
        try:
            mtimes.append(p.stat().st_mtime)
        except OSError:
            pass
    comp_mtime = max(mtimes)
    existing = db.get_conn().execute(
        "SELECT dir_mtime FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if existing and not force and abs(float(existing["dir_mtime"]) - comp_mtime) < 0.5:
        return None

    chapters_data: list[dict[str, Any]] = []
    if direct_imgs:
        chapters_data.append(
            {
                "title": series_dir.name,
                "chapter_num": 1.0,
                "file_path": rp,
                "format": "dir",
                "page_count": len(direct_imgs),
                "size_bytes": sum(p.stat().st_size for p in direct_imgs),
                "mtime": series_dir.stat().st_mtime,
                "is_solid": False,
            }
        )

    sub_items: list[tuple[str, Path, str]] = []
    for d in chapter_subdirs:
        sub_items.append((d.name, d, "dir"))
    for a in child_archives:
        sub_items.append((a.stem, a, a.suffix.lower().lstrip(".")))
    sub_items.sort(key=lambda x: archive_engine.natural_sort_key(x[0]))

    for idx, (ch_title, ch_path, ch_fmt) in enumerate(sub_items):
        pages = archive_engine.list_pages(ch_path, ch_fmt)
        if not pages:
            continue
        ch_st = ch_path.stat()
        chapters_data.append(
            {
                "title": ch_title,
                "chapter_num": archive_engine.extract_chapter_number(ch_title, float(idx + 1)),
                "file_path": str(ch_path.resolve()),
                "format": ch_fmt,
                "page_count": len(pages),
                "size_bytes": _dir_size(ch_path) if ch_fmt == "dir" else ch_st.st_size,
                "mtime": ch_st.st_mtime,
                "is_solid": archive_engine.is_solid_archive(ch_path, ch_fmt),
            }
        )

    if not chapters_data:
        return None

    ci = archive_engine.read_comic_info(series_dir, "dir")
    if not ci and sub_items:
        ci = archive_engine.read_comic_info(sub_items[0][1], sub_items[0][2])

    title = ci.get("title") or series_dir.name
    author = ci.get("author") or ""
    description = ci.get("description") or ""
    tags = ci.get("tags") or []
    rating_age = ci.get("rating_age") or ("r18" if _is_r18_hint(rp) else "all")

    # Prefer cover.jpg/cover.png in series root, else first chapter page 0
    cover_bytes: bytes | None = None
    for cand_name in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg"):
        cp = series_dir / cand_name
        if cp.is_file():
            try:
                cover_bytes = cp.read_bytes()
                break
            except OSError:
                pass
    if not cover_bytes:
        first_ch = chapters_data[0]
        cover_bytes = _extract_cover_from_chapter(Path(first_ch["file_path"]), first_ch["format"])

    primary_fmt = "dir" if any(c["format"] == "dir" for c in chapters_data) else chapters_data[0]["format"]
    total_size = sum(int(c["size_bytes"]) for c in chapters_data)
    return _upsert_book_and_chapters(
        kind="manga",
        fmt=primary_fmt,
        title=title,
        author=author,
        description=description,
        tags=tags,
        rating_age=rating_age,
        root_path=rp,
        dir_mtime=comp_mtime,
        size_bytes=total_size,
        chapters_data=chapters_data,
        cover_bytes=cover_bytes,
    )


def _walk_library(root: Path, depth: int, max_depth: int, force: bool, seen: set[str], stats: dict[str, Any]) -> None:
    if depth > max_depth or not root.exists() or not root.is_dir():
        return
    try:
        entries = sorted(root.iterdir(), key=lambda p: archive_engine.natural_sort_key(p.name))
    except OSError as exc:
        stats["errors"].append(f"{root}: {exc}")
        return

    for entry in entries:
        if entry.name.startswith("."):
            continue
        try:
            if entry.is_file():
                res = _scan_single_file(entry, force, seen)
                stats["scanned"] += 1
                if res == "added":
                    stats["added"] += 1
                elif res == "updated":
                    stats["updated"] += 1
            elif entry.is_dir():
                # Check if this directory is itself a manga series folder or a category container
                has_direct_imgs = any(f.is_file() and archive_engine.is_image_name(f.name) for f in entry.iterdir())
                has_ebooks = any(f.is_file() and f.suffix.lower() in config.EBOOK_EXTS for f in entry.iterdir())
                child_dirs = [d for d in entry.iterdir() if d.is_dir() and not d.name.startswith(".")]
                child_archives = [f for f in entry.iterdir() if f.is_file() and f.suffix.lower() in config.ARCHIVE_EXTS]
                has_chapter_subdirs = bool(child_dirs) and all(
                    any(f.is_file() and archive_engine.is_image_name(f.name) for f in d.iterdir())
                    for d in child_dirs
                )
                if has_direct_imgs or (has_chapter_subdirs and not has_ebooks) or (child_archives and not child_dirs and not has_ebooks):
                    res = _scan_manga_series_dir(entry, force, seen)
                    stats["scanned"] += 1
                    if res == "added":
                        stats["added"] += 1
                    elif res == "updated":
                        stats["updated"] += 1
                else:
                    _walk_library(entry, depth + 1, max_depth, force, seen, stats)
        except Exception as exc:
            stats["errors"].append(f"{entry.name}: {exc}")


def run_scan(force: bool = False) -> dict[str, Any]:
    with _scan_lock:
        if _scan_state["running"]:
            return dict(_scan_state)
        _scan_state.update(
            {
                "running": True,
                "started_at": int(time.time()),
                "scanned": 0,
                "added": 0,
                "updated": 0,
                "removed": 0,
                "errors": [],
            }
        )

    stats: dict[str, Any] = {"scanned": 0, "added": 0, "updated": 0, "removed": 0, "errors": []}
    try:
        settings = db.get_settings()
        lib_root = Path(str(settings.get("library_root") or config.LIBRARY_DIR)).resolve()
        max_depth = max(1, min(8, int(settings.get("scan_depth") or 4)))
        seen: set[str] = set()

        if lib_root.exists():
            _walk_library(lib_root, 0, max_depth, force, seen, stats)
            # Prune local books whose root_path no longer exists under library_root
            rows = db.get_conn().execute(
                "SELECT id, root_path FROM books WHERE source_type = 'local'"
            ).fetchall()
            to_delete = [int(r["id"]) for r in rows if r["root_path"] not in seen and not Path(r["root_path"]).exists()]
            if to_delete:
                with db.write_tx() as wconn:
                    for bid in to_delete:
                        wconn.execute("DELETE FROM books WHERE id = ?", (bid,))
                stats["removed"] = len(to_delete)
        else:
            stats["errors"].append(f"书库根目录不存在: {lib_root}")
        thumb_cache.trim_thumb_cache()
    except Exception as exc:
        stats["errors"].append(str(exc))
    finally:
        with _scan_lock:
            _scan_state.update(
                {
                    "running": False,
                    "finished_at": int(time.time()),
                    "scanned": stats["scanned"],
                    "added": stats["added"],
                    "updated": stats["updated"],
                    "removed": stats["removed"],
                    "errors": stats["errors"][:20],
                }
            )
            result = dict(_scan_state)
    return result


def start_scan_async(force: bool = False) -> dict[str, Any]:
    with _scan_lock:
        if _scan_state["running"]:
            return dict(_scan_state)
    t = threading.Thread(target=run_scan, args=(force,), daemon=True, name="library-scanner")
    t.start()
    time.sleep(0.05)
    return get_scan_status()


def scan_single_path(path: Path) -> None:
    seen: set[str] = set()
    if path.is_file():
        _scan_single_file(path, True, seen)
    elif path.is_dir():
        _scan_manga_series_dir(path, True, seen)
