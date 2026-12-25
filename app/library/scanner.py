import json
import os
import re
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

_LANG_MAP = {"C": "ZH", "J": "JA", "E": "EN"}
_LANG_TAG = {"ZH": "中文", "JA": "日文", "EN": "英文"}

# Manga work naming: C-AUTHOR-单行本-200101-Title
_MANGA_NAME_RE = re.compile(
    r"^(C|J|E)-([^-]+)-(单行本|同人志|合同本|商业志|同人CG|FANBOX|画集|短篇|杂志|图集)-(\d{6})-(.+)$"
)
# Manga pack naming: AUTHOR-FANBOX-IMG / AUTHOR-MISC-IMG
_MANGA_PACK_RE = re.compile(r"^([^-]+)-(FANBOX|MISC|PIXIV)-IMG$", re.I)
# Fiction series naming: G-J-AUTHOR-SeriesTitle or G-E-SERIES
_FICTION_SERIES_RE = re.compile(r"^(G|R-15|R-18|R)-(C|J|E)-(.+)$")
# Flat ebook naming: Subcategory-Author-Title or Subcategory-Author-2026-Title
_FLAT_BOOK_RE = re.compile(r"^([^-]+)-([^-]+)-(?:(\d{4})-)?(.+)$")
# Category folder naming: ACADEMIC-Category -> Category
_CAT_PREFIX_RE = re.compile(r"^[A-Z0-9_]+-(.+)$")
# Sidecar poster naming: <stem>-POSTER.jpg
_POSTER_SUFFIX_RE = re.compile(r"^(.*)-poster$", re.I)
# Collection container naming: AUTHOR-合集 / #MISC-合集
_COLLECTION_DIR_RE = re.compile(r"^(.+)-合集$")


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


def _clean_category_name(dirname: str) -> str:
    m = _CAT_PREFIX_RE.match(dirname.strip())
    return m.group(1).strip() if m else dirname.strip()


def _detect_rating_from_path(name: str, path_str: str) -> str:
    low_name = name.lower()
    low_path = path_str.lower()
    if low_name.startswith("r-18-") or any(tok in low_path for tok in ("[r18]", "(r18)", "r-18", "nsfw", "18禁")):
        return "r18"
    if low_name.startswith("r-15-") or "r-15" in low_path:
        return "r15"
    if low_name.startswith("g-"):
        return "all"
    return "all"


def parse_manga_work_name(name: str, collection: str = "") -> dict[str, Any]:
    out: dict[str, Any] = {
        "title": name,
        "author": "" if collection.startswith("#") else collection,
        "category": "",
        "lang": "",
        "publish_date": "",
        "tags": [],
        "rating_age": _detect_rating_from_path(name, name),
    }
    m = _MANGA_NAME_RE.match(name)
    if m:
        lang_code, author, genre, yymmdd, title = m.groups()
        lang = _LANG_MAP.get(lang_code, "")
        yy = int(yymmdd[:2])
        year = 2000 + yy if yy <= 79 else 1900 + yy
        pub = f"{year:04d}-{yymmdd[2:4]}-{yymmdd[4:6]}"
        tags = [genre]
        if lang in _LANG_TAG:
            tags.append(_LANG_TAG[lang])
        out.update(
            {
                "title": title.strip(),
                "author": author.strip(),
                "category": genre.strip(),
                "lang": lang,
                "publish_date": pub,
                "tags": tags,
            }
        )
        return out

    m2 = _MANGA_PACK_RE.match(name)
    if m2:
        author, pack_type = m2.groups()
        pt = pack_type.upper()
        out.update(
            {
                "title": f"{author.strip()} {pt} 图集",
                "author": author.strip(),
                "category": pt,
                "tags": [pt],
            }
        )
        return out

    return out


def parse_ebook_name(stem: str, category: str = "", is_series: bool = False) -> dict[str, Any]:
    out: dict[str, Any] = {
        "title": stem,
        "author": "",
        "category": category,
        "lang": "",
        "publish_date": "",
        "tags": [],
        "rating_age": _detect_rating_from_path(stem, stem),
    }
    if is_series:
        m = _FICTION_SERIES_RE.match(stem)
        if m:
            rating_tok, lang_code, rest = m.groups()
            lang = _LANG_MAP.get(lang_code, "")
            rating = "r18" if rating_tok == "R-18" else ("r15" if rating_tok in ("R-15", "R") else "all")
            author = ""
            title = rest.strip()
            if "-" in rest:
                p_author, p_title = rest.split("-", 1)
                if p_author.strip() and p_title.strip():
                    author = p_author.strip()
                    title = p_title.strip()
            tags = [category] if category else []
            if lang in _LANG_TAG:
                tags.append(_LANG_TAG[lang])
            out.update(
                {
                    "title": title,
                    "author": author,
                    "lang": lang,
                    "rating_age": rating,
                    "tags": list(dict.fromkeys(tags)),
                }
            )
            return out

    m2 = _FLAT_BOOK_RE.match(stem)
    if m2:
        subcat, author, year, title = m2.groups()
        tags = []
        if subcat.strip() and subcat.strip() != category:
            tags.append(subcat.strip())
        if year:
            out["publish_date"] = year
        out.update(
            {
                "title": title.strip(),
                "author": author.strip(),
                "tags": tags,
            }
        )
    return out


def _find_sidecar_poster_path(file_path: Path) -> str:
    stem = file_path.stem
    parent = file_path.parent
    for ext in (".jpg", ".jpeg", ".png", ".webp"):
        for suffix in ("-POSTER", "-poster", ".poster"):
            cand = parent / f"{stem}{suffix}{ext}"
            if cand.is_file():
                return str(cand.resolve())
    return ""


def _is_sidecar_poster_file(path: Path) -> bool:
    if path.suffix.lower() not in config.IMAGE_EXTS:
        return False
    return bool(_POSTER_SUFFIX_RE.match(path.stem))


def _upsert_book_and_chapters(
    *,
    kind: str,
    fmt: str,
    title: str,
    original_title: str,
    author: str,
    description: str,
    tags: list[str],
    rating_age: str,
    library_name: str,
    category: str,
    collection: str,
    lang: str,
    publish_date: str,
    is_multi_volume: bool,
    root_path: str,
    cover_path: str,
    dir_mtime: float,
    size_bytes: int,
    chapters_data: list[dict[str, Any]],
) -> str:
    now = int(time.time())
    conn = db.get_conn()
    existing = conn.execute("SELECT * FROM books WHERE root_path = ?", (root_path,)).fetchone()
    cover_key = thumb_cache.make_key(f"book:{root_path}")

    total_pages = sum(int(c.get("page_count") or 0) for c in chapters_data)
    ch_count = len(chapters_data)
    clean_tags = list(dict.fromkeys([t for t in tags if t]))[:16]

    with db.write_tx() as wconn:
        if existing:
            book_id = int(existing["id"])
            manual = bool(existing["manual_override"])
            wconn.execute(
                """
                UPDATE books
                SET kind = ?, format = ?,
                    title = CASE WHEN ? = 1 THEN title ELSE ? END,
                    original_title = ?,
                    author = CASE WHEN ? = 1 THEN author ELSE ? END,
                    description = CASE WHEN ? = 1 THEN description ELSE ? END,
                    tags_json = CASE WHEN ? = 1 THEN tags_json ELSE ? END,
                    rating_age = CASE WHEN ? = 1 THEN rating_age ELSE ? END,
                    library_name = ?,
                    category = CASE WHEN ? = 1 AND category != '' THEN category ELSE ? END,
                    collection = ?,
                    lang = ?,
                    publish_date = ?,
                    is_multi_volume = ?,
                    dir_mtime = ?, cover_path = ?, cover_hash = ?, chapter_count = ?, page_count = ?, size_bytes = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    kind,
                    fmt,
                    1 if manual else 0,
                    title,
                    original_title,
                    1 if manual else 0,
                    author,
                    1 if manual else 0,
                    description,
                    1 if manual else 0,
                    json.dumps(clean_tags, ensure_ascii=False),
                    1 if manual else 0,
                    rating_age,
                    library_name,
                    1 if manual else 0,
                    category,
                    collection,
                    lang,
                    publish_date,
                    1 if is_multi_volume else 0,
                    dir_mtime,
                    cover_path,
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
                    chapter_count, page_count, size_bytes, manual_override, source_type,
                    library_name, category, collection, lang, publish_date, is_multi_volume,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'completed', ?, ?, ?, ?, ?, ?, ?, 0, 'local', ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    kind,
                    fmt,
                    title,
                    original_title,
                    author,
                    description,
                    json.dumps(clean_tags, ensure_ascii=False),
                    rating_age,
                    root_path,
                    dir_mtime,
                    cover_path,
                    cover_key,
                    ch_count,
                    total_pages,
                    size_bytes,
                    library_name,
                    category,
                    collection,
                    lang,
                    publish_date,
                    1 if is_multi_volume else 0,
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


def _scan_single_file(
    file_path: Path,
    force: bool,
    seen_paths: set[str],
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
    kind_hint: str = "auto",
) -> str | None:
    ext = file_path.suffix.lower()
    if ext not in config.ARCHIVE_EXTS and ext not in config.EBOOK_EXTS:
        return None

    rp = str(file_path.resolve())
    seen_paths.add(rp)
    st = file_path.stat()
    existing = db.get_conn().execute(
        "SELECT dir_mtime, size_bytes, library_name, category, collection FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if (
        existing
        and not force
        and abs(float(existing["dir_mtime"]) - st.st_mtime) < 0.5
        and int(existing["size_bytes"]) == st.st_size
        and str(existing["library_name"]) == library_name
        and str(existing["category"]) == category
        and str(existing["collection"]) == collection
    ):
        return None

    fmt = ext.lstrip(".")
    parsed = parse_ebook_name(file_path.stem, category=category, is_series=False)
    title = parsed["title"]
    author = parsed["author"]
    description = ""
    tags: list[str] = list(parsed["tags"])
    rating_age = parsed["rating_age"]
    lang = parsed["lang"]
    publish_date = parsed["publish_date"]
    cover_path = _find_sidecar_poster_path(file_path)
    chapters_data: list[dict[str, Any]] = []

    if ext in config.ARCHIVE_EXTS:
        kind = "ebook" if kind_hint == "ebook" else "manga"
        ci = archive_engine.read_comic_info(file_path, fmt)
        if ci.get("title"):
            title = ci["title"]
        if ci.get("author"):
            author = ci["author"]
        description = ci.get("description") or ""
        tags.extend(ci.get("tags") or [])
        if ci.get("rating_age"):
            rating_age = ci["rating_age"]
        pages = archive_engine.list_pages(file_path, fmt)
        if not pages:
            return None
        solid = archive_engine.is_solid_archive(file_path, fmt)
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
        if title == file_path.stem and info.get("title"):
            title = info["title"]
        if not author and info.get("author"):
            author = info["author"]
        description = info.get("description") or ""
        tags.extend(info.get("tags") or [])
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
        original_title=file_path.stem,
        author=author,
        description=description,
        tags=tags,
        rating_age=rating_age,
        library_name=library_name,
        category=category,
        collection=collection,
        lang=lang,
        publish_date=publish_date,
        is_multi_volume=False,
        root_path=rp,
        cover_path=cover_path,
        dir_mtime=st.st_mtime,
        size_bytes=st.st_size,
        chapters_data=chapters_data,
    )


def _scan_multi_volume_ebook_dir(
    series_dir: Path,
    ebook_files: list[Path],
    force: bool,
    seen_paths: set[str],
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
) -> str | None:
    rp = str(series_dir.resolve())
    seen_paths.add(rp)
    ebook_files = sorted(ebook_files, key=lambda p: archive_engine.natural_sort_key(p.name))
    mtimes = [series_dir.stat().st_mtime] + [f.stat().st_mtime for f in ebook_files]
    comp_mtime = max(mtimes)
    total_size = sum(f.stat().st_size for f in ebook_files)

    existing = db.get_conn().execute(
        "SELECT dir_mtime, size_bytes, library_name, category FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if (
        existing
        and not force
        and abs(float(existing["dir_mtime"]) - comp_mtime) < 0.5
        and int(existing["size_bytes"]) == total_size
        and str(existing["library_name"]) == library_name
        and str(existing["category"]) == category
    ):
        return None

    parsed = parse_ebook_name(series_dir.name, category=category, is_series=True)
    title = parsed["title"]
    author = parsed["author"]
    description = ""
    tags: list[str] = list(parsed["tags"])
    rating_age = parsed["rating_age"]
    lang = parsed["lang"]
    publish_date = parsed["publish_date"]

    primary_fmt = ebook_files[0].suffix.lower().lstrip(".")
    cover_path = ""
    for cand_name in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg"):
        cp = series_dir / cand_name
        if cp.is_file():
            cover_path = str(cp.resolve())
            break
    if primary_fmt == "epub":
        try:
            first_info = ebook_engine.parse_epub(ebook_files[0])
            if not author and first_info.get("author"):
                author = first_info["author"]
            description = first_info.get("description") or ""
            tags.extend(first_info.get("tags") or [])
        except Exception:
            pass

    chapters_data: list[dict[str, Any]] = []
    for idx, f in enumerate(ebook_files):
        ffmt = f.suffix.lower().lstrip(".")
        fst = f.stat()
        vol_title = f.stem
        # Strip repeated author/prefix for cleaner volume labels
        if author and vol_title.startswith(f"G-{author}-"):
            vol_title = vol_title[len(f"G-{author}-"):].strip()
        elif author and vol_title.startswith(f"{author}-"):
            vol_title = vol_title[len(f"{author}-"):].strip()
        pcount = ebook_engine.pdf_page_count(f) if ffmt == "pdf" else 1
        chapters_data.append(
            {
                "title": vol_title or f.stem,
                "chapter_num": archive_engine.extract_chapter_number(vol_title, float(idx + 1)),
                "file_path": str(f.resolve()),
                "format": ffmt,
                "page_count": pcount,
                "size_bytes": fst.st_size,
                "mtime": fst.st_mtime,
                "is_solid": False,
            }
        )

    return _upsert_book_and_chapters(
        kind="ebook",
        fmt=primary_fmt,
        title=title,
        original_title=series_dir.name,
        author=author,
        description=description,
        tags=tags,
        rating_age=rating_age,
        library_name=library_name,
        category=category,
        collection=collection,
        lang=lang,
        publish_date=publish_date,
        is_multi_volume=True,
        root_path=rp,
        cover_path=cover_path,
        dir_mtime=comp_mtime,
        size_bytes=total_size,
        chapters_data=chapters_data,
    )


def _scan_manga_work_dir(
    work_dir: Path,
    force: bool,
    seen_paths: set[str],
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
) -> str | None:
    rp = str(work_dir.resolve())
    entries = list(work_dir.iterdir())
    direct_imgs = [
        p for p in entries
        if p.is_file() and archive_engine.is_image_name(p.name) and not _is_sidecar_poster_file(p)
    ]
    child_archives = [p for p in entries if p.is_file() and p.suffix.lower() in config.ARCHIVE_EXTS]
    child_dirs = [p for p in entries if p.is_dir() and not p.name.startswith(".")]
    chapter_subdirs = [
        d for d in child_dirs
        if any(f.is_file() and archive_engine.is_image_name(f.name) for f in d.iterdir())
    ]

    if not direct_imgs and not child_archives and not chapter_subdirs:
        return None

    seen_paths.add(rp)
    mtimes = [work_dir.stat().st_mtime]
    for p in child_archives + chapter_subdirs:
        try:
            mtimes.append(p.stat().st_mtime)
        except OSError:
            pass
    comp_mtime = max(mtimes)
    existing = db.get_conn().execute(
        "SELECT dir_mtime, library_name, collection FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if (
        existing
        and not force
        and abs(float(existing["dir_mtime"]) - comp_mtime) < 0.5
        and str(existing["library_name"]) == library_name
        and str(existing["collection"]) == collection
    ):
        return None

    parsed = parse_manga_work_name(work_dir.name, collection=collection)
    chapters_data: list[dict[str, Any]] = []
    if direct_imgs:
        chapters_data.append(
            {
                "title": parsed["title"],
                "chapter_num": 1.0,
                "file_path": rp,
                "format": "dir",
                "page_count": len(direct_imgs),
                "size_bytes": sum(p.stat().st_size for p in direct_imgs),
                "mtime": work_dir.stat().st_mtime,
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

    ci = archive_engine.read_comic_info(work_dir, "dir")
    if not ci and sub_items:
        ci = archive_engine.read_comic_info(sub_items[0][1], sub_items[0][2])

    title = ci.get("title") or parsed["title"]
    author = ci.get("author") or parsed["author"]
    description = ci.get("description") or ""
    tags = list(parsed["tags"]) + list(ci.get("tags") or [])
    final_category = parsed["category"] or category
    rating_age = ci.get("rating_age") or parsed["rating_age"]

    cover_path = ""
    for cand_name in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg"):
        cp = work_dir / cand_name
        if cp.is_file():
            cover_path = str(cp.resolve())
            break

    primary_fmt = "dir" if any(c["format"] == "dir" for c in chapters_data) else chapters_data[0]["format"]
    total_size = sum(int(c["size_bytes"]) for c in chapters_data)
    return _upsert_book_and_chapters(
        kind="manga",
        fmt=primary_fmt,
        title=title,
        original_title=work_dir.name,
        author=author,
        description=description,
        tags=tags,
        rating_age=rating_age,
        library_name=library_name,
        category=final_category,
        collection=collection,
        lang=parsed["lang"],
        publish_date=parsed["publish_date"],
        is_multi_volume=len(chapters_data) > 1,
        root_path=rp,
        cover_path=cover_path,
        dir_mtime=comp_mtime,
        size_bytes=total_size,
        chapters_data=chapters_data,
    )


def _record_result(res: str | None, stats: dict[str, Any]) -> None:
    stats["scanned"] += 1
    if res == "added":
        stats["added"] += 1
    elif res == "updated":
        stats["updated"] += 1
    if stats["scanned"] % 20 == 0:
        with _scan_lock:
            _scan_state["scanned"] = stats["scanned"]
            _scan_state["added"] = stats["added"]
            _scan_state["updated"] = stats["updated"]


def _walk_library(
    root: Path,
    depth: int,
    max_depth: int,
    force: bool,
    seen: set[str],
    stats: dict[str, Any],
    *,
    library_name: str = "",
    kind_hint: str = "auto",
    structure: str = "auto",
    category: str = "",
    collection: str = "",
) -> None:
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
                if _is_sidecar_poster_file(entry):
                    continue
                res = _scan_single_file(
                    entry,
                    force,
                    seen,
                    library_name=library_name,
                    category=category,
                    collection=collection,
                    kind_hint=kind_hint,
                )
                _record_result(res, stats)
                continue

            if not entry.is_dir():
                continue

            # Mode 1: Collection container (e.g. AUTHOR-合集 / #MISC-合集 or top-level in structure='collections')
            col_match = _COLLECTION_DIR_RE.match(entry.name)
            if col_match or (structure == "collections" and depth == 0):
                col_name = col_match.group(1).strip() if col_match else entry.name
                _walk_library(
                    entry,
                    depth + 1,
                    max_depth,
                    force,
                    seen,
                    stats,
                    library_name=library_name,
                    kind_hint=kind_hint,
                    structure="works",
                    category=category,
                    collection=col_name,
                )
                continue

            # Mode 2: Categorized root (Level-1 directories are category containers)
            if structure == "categorized" and depth == 0:
                cat_name = _clean_category_name(entry.name)
                _walk_library(
                    entry,
                    depth + 1,
                    max_depth,
                    force,
                    seen,
                    stats,
                    library_name=library_name,
                    kind_hint=kind_hint,
                    structure="category_inner",
                    category=cat_name,
                    collection=collection,
                )
                continue

            # Inspect children of this directory
            child_entries = [p for p in entry.iterdir() if not p.name.startswith(".")]
            child_dirs = [p for p in child_entries if p.is_dir()]
            child_files = [p for p in child_entries if p.is_file()]
            child_ebooks = [p for p in child_files if p.suffix.lower() in config.EBOOK_EXTS]
            child_archives = [p for p in child_files if p.suffix.lower() in config.ARCHIVE_EXTS]
            child_real_imgs = [
                p for p in child_files
                if archive_engine.is_image_name(p.name) and not _is_sidecar_poster_file(p)
            ]

            # Guard: If directory contains ebooks + sidecar -POSTER.jpg, never misclassify it as an image manga folder
            if child_ebooks and not child_dirs:
                # Group multiple ebooks in a leaf series folder into 1 multi-volume book
                is_series_folder = (
                    (structure == "category_inner" or depth >= 1)
                    and (bool(_FICTION_SERIES_RE.match(entry.name)) or (len(child_ebooks) >= 2 and not child_archives and len(child_ebooks) <= 60 and all(f.suffix.lower() == child_ebooks[0].suffix.lower() for f in child_ebooks) and structure == "category_inner"))
                )
                if is_series_folder:
                    res = _scan_multi_volume_ebook_dir(
                        entry,
                        child_ebooks,
                        force,
                        seen,
                        library_name=library_name,
                        category=category,
                        collection=collection,
                    )
                    _record_result(res, stats)
                    continue
                # Otherwise it is a category folder holding standalone loose books
                next_cat = category or _clean_category_name(entry.name)
                _walk_library(
                    entry,
                    depth + 1,
                    max_depth,
                    force,
                    seen,
                    stats,
                    library_name=library_name,
                    kind_hint=kind_hint,
                    structure="category_inner",
                    category=next_cat,
                    collection=collection,
                )
                continue

            if child_ebooks and child_dirs:
                next_cat = category or _clean_category_name(entry.name)
                _walk_library(
                    entry,
                    depth + 1,
                    max_depth,
                    force,
                    seen,
                    stats,
                    library_name=library_name,
                    kind_hint=kind_hint,
                    structure="category_inner",
                    category=next_cat,
                    collection=collection,
                )
                continue

            # If we are already inside a collection (structure == 'works'), every child directory IS a standalone work!
            if structure == "works":
                res = _scan_manga_work_dir(
                    entry,
                    force,
                    seen,
                    library_name=library_name,
                    category=category,
                    collection=collection,
                )
                _record_result(res, stats)
                continue

            # Standard auto-detection for manga work directories (flat images, chapter subdirs, or archives)
            has_chapter_subdirs = bool(child_dirs) and all(
                any(f.is_file() and archive_engine.is_image_name(f.name) for f in d.iterdir())
                for d in child_dirs
            )
            if child_real_imgs or (has_chapter_subdirs and not child_ebooks) or (child_archives and not child_dirs and not child_ebooks):
                res = _scan_manga_work_dir(
                    entry,
                    force,
                    seen,
                    library_name=library_name,
                    category=category,
                    collection=collection,
                )
                _record_result(res, stats)
            else:
                next_cat = category or _clean_category_name(entry.name)
                _walk_library(
                    entry,
                    depth + 1,
                    max_depth,
                    force,
                    seen,
                    stats,
                    library_name=library_name,
                    kind_hint=kind_hint,
                    structure=structure,
                    category=next_cat,
                    collection=collection,
                )
        except Exception as exc:
            stats["errors"].append(f"{entry.name}: {exc}")


def resolve_library_roots(settings: dict[str, Any]) -> list[dict[str, str]]:
    raw = settings.get("library_roots")
    out: list[dict[str, str]] = []
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            p = str(item.get("path") or "").strip()
            if not p:
                continue
            out.append(
                {
                    "name": str(item.get("name") or Path(p).name or "默认书库").strip(),
                    "path": p,
                    "kind_hint": str(item.get("kind_hint") or "auto").strip().lower(),
                    "structure": str(item.get("structure") or "auto").strip().lower(),
                }
            )
    if not out:
        fallback = str(settings.get("library_root") or config.LIBRARY_DIR).strip()
        out.append({"name": "", "path": fallback, "kind_hint": "auto", "structure": "auto"})
    return out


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
        roots = resolve_library_roots(settings)
        max_depth = max(1, min(8, int(settings.get("scan_depth") or 4)))
        seen: set[str] = set()
        any_root_exists = False

        for rcfg in roots:
            lib_root = Path(rcfg["path"]).resolve()
            if not lib_root.exists():
                stats["errors"].append(f"书库目录不存在: {lib_root}")
                continue
            any_root_exists = True
            _walk_library(
                lib_root,
                0,
                max_depth,
                force,
                seen,
                stats,
                library_name=rcfg["name"],
                kind_hint=rcfg["kind_hint"],
                structure=rcfg["structure"],
            )

        if any_root_exists:
            rows = db.get_conn().execute(
                "SELECT id, root_path FROM books WHERE source_type = 'local'"
            ).fetchall()
            to_delete = [int(r["id"]) for r in rows if r["root_path"] not in seen]
            if to_delete:
                with db.write_tx() as wconn:
                    for bid in to_delete:
                        wconn.execute("DELETE FROM books WHERE id = ?", (bid,))
                stats["removed"] = len(to_delete)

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
        _scan_manga_work_dir(path, True, seen)
