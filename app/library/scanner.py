import json
import logging
import os
import re
import threading
import time
import zipfile
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from .. import config, db
from ..core import thumb_cache
from . import archive_engine, ebook_engine

logger = logging.getLogger(__name__)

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

SCAN_BATCH_SIZE = 25
_ARCHIVE_MANGA_META_VERSION = 2


def _get_scanner_meta_version() -> int:
    try:
        row = db.get_conn().execute(
            "SELECT value_json FROM settings WHERE key = 'scanner_meta_version'"
        ).fetchone()
        if row and row["value_json"] is not None:
            return int(json.loads(str(row["value_json"])))
    except Exception:
        pass
    return 1


def _set_scanner_meta_version(version: int) -> None:
    try:
        with db.write_tx() as conn:
            conn.execute(
                "INSERT INTO settings (key, value_json) VALUES ('scanner_meta_version', ?) "
                "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                (json.dumps(int(version)),),
            )
    except Exception as exc:
        logger.warning("写入 scanner_meta_version 失败: %s", exc)
_DEFAULT_SCAN_WORKERS = 4
_MAX_SCAN_WORKERS = 16
_AUXILIARY_SUBDIR_NAMES = {
    "extras",
    "extra",
    "notes",
    "note",
    "bonus",
    "@eadir",
    ".@__thumb",
    "__macosx",
    "thumbnails",
    "thumbs",
}

_LANG_MAP = {"C": "ZH", "J": "JA", "E": "EN"}

# Auto-map 4-char ebook category folder names to concise 2-char names (while dynamically preserving any new folders)
_EBOOK_CATEGORY_ALIAS: dict[str, str] = {
    "政经文史": "政经",
    "美学艺术": "美术",
    "学习教材": "教材",
    "小说文学": "小说",
    "ACADEMIC": "政经",
    "ART": "美术",
    "EXAM": "教材",
    "FICTION": "小说",
}

# Known container directories under a unified library root that denote major kind + structure rather than a category
_ROOT_CONTAINER_MAP: dict[str, tuple[str, str]] = {
    "BOOK-EPUB": ("ebook", "categorized"),
    "IMAGE-BOOK": ("ebook", "categorized"),
    "EBOOK": ("ebook", "categorized"),
    "EBOOKS": ("ebook", "categorized"),
    "BOOK-MANGA": ("manga", "collections"),
    "IMAGE-MANGA": ("manga", "collections"),
    "MANGA": ("manga", "collections"),
}

_FORMAT_NOISE_CATS: set[str] = {
    "EPUB",
    "PDF",
    "TXT",
    "ZIP",
    "CBZ",
    "RAR",
    "CBR",
    "7Z",
    "CB7",
    "ARC",
    "IMG",
    "MANGA",
    "BOOK",
    "EBOOK",
    "BOOK-EPUB",
    "BOOK-MANGA",
    "IMAGE-BOOK",
    "IMAGE-MANGA",
}

# Manga work naming: C-AUTHOR-单行本-200101-Title  (also supports missing lang prefix & 商业本/PIXIV)
_MANGA_NAME_RE = re.compile(
    r"^(?:(C|J|E)-)?([^-]+)-(单行本|同人志|合同本|商业志|商业本|同人CG|FANBOX|PIXIV|画集|短篇|杂志|图集)-(\d{6})-(.+)$"
)
# Manga pack naming: AUTHOR-FANBOX-IMG / AUTHOR-MISC-IMG
_MANGA_PACK_RE = re.compile(r"^([^-]+)-(FANBOX|MISC|PIXIV)-IMG$", re.I)
# Fiction series naming: G-J-AUTHOR-SeriesTitle or G-E-SERIES
_FICTION_SERIES_RE = re.compile(r"^(G|R-15|R-18|R)-(C|J|E)-(.+)$")
# Flat ebook naming: Subcategory-Author-Title or Subcategory-Author-2026-Title
_FLAT_BOOK_RE = re.compile(r"^([^-]+)-([^-]+)-(?:(\d{4})-)?(.+)$")
# Trailing volume number, with or without a separator: "Novel 2", "Novel2", "Novel-2".
_EBOOK_VOLUME_STEM_RE = re.compile(r"^(.*?[^\d\s._-])[\s._-]*(\d+(?:\.\d+)?)$")
# Category folder naming: ACADEMIC-政经文史 -> 政经文史 -> 政经
_CAT_PREFIX_RE = re.compile(r"^[A-Z0-9_]+-(.+)$")
# Sidecar poster naming: <stem>-POSTER.jpg
_POSTER_SUFFIX_RE = re.compile(r"^(.*)-poster$", re.I)
# Collection container naming: AUTHOR-合集 / #MISC-合集
_COLLECTION_DIR_RE = re.compile(r"^(.+)-合集$")

# Multi-volume manga suffix stripping (e.g. 第01巻, VOL.1, VOL.3.5, EPI-1, 前編/中編/後編, 上/下, trailing number)
_MANGA_VOL_SUFFIX_RE = re.compile(
    r"[\s_\-~～]*("
    r"第\s*\d+(?:\.\d+)?\s*[巻卷话話部集]|"
    r"VOL\.?\s*\d+(?:\.\d+)?|"
    r"EPI[-.\s]*\d+(?:\.\d+)?|"
    r"EP\.?\s*\d+(?:\.\d+)?|"
    r"PART\.?\s*\d+|"
    r"総集編(?:\s*描き下ろし)?|"
    r"(?:前|中|後|后)編|"
    r"(?:上|下)[巻卷編编]?|"
    r"(?<=\s)\d+(?:\.\d+)?"
    r")\s*$",
    re.I,
)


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
    raw = dirname.strip()
    if raw.upper() in _FORMAT_NOISE_CATS:
        return ""
    m = _CAT_PREFIX_RE.match(raw)
    cleaned = m.group(1).strip() if m else raw
    if cleaned.upper() in _FORMAT_NOISE_CATS:
        return ""
    return _EBOOK_CATEGORY_ALIAS.get(cleaned, _EBOOK_CATEGORY_ALIAS.get(raw.upper(), cleaned))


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
        genre_norm = "商业志" if genre == "商业本" else genre.strip()
        lang = _LANG_MAP.get(lang_code or "", "") or ebook_engine.detect_script_language(title)
        yy = int(yymmdd[:2])
        year = 2000 + yy if yy <= 79 else 1900 + yy
        pub = f"{year:04d}-{yymmdd[2:4]}-{yymmdd[4:6]}"
        out.update(
            {
                "title": title.strip(),
                "author": author.strip(),
                "category": genre_norm,
                "lang": lang,
                "publish_date": pub,
                "tags": [genre_norm],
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
                "lang": ebook_engine.detect_script_language(author) or "JA",
                "tags": [pt],
            }
        )
        return out

    out["lang"] = ebook_engine.detect_script_language(name)
    return out


def _extract_manga_series_base(title: str) -> tuple[str, str]:
    """Return (base_title, volume_suffix). Empty volume_suffix if standalone."""
    t = (title or "").strip()
    m = _MANGA_VOL_SUFFIX_RE.search(t)
    if not m:
        return t, ""
    vol_label = m.group(1).strip()
    base = t[: m.start()].rstrip(" ~～-_・：:").strip()
    # Clean trailing dangling tilde pair edge cases like '...無双~' -> '...無双'
    if len(base) < 2:
        return t, ""
    return base, vol_label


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
            out.update(
                {
                    "title": title,
                    "author": author,
                    "lang": lang or ebook_engine.detect_script_language(title),
                    "rating_age": rating,
                    "tags": [category] if category else [],
                }
            )
            return out

    m2 = _FLAT_BOOK_RE.match(stem)
    if m2:
        subcat, author, year, title = m2.groups()
        clean_title = title.strip()
        tags = []
        if subcat.strip() and subcat.strip() != category:
            tags.append(subcat.strip())
        if year:
            out["publish_date"] = year
        out.update(
            {
                "title": clean_title,
                "author": author.strip(),
                "lang": ebook_engine.detect_script_language(clean_title) or ebook_engine.detect_script_language(author),
                "tags": tags,
            }
        )
        return out

    out["lang"] = ebook_engine.detect_script_language(stem)
    return out


def _ebook_files_are_numbered_series(files: list[Path]) -> bool:
    """Return True when all files share one stem and include a numbered sibling."""
    if len(files) < 2:
        return False
    stems: dict[str, tuple[bool, bool]] = {}
    for file_path in files:
        stem = file_path.stem.strip()
        match = _EBOOK_VOLUME_STEM_RE.match(stem)
        if match:
            base = match.group(1).strip().casefold()
            numbered = True
        else:
            base = stem.casefold()
            numbered = False
        has_numbered, has_unnumbered = stems.get(base, (False, False))
        stems[base] = (has_numbered or numbered, has_unnumbered or not numbered)
    if len(stems) != 1:
        return False
    has_numbered, has_unnumbered = next(iter(stems.values()))
    return has_numbered and has_unnumbered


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


def _poster_fingerprint(file_path: Path) -> tuple[str, float]:
    poster = _find_sidecar_poster_path(file_path)
    if not poster:
        return "", 0.0
    try:
        return poster, float(Path(poster).stat().st_mtime)
    except OSError:
        return poster, 0.0


def _manga_work_fingerprint(work_dir: Path) -> float:
    """Include root files, immediate children, and top-level chapter files in one stable mtime."""
    mtimes = [work_dir.stat().st_mtime]
    try:
        for p in work_dir.rglob("*"):
            if p == work_dir or p.name.startswith("."):
                continue
            try:
                if p == work_dir:
                    continue
                mtimes.append(p.stat().st_mtime)
            except OSError:
                pass
    except OSError:
        pass
    return max(mtimes) if mtimes else 0.0


def _is_auxiliary_subdir(path: Path) -> bool:
    name = path.name.strip().lower()
    if name in _AUXILIARY_SUBDIR_NAMES:
        return True
    # Ignore metadata/system folders (including macOS AppleDouble-ish @eadir packs).
    if name.startswith((".", "__")) or name in ("@eadir", "@__thumb"):
        return True
    return False


def _is_epub_bonus_dirname(name: str) -> bool:
    helper = getattr(db, "is_epub_bonus_dirname", None)
    if callable(helper):
        return bool(helper(name))
    low = name.strip().lower()
    if low in {"bonus", "extra", "extras", "ss", "sp", "特典", "番外", "短篇", "短編", "おまけ"}:
        return True
    return bool(
        re.search(
            r"(?<![a-z0-9])(?:bonus|extras?|ss|sp|side[\s._-]*story|special|appendix)(?![a-z0-9])",
            name,
            re.ASCII | re.IGNORECASE,
        )
    )


def _resolve_epub_chapter_sections(
    chapters_data: list[dict[str, Any]],
    book_root_path: str,
) -> list[str]:
    helper = getattr(db, "resolve_epub_chapter_sections", None)
    if callable(helper):
        sections = list(helper(chapters_data, book_root_path))
        if len(sections) == len(chapters_data):
            return ["bonus" if section == "bonus" else "main" for section in sections]

    root = Path(book_root_path).resolve() if book_root_path else None
    sections = []
    for chapter in chapters_data:
        file_path = Path(str(chapter.get("file_path") or ""))
        is_bonus = False
        if root is not None:
            try:
                relative = file_path.resolve().relative_to(root)
            except (OSError, RuntimeError, ValueError):
                relative = None
            if relative is not None and any(
                _is_epub_bonus_dirname(segment) for segment in relative.parts[:-1]
            ):
                is_bonus = True
        if not is_bonus:
            label = f"{chapter.get('title') or ''} {file_path.stem}"
            is_bonus = bool(
                re.search(
                    r"(?:購入特典|店舗特典|特典|番外|短編|短篇|おまけ|オマケ)"
                    r"|(?<![a-z0-9])(?:bonus|extra|ss|sp|special|omake)(?![a-z0-9])",
                    label,
                    re.ASCII | re.IGNORECASE,
                )
            )
        sections.append("bonus" if is_bonus else "main")
    if sections and all(section == "bonus" for section in sections):
        return ["main"] * len(chapters_data)
    return sections


def _collect_epub_files_recursively(path: Path) -> list[Path]:
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames[:] = [name for name in dirnames if not name.startswith(".")]
        for filename in filenames:
            if filename.startswith(".") or Path(filename).suffix.lower() != ".epub":
                continue
            found.append(Path(dirpath) / filename)
    found.sort(key=lambda p: archive_engine.filename_natural_sort_key(str(p.relative_to(path))))
    return found


def _dir_contains_image(path: Path) -> bool:
    try:
        for f in path.iterdir():
            if f.is_file() and archive_engine.is_image_name(f.name) and not _is_sidecar_poster_file(f):
                return True
    except OSError:
        return False
    return False


def _dir_is_empty(path: Path) -> bool:
    try:
        next(path.iterdir())
        return False
    except StopIteration:
        return True
    except OSError:
        return True


def _effective_chapter_subdirs(child_dirs: list[Path]) -> tuple[list[Path], list[Path]]:
    image_dirs: list[Path] = []
    auxiliary_dirs: list[Path] = []
    for d in child_dirs:
        if _is_auxiliary_subdir(d) or _dir_is_empty(d):
            auxiliary_dirs.append(d)
            continue
        if _dir_contains_image(d):
            image_dirs.append(d)
        else:
            auxiliary_dirs.append(d)
    return image_dirs, auxiliary_dirs


def _is_manga_directory_with_chapters(child_dirs: list[Path]) -> bool:
    """True for chapter-subdirectory manga while ignoring common auxiliary/empty folders."""
    if not child_dirs:
        return False
    image_dirs: list[Path] = []
    other_valid_dirs: list[Path] = []
    for d in child_dirs:
        if _is_auxiliary_subdir(d) or _dir_is_empty(d):
            continue
        if _dir_contains_image(d):
            image_dirs.append(d)
        else:
            other_valid_dirs.append(d)
    if not image_dirs:
        return False
    # Common auxiliary/empty dirs are filtered out. Treat as one multi-chapter
    # manga when image-bearing chapter folders dominate remaining valid content.
    return len(image_dirs) >= len(other_valid_dirs)

def _dir_has_direct_work_media(path: Path) -> bool:
    """Flat-mode work detection: direct media files only, never nested categories."""
    try:
        entries = list(path.iterdir())
    except OSError:
        return False
    for entry in entries:
        if entry.is_file():
            if entry.suffix.lower() in config.ARCHIVE_EXTS or entry.suffix.lower() == ".pdf":
                return True
            if archive_engine.is_image_name(entry.name) and not _is_sidecar_poster_file(entry):
                return True
    return False


def _sync_chapters_preserving_ids(wconn: Any, book_id: int, chapters_data: list[dict[str, Any]], now: int) -> None:
    """Update existing chapter rows in place by (file_path, sort_order) so user_progress.chapter_id never breaks."""
    existing_rows = wconn.execute(
        "SELECT id, file_path, sort_order FROM chapters WHERE book_id = ? ORDER BY sort_order ASC, id ASC",
        (book_id,),
    ).fetchall()

    # Map by exact (file_path, sort_order) and also by file_path for single-file multi-volume dirs
    by_path_order: dict[tuple[str, int], int] = {}
    by_path_list: dict[str, list[int]] = defaultdict(list)
    for r in existing_rows:
        cid = int(r["id"])
        fp = str(r["file_path"])
        so = int(r["sort_order"])
        by_path_order[(fp, so)] = cid
        by_path_list[fp].append(cid)

    kept_ids: set[int] = set()
    for idx, ch in enumerate(chapters_data):
        fp = ch["file_path"]
        section = "bonus" if ch.get("section") == "bonus" else "main"
        reuse_id = by_path_order.get((fp, idx))
        if reuse_id is None and by_path_list.get(fp):
            cand = by_path_list[fp][0]
            if cand not in kept_ids:
                reuse_id = cand
        if reuse_id is not None and reuse_id not in kept_ids:
            kept_ids.add(reuse_id)
            wconn.execute(
                """
                UPDATE chapters
                SET title = ?, chapter_num = ?, sort_order = ?, file_path = ?, format = ?, section = ?,
                    page_count = ?, size_bytes = ?, mtime = ?, is_solid = ?
                WHERE id = ?
                """,
                (
                    ch["title"],
                    float(ch.get("chapter_num", idx + 1)),
                    idx,
                    fp,
                    ch["format"],
                    section,
                    int(ch.get("page_count") or 0),
                    int(ch.get("size_bytes") or 0),
                    float(ch.get("mtime") or 0),
                    1 if ch.get("is_solid") else 0,
                    reuse_id,
                ),
            )
        else:
            cur = wconn.execute(
                """
                INSERT INTO chapters (
                    book_id, title, chapter_num, sort_order, file_path, format, section,
                    page_count, size_bytes, mtime, is_solid, remote_id, is_downloaded, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 1, ?)
                """,
                (
                    book_id,
                    ch["title"],
                    float(ch.get("chapter_num", idx + 1)),
                    idx,
                    fp,
                    ch["format"],
                    section,
                    int(ch.get("page_count") or 0),
                    int(ch.get("size_bytes") or 0),
                    float(ch.get("mtime") or 0),
                    1 if ch.get("is_solid") else 0,
                    now,
                ),
            )
            kept_ids.add(int(cur.lastrowid))

    for r in existing_rows:
        cid = int(r["id"])
        if cid not in kept_ids:
            wconn.execute("DELETE FROM chapters WHERE id = ?", (cid,))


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
    total_pages_override: int | None = None,
    publisher: str = "",
    isbn: str = "",
    commit: bool = True,
) -> str:
    now = int(time.time())
    conn = db.get_conn()
    existing = conn.execute("SELECT * FROM books WHERE root_path = ?", (root_path,)).fetchone()
    cover_fp = str(cover_path or "")
    if cover_fp:
        try:
            cov_st = Path(cover_fp).stat()
            cover_fp = f"{cover_fp}:{cov_st.st_mtime_ns}:{cov_st.st_size}"
        except OSError:
            pass
    cover_key = thumb_cache.make_key(f"book:{root_path}:{cover_fp}:{float(dir_mtime):.3f}")
    old_cover_key = str(existing["cover_hash"] or "") if existing else ""

    total_pages = (
        total_pages_override
        if total_pages_override is not None and total_pages_override > 0
        else sum(int(c.get("page_count") or 0) for c in chapters_data)
    )
    ch_count = len(chapters_data)
    clean_tags = list(dict.fromkeys([t for t in tags if t]))[:16]
    final_lang = lang or ebook_engine.detect_script_language(title) or "ZH"

    wconn = conn
    with db._write_lock:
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
                    description = CASE WHEN ? = 1 OR (description != '' AND ? = '') THEN description ELSE ? END,
                    tags_json = CASE WHEN ? = 1 THEN tags_json ELSE ? END,
                    rating_age = CASE WHEN ? = 1 THEN rating_age ELSE ? END,
                    library_name = ?,
                    category = CASE WHEN ? = 1 AND category != '' THEN category ELSE ? END,
                    collection = ?,
                    lang = CASE WHEN ? = 1 AND lang != '' THEN lang ELSE ? END,
                    publish_date = CASE WHEN publish_date != '' AND ? = '' THEN publish_date ELSE ? END,
                    publisher = CASE WHEN publisher != '' AND ? = '' THEN publisher ELSE ? END,
                    isbn = CASE WHEN isbn != '' AND ? = '' THEN isbn ELSE ? END,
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
                    description,
                    1 if manual else 0,
                    json.dumps(clean_tags, ensure_ascii=False),
                    1 if manual else 0,
                    rating_age,
                    library_name,
                    1 if manual else 0,
                    category,
                    collection,
                    1 if manual else 0,
                    final_lang,
                    publish_date,
                    publish_date,
                    publisher,
                    publisher,
                    isbn,
                    isbn,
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
            _sync_chapters_preserving_ids(wconn, book_id, chapters_data, now)
            action = "updated"
        else:
            cur = wconn.execute(
                """
                INSERT INTO books (
                    kind, format, title, original_title, author, description, tags_json,
                    rating_age, region, status, root_path, dir_mtime, cover_path, cover_hash,
                    chapter_count, page_count, size_bytes, manual_override, source_type,
                    library_name, category, collection, lang, publish_date, is_multi_volume,
                    publisher, isbn, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'completed', ?, ?, ?, ?, ?, ?, ?, 0, 'local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                    final_lang,
                    publish_date,
                    1 if is_multi_volume else 0,
                    publisher,
                    isbn,
                    now,
                    now,
                ),
            )
            book_id = int(cur.lastrowid)
            _sync_chapters_preserving_ids(wconn, book_id, chapters_data, now)
            action = "added"
        db.sync_book_fts(wconn, book_id)
        if commit:
            try:
                conn.commit()
            except Exception:
                conn.rollback()
                raise
    if old_cover_key and old_cover_key != cover_key:
        try:
            (config.THUMBS_DIR / f"{old_cover_key}.webp").unlink(missing_ok=True)
        except OSError:
            pass
    return action


def _parse_single_file(
    file_path: Path,
    force: bool,
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
    kind_hint: str = "auto",
) -> tuple[list[str], dict[str, Any] | None]:
    """Parse an archive/ebook file without writing to SQLite.

    Returns (seen_keys, upsert_kwargs). ``seen_keys`` is populated even when the
    file is unchanged so incremental scans can safely prune removed works.
    """
    ext = file_path.suffix.lower()
    if ext not in config.ARCHIVE_EXTS and ext not in config.EBOOK_EXTS:
        return [], None

    rp = str(file_path.resolve())
    seen_keys = [rp]
    try:
        st = file_path.stat()
    except OSError as exc:
        logger.warning("无法读取文件状态，跳过 %s: %s", file_path, exc)
        return seen_keys, None
    poster_path, poster_mtime = _poster_fingerprint(file_path)
    comp_mtime = max(float(st.st_mtime), float(poster_mtime))
    existing = db.get_conn().execute(
        "SELECT dir_mtime, size_bytes, cover_path, library_name, category, collection, lang, kind, format "
        "FROM books WHERE root_path = ?",
        (rp,),
    ).fetchone()
    is_manga_archive = ext in config.ARCHIVE_EXTS and kind_hint != "ebook"
    parsed_manga = (
        parse_manga_work_name(file_path.stem, collection=collection)
        if is_manga_archive
        else None
    )
    expected_category = (
        (parsed_manga["category"] or category) if parsed_manga is not None else category
    )
    skip_cache_for_manga_archive = False
    if existing and is_manga_archive:
        if (
            str(existing["kind"] or "") == "manga"
            and str(existing["format"] or "").lower() in {"zip", "cbz", "rar", "cbr", "7z", "cb7"}
            and _get_scanner_meta_version() < _ARCHIVE_MANGA_META_VERSION
        ):
            skip_cache_for_manga_archive = True
        elif (
            str(existing["category"] or "") == ""
            and expected_category != ""
        ):
            skip_cache_for_manga_archive = True
    if (
        existing
        and not force
        and not skip_cache_for_manga_archive
        and abs(float(existing["dir_mtime"]) - comp_mtime) < 0.5
        and int(existing["size_bytes"]) == st.st_size
        and str(existing["cover_path"] or "") == poster_path
        and str(existing["library_name"]) == library_name
        and str(existing["category"]) == expected_category
        and str(existing["collection"]) == collection
        and str(existing["lang"]) != ""
    ):
        return seen_keys, None

    fmt = ext.lstrip(".")
    if parsed_manga is not None:
        parsed = parsed_manga
        final_category = expected_category
    else:
        parsed = parse_ebook_name(file_path.stem, category=category, is_series=False)
        final_category = category
    title = parsed["title"]
    author = parsed["author"]
    description = ""
    publisher = ""
    isbn = ""
    tags: list[str] = list(parsed["tags"])
    rating_age = parsed["rating_age"]
    lang = parsed["lang"]
    publish_date = parsed["publish_date"]
    cover_path = poster_path
    chapters_data: list[dict[str, Any]] = []
    total_pages_override: int | None = None

    if ext in config.ARCHIVE_EXTS:
        kind = "ebook" if kind_hint == "ebook" else "manga"
        try:
            ci = archive_engine.read_comic_info(file_path, fmt)
            pages = archive_engine.list_pages(file_path, fmt)
            if not pages:
                logger.warning("跳过无有效页面的归档: %s", file_path)
                return seen_keys, None
            solid = archive_engine.is_solid_archive(file_path, fmt)
        except (zipfile.BadZipFile, RuntimeError, PermissionError, OSError, ValueError) as exc:
            logger.warning("跳过损坏或加密归档 %s: %s", file_path, exc)
            return seen_keys, None
        except Exception as exc:
            logger.warning("读取归档失败，跳过 %s: %s", file_path, exc)
            return seen_keys, None
        if ci.get("title"):
            title = ci["title"]
        if ci.get("author"):
            author = ci["author"]
        description = ci.get("description") or ""
        tags.extend(ci.get("tags") or [])
        if ci.get("rating_age"):
            rating_age = ci["rating_age"]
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
        publisher = info.get("publisher") or ""
        isbn = info.get("isbn") or ""
        if info.get("lang"):
            lang = info["lang"]
        if not publish_date and info.get("publish_date"):
            publish_date = info["publish_date"]
        tags.extend(info.get("tags") or [])
        total_pages_override = int(info.get("estimated_pages") or 1)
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
        pmeta = ebook_engine.extract_pdf_metadata(file_path)
        if not author and pmeta.get("author"):
            author = pmeta["author"]
        if pmeta.get("description"):
            description = pmeta["description"]
        if not publish_date and pmeta.get("publish_date"):
            publish_date = pmeta["publish_date"]
        tags.extend(pmeta.get("tags") or [])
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
        total_pages_override = ebook_engine.estimate_txt_pages(file_path)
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
        return [], None

    return seen_keys, {
        "kind": kind,
        "fmt": fmt,
        "title": title,
        "original_title": file_path.stem,
        "author": author,
        "description": description,
        "tags": tags,
        "rating_age": rating_age,
        "library_name": library_name,
        "category": final_category,
        "collection": collection,
        "lang": lang,
        "publish_date": publish_date,
        "is_multi_volume": False,
        "root_path": rp,
        "cover_path": cover_path,
        "dir_mtime": comp_mtime,
        "size_bytes": st.st_size,
        "chapters_data": chapters_data,
        "total_pages_override": total_pages_override,
        "publisher": publisher,
        "isbn": isbn,
    }


def _scan_single_file(
    file_path: Path,
    force: bool,
    seen_paths: set[str],
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
    kind_hint: str = "auto",
    commit: bool = True,
) -> str | None:
    seen_keys, payload = _parse_single_file(
        file_path,
        force,
        library_name=library_name,
        category=category,
        collection=collection,
        kind_hint=kind_hint,
    )
    seen_paths.update(seen_keys)
    if not payload:
        return None
    return _upsert_book_and_chapters(**payload, commit=commit)

def _scan_multi_volume_ebook_dir(
    series_dir: Path,
    ebook_files: list[Path],
    force: bool,
    seen_paths: set[str],
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
    commit: bool = True,
) -> str | None:
    rp = str(series_dir.resolve())
    seen_paths.add(rp)
    ebook_files = sorted(ebook_files, key=lambda p: archive_engine.filename_natural_sort_key(p.name))
    mtimes = [series_dir.stat().st_mtime]
    series_root = Path(rp)
    for f in ebook_files:
        mtimes.append(f.stat().st_mtime)
        try:
            relative_parent = f.resolve().parent.relative_to(series_root)
        except (OSError, RuntimeError, ValueError):
            continue
        current_dir = series_root
        for part in relative_parent.parts:
            current_dir = current_dir / part
            try:
                mtimes.append(current_dir.stat().st_mtime)
            except OSError:
                pass
    comp_mtime = max(mtimes)
    total_size = sum(f.stat().st_size for f in ebook_files)

    existing = db.get_conn().execute(
        "SELECT dir_mtime, size_bytes, library_name, category, lang FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if (
        existing
        and not force
        and abs(float(existing["dir_mtime"]) - comp_mtime) < 0.5
        and int(existing["size_bytes"]) == total_size
        and str(existing["library_name"]) == library_name
        and str(existing["category"]) == category
        and str(existing["lang"]) != ""
    ):
        return None

    parsed = parse_ebook_name(series_dir.name, category=category, is_series=True)
    title = parsed["title"]
    author = parsed["author"]
    description = ""
    publisher = ""
    isbn = ""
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

    chapters_data: list[dict[str, Any]] = []
    est_pages_sum = 0
    for idx, f in enumerate(ebook_files):
        ffmt = f.suffix.lower().lstrip(".")
        fst = f.stat()
        vol_title = f.stem
        if author and vol_title.startswith(f"G-{author}-"):
            vol_title = vol_title[len(f"G-{author}-"):].strip()
        elif author and vol_title.startswith(f"{author}-"):
            vol_title = vol_title[len(f"{author}-"):].strip()
        if ffmt == "pdf":
            pcount = ebook_engine.pdf_page_count(f)
            est_pages_sum += pcount
        elif ffmt == "epub":
            try:
                pcount = int(ebook_engine.parse_epub(f).get("estimated_pages") or 1)
            except Exception:
                pcount = 1
            est_pages_sum += pcount
        else:
            pcount = ebook_engine.estimate_txt_pages(f)
            est_pages_sum += pcount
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
                "section": "main",
            }
        )

    if primary_fmt == "epub":
        sections = _resolve_epub_chapter_sections(chapters_data, rp)
        for ch, section in zip(chapters_data, sections):
            ch["section"] = "bonus" if section == "bonus" else "main"
        chapters_data.sort(
            key=lambda ch: (
                1 if ch["section"] == "bonus" else 0,
                archive_engine.filename_natural_sort_key(Path(ch["file_path"]).name),
            )
        )

        epub_chapters = [
            ch for ch in chapters_data
            if Path(ch["file_path"]).suffix.lower() == ".epub"
        ]
        metadata_chapter = next(
            (ch for ch in epub_chapters if ch["section"] == "main"),
            epub_chapters[0] if epub_chapters else None,
        )
        if metadata_chapter is not None:
            try:
                first_info = ebook_engine.parse_epub(Path(metadata_chapter["file_path"]))
                if not author and first_info.get("author"):
                    author = first_info["author"]
                description = first_info.get("description") or ""
                publisher = first_info.get("publisher") or ""
                isbn = first_info.get("isbn") or ""
                if not lang and first_info.get("lang"):
                    lang = first_info["lang"]
                if not publish_date and first_info.get("publish_date"):
                    publish_date = first_info["publish_date"]
                tags.extend(first_info.get("tags") or [])
            except Exception:
                pass

    for idx, ch in enumerate(chapters_data):
        f = Path(ch["file_path"])
        vol_title = f.stem
        if author and vol_title.startswith(f"G-{author}-"):
            vol_title = vol_title[len(f"G-{author}-"):].strip()
        elif author and vol_title.startswith(f"{author}-"):
            vol_title = vol_title[len(f"{author}-"):].strip()
        ch["title"] = vol_title or f.stem
        ch["chapter_num"] = archive_engine.extract_chapter_number(vol_title, float(idx + 1))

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
        total_pages_override=est_pages_sum,
        publisher=publisher,
        isbn=isbn,
        commit=commit,
    )


def _collect_work_dir_chapters(
    work_dir: Path,
    title_label: str,
    *,
    include_chapter_subdirs: bool = True,
) -> list[dict[str, Any]]:
    rp = str(work_dir.resolve())
    entries = list(work_dir.iterdir())
    direct_imgs = [
        p for p in entries
        if p.is_file() and archive_engine.is_image_name(p.name) and not _is_sidecar_poster_file(p)
    ]
    child_archives = [p for p in entries if p.is_file() and p.suffix.lower() in config.ARCHIVE_EXTS]
    child_pdfs = [p for p in entries if p.is_file() and p.suffix.lower() == ".pdf"]
    child_dirs = [p for p in entries if p.is_dir() and not p.name.startswith(".")]
    chapter_subdirs = [
        d for d in child_dirs
        if include_chapter_subdirs and not _is_auxiliary_subdir(d) and _dir_contains_image(d)
    ]

    chapters_data: list[dict[str, Any]] = []
    if direct_imgs:
        chapters_data.append(
            {
                "title": title_label,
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
    for p in child_pdfs:
        sub_items.append((p.stem, p, "pdf"))
    sub_items.sort(key=lambda x: archive_engine.natural_sort_key(x[0]))

    for idx, (ch_title, ch_path, ch_fmt) in enumerate(sub_items):
        if ch_fmt == "pdf":
            pcount = ebook_engine.pdf_page_count(ch_path)
            if pcount <= 0:
                continue
            ch_st = ch_path.stat()
            chapters_data.append(
                {
                    "title": ch_title,
                    "chapter_num": archive_engine.extract_chapter_number(ch_title, float(idx + 1)),
                    "file_path": str(ch_path.resolve()),
                    "format": "pdf",
                    "page_count": pcount,
                    "size_bytes": ch_st.st_size,
                    "mtime": ch_st.st_mtime,
                    "is_solid": False,
                }
            )
            continue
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
    return chapters_data


def _parse_manga_work_dir(
    work_dir: Path,
    force: bool,
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
    allow_chapter_subdirs: bool = True,
) -> tuple[list[str], dict[str, Any] | None]:
    rp = str(work_dir.resolve())
    seen_keys = [rp]
    try:
        entries = list(work_dir.iterdir())
    except OSError as exc:
        logger.warning("无法读取漫画文件夹，跳过 %s: %s", work_dir, exc)
        return seen_keys, None
    has_media = any(
        (p.is_file() and (archive_engine.is_image_name(p.name) or p.suffix.lower() in config.ARCHIVE_EXTS or p.suffix.lower() == ".pdf"))
        or (p.is_dir() and not p.name.startswith("."))
        for p in entries
    )
    if not has_media:
        return seen_keys, None

    comp_mtime = _manga_work_fingerprint(work_dir)
    existing = db.get_conn().execute(
        "SELECT dir_mtime, library_name, collection, lang FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if (
        existing
        and not force
        and abs(float(existing["dir_mtime"]) - comp_mtime) < 0.5
        and str(existing["library_name"]) == library_name
        and str(existing["collection"]) == collection
        and str(existing["lang"]) != ""
    ):
        return seen_keys, None

    parsed = parse_manga_work_name(work_dir.name, collection=collection)
    chapters_data = _collect_work_dir_chapters(
        work_dir,
        parsed["title"],
        include_chapter_subdirs=allow_chapter_subdirs,
    )
    if not chapters_data:
        return seen_keys, None

    ci = archive_engine.read_comic_info(work_dir, "dir")
    if not ci:
        for ch in chapters_data:
            if ch["format"] in ("dir", "cbz", "zip"):
                ci = archive_engine.read_comic_info(Path(ch["file_path"]), ch["format"])
                if ci:
                    break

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

    fmts = [c["format"] for c in chapters_data]
    primary_fmt = fmts[0] if all(f == fmts[0] for f in fmts) else ("dir" if "dir" in fmts else fmts[0])
    total_size = sum(int(c["size_bytes"]) for c in chapters_data)
    return seen_keys, {
        "kind": "manga",
        "fmt": primary_fmt,
        "title": title,
        "original_title": work_dir.name,
        "author": author,
        "description": description,
        "tags": tags,
        "rating_age": rating_age,
        "library_name": library_name,
        "category": final_category,
        "collection": collection,
        "lang": parsed["lang"],
        "publish_date": parsed["publish_date"],
        "is_multi_volume": len(chapters_data) > 1,
        "root_path": rp,
        "cover_path": cover_path,
        "dir_mtime": comp_mtime,
        "size_bytes": total_size,
        "chapters_data": chapters_data,
    }


def _scan_manga_work_dir(
    work_dir: Path,
    force: bool,
    seen_paths: set[str],
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
    commit: bool = True,
    allow_chapter_subdirs: bool = True,
) -> str | None:
    seen_keys, payload = _parse_manga_work_dir(
        work_dir,
        force,
        library_name=library_name,
        category=category,
        collection=collection,
        allow_chapter_subdirs=allow_chapter_subdirs,
    )
    seen_paths.update(seen_keys)
    if not payload:
        return None
    return _upsert_book_and_chapters(**payload, commit=commit)

def _parse_manga_multi_volume_group(
    parent_dir: Path,
    base_title: str,
    vol_items: list[tuple[Path, dict[str, Any], str]],
    force: bool,
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
) -> tuple[list[str], dict[str, Any] | None]:
    """Parse sibling volume directories (e.g. 第01巻..第05巻) into 1 multi-volume manga book."""
    def _vol_sort_key(item: tuple[Path, dict[str, Any], str]) -> tuple[Any, ...]:
        title_key = archive_engine.filename_natural_sort_key(item[1]["title"])
        vlabel = item[2] or ""
        if not vlabel:
            return (0, title_key)
        return (1, archive_engine.natural_sort_key(vlabel), title_key)

    vol_items = sorted(vol_items, key=_vol_sort_key)
    first_parsed = vol_items[0][1]
    series_key = f"{first_parsed['lang']}|{first_parsed['author']}|{first_parsed['category']}|{base_title}"
    rp = f"{parent_dir.resolve()}::series::{series_key}"
    seen_keys = [rp]

    def _vol_latest_mtime(vdir: Path) -> float:
        latest = vdir.stat().st_mtime
        try:
            for p in vdir.rglob("*"):
                if p.name.startswith("."):
                    continue
                try:
                    latest = max(latest, p.stat().st_mtime)
                except OSError:
                    pass
        except OSError:
            pass
        return latest

    mtimes = [parent_dir.stat().st_mtime] + [_vol_latest_mtime(d) for d, _, _ in vol_items]
    comp_mtime = max(mtimes)
    existing = db.get_conn().execute(
        "SELECT dir_mtime, library_name, collection, chapter_count, lang FROM books WHERE root_path = ?", (rp,)
    ).fetchone()
    if (
        existing
        and not force
        and abs(float(existing["dir_mtime"]) - comp_mtime) < 0.5
        and str(existing["library_name"]) == library_name
        and str(existing["collection"]) == collection
        and int(existing["chapter_count"]) >= len(vol_items)
        and str(existing["lang"]) != ""
    ):
        return seen_keys, None

    chapters_data: list[dict[str, Any]] = []
    pub_dates: list[str] = []
    tags: list[str] = list(first_parsed.get("tags") or [])
    rating_age = first_parsed.get("rating_age") or "all"
    cover_path = ""
    description = ""

    for idx, (vdir, vparsed, vlabel) in enumerate(vol_items):
        if vparsed.get("publish_date"):
            pub_dates.append(vparsed["publish_date"])
        if vparsed.get("rating_age") == "r18":
            rating_age = "r18"
        if not cover_path:
            for cand_name in ("cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg"):
                cp = vdir / cand_name
                if cp.is_file():
                    cover_path = str(cp.resolve())
                    break
        if not description:
            ci = archive_engine.read_comic_info(vdir, "dir")
            if ci.get("description"):
                description = ci["description"]

        vol_title = vlabel or vparsed["title"]
        sub_chs = _collect_work_dir_chapters(vdir, vol_title)
        for s_idx, sch in enumerate(sub_chs):
            if len(sub_chs) > 1:
                sch["title"] = f"{vol_title} · {sch['title']}"
            else:
                sch["title"] = vol_title
            sch["chapter_num"] = archive_engine.extract_chapter_number(vol_title, float(idx + 1 + s_idx * 0.1))
            chapters_data.append(sch)

    if not chapters_data:
        return seen_keys, None

    fmts = [c["format"] for c in chapters_data]
    primary_fmt = fmts[0] if all(f == fmts[0] for f in fmts) else ("dir" if "dir" in fmts else fmts[0])
    total_size = sum(int(c["size_bytes"]) for c in chapters_data)
    latest_pub = max(pub_dates) if pub_dates else ""
    return seen_keys, {
        "kind": "manga",
        "fmt": primary_fmt,
        "title": base_title,
        "original_title": vol_items[0][0].name,
        "author": first_parsed.get("author") or ("" if collection.startswith("#") else collection),
        "description": description,
        "tags": tags,
        "rating_age": rating_age,
        "library_name": library_name,
        "category": first_parsed.get("category") or category,
        "collection": collection,
        "lang": first_parsed.get("lang") or "",
        "publish_date": latest_pub,
        "is_multi_volume": True,
        "root_path": rp,
        "cover_path": cover_path,
        "dir_mtime": comp_mtime,
        "size_bytes": total_size,
        "chapters_data": chapters_data,
    }


def _scan_manga_multi_volume_group(
    parent_dir: Path,
    base_title: str,
    vol_items: list[tuple[Path, dict[str, Any], str]],
    force: bool,
    seen_paths: set[str],
    *,
    library_name: str = "",
    category: str = "",
    collection: str = "",
    commit: bool = True,
) -> str | None:
    seen_keys, payload = _parse_manga_multi_volume_group(
        parent_dir,
        base_title,
        vol_items,
        force,
        library_name=library_name,
        category=category,
        collection=collection,
    )
    seen_paths.update(seen_keys)
    if not payload:
        return None
    return _upsert_book_and_chapters(**payload, commit=commit)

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


def _scan_worker_count() -> int:
    raw = os.environ.get("SCAN_WORKERS")
    if raw is None:
        try:
            raw = str(db.get_settings().get("scan_workers") or "")
        except Exception:
            raw = ""
    try:
        n = int(raw or _DEFAULT_SCAN_WORKERS)
    except (TypeError, ValueError):
        n = _DEFAULT_SCAN_WORKERS
    return max(1, min(_MAX_SCAN_WORKERS, n))


def _scan_candidates(
    root: Path,
    force: bool,
    seen: set[str],
    stats: dict[str, Any],
    *,
    library_name: str,
    kind_hint: str,
    structure: str,
    category: str,
    collection: str,
) -> None:
    """Concurrently parse candidates under one verified root, then write in stable order in batches."""
    try:
        entries = sorted(root.iterdir(), key=lambda p: archive_engine.filename_natural_sort_key(p.name))
    except OSError as exc:
        stats["errors"].append(f"{root}: {exc}")
        return

    items: list[tuple[str, Any]] = []
    dir_entries: list[Path] = []
    for entry in entries:
        if entry.name.startswith("."):
            continue
        if entry.is_file():
            if not _is_sidecar_poster_file(entry):
                items.append(("single", entry))
        elif entry.is_dir():
            dir_entries.append(entry)

    # Group sibling volume directories for collection/works containers. Flat scans never group.
    is_collection_scope = structure in ("collections", "works", "auto") or bool(collection)
    if is_collection_scope:
        groups: dict[tuple[str, str, str, str], list[tuple[Path, dict[str, Any], str]]] = defaultdict(list)
        singles: list[Path] = []
        for d in dir_entries:
            parsed = parse_manga_work_name(d.name, collection=collection)
            base, vlabel = _extract_manga_series_base(parsed["title"])
            if _MANGA_PACK_RE.match(d.name):
                singles.append(d)
                continue
            key = (parsed["lang"], parsed["author"], parsed["category"], base.lower())
            groups[key].append((d, parsed, vlabel))
        for members in groups.values():
            has_vol_marker = any(bool(vlabel) for _, _, vlabel in members)
            if len(members) >= 2 and has_vol_marker:
                base_display, _ = _extract_manga_series_base(members[0][1]["title"])
                items.append(("manga_group", (root, base_display, members)))
            else:
                for d, _, _ in members:
                    singles.append(d)
        for d in singles:
            items.append(("manga_dir", d))
    else:
        for d in dir_entries:
            if structure == "flat" and not _dir_has_direct_work_media(d):
                continue
            items.append(("manga_dir", d))

    def _parse_candidate(item: tuple[str, Any]) -> tuple[str, Any, list[str], dict[str, Any] | None, Exception | None]:
        kind, payload = item
        try:
            if kind == "single":
                keys, data = _parse_single_file(
                    payload,
                    force,
                    library_name=library_name,
                    category=category,
                    collection=collection,
                    kind_hint=kind_hint,
                )
            elif kind == "manga_group":
                parent, base_display, members = payload
                keys, data = _parse_manga_multi_volume_group(
                    parent,
                    base_display,
                    members,
                    force,
                    library_name=library_name,
                    category=category,
                    collection=collection,
                )
            else:
                keys, data = _parse_manga_work_dir(
                    payload,
                    force,
                    library_name=library_name,
                    category=category,
                    collection=collection,
                    allow_chapter_subdirs=structure != "flat",
                )
            return kind, payload, keys, data, None
        except Exception as exc:
            return kind, payload, [], None, exc

    workers = _scan_worker_count()
    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="scan-parse") as pool:
        pending_writes = 0
        for kind, payload, keys, data, err in pool.map(_parse_candidate, items):
            for key in keys:
                seen.add(key)
            if err is not None:
                label = payload.name if isinstance(payload, Path) else str(kind)
                stats["errors"].append(f"{label}: {err}")
                continue
            if data is None:
                _record_result(None, stats)
                continue
            try:
                res = _upsert_book_and_chapters(**data, commit=False)
                _record_result(res, stats)
                pending_writes += 1
                if pending_writes >= SCAN_BATCH_SIZE:
                    db.get_conn().commit()
                    pending_writes = 0
            except Exception as exc:
                db.get_conn().rollback()
                pending_writes = 0
                label = payload.name if isinstance(payload, Path) else str(kind)
                stats["errors"].append(f"{label}: {exc}")
        if pending_writes:
            db.get_conn().commit()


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
    if depth > max_depth:
        try:
            if root.exists() and root.is_dir():
                stats.setdefault("depth_truncated_paths", []).append(str(root))
                stats["depth_truncated"] = True
        except OSError:
            stats.setdefault("depth_truncated_paths", []).append(str(root))
            stats["depth_truncated"] = True
        return
    if not root.exists() or not root.is_dir():
        return

    # A flat library contains works directly under the root and single-level work
    # folders only; any deeper nesting is not traversed as categories.
    if structure == "flat":
        _scan_candidates(
            root,
            force,
            seen,
            stats,
            library_name=library_name,
            kind_hint=kind_hint,
            structure=structure,
            category=category,
            collection=collection,
        )
        return

    if structure == "works":
        _scan_candidates(
            root,
            force,
            seen,
            stats,
            library_name=library_name,
            kind_hint=kind_hint,
            structure=structure,
            category=category,
            collection=collection,
        )
        return

    try:
        entries = sorted(root.iterdir(), key=lambda p: archive_engine.filename_natural_sort_key(p.name))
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

            # Mode 0: Unified root container (e.g. /LIBRARY/BOOK-EPUB or /LIBRARY/BOOK-MANGA)
            container_hint = _ROOT_CONTAINER_MAP.get(entry.name.upper())
            if container_hint and structure == "auto" and depth == 0:
                c_kind, c_struct = container_hint
                _walk_library(
                    entry,
                    0,
                    max_depth,
                    force,
                    seen,
                    stats,
                    library_name=library_name or entry.name,
                    kind_hint=c_kind,
                    structure=c_struct,
                    category="",
                    collection="",
                )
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
                    structure="collections",
                    category=category,
                    collection=col_name,
                )
                continue

            # Mode 2: Categorized root (Level-1 directories are category containers -> mapped to 2-char names)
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

            child_entries = [p for p in entry.iterdir() if not p.name.startswith(".")]
            child_dirs = [p for p in child_entries if p.is_dir()]
            child_files = [p for p in child_entries if p.is_file()]
            child_ebooks = [p for p in child_files if p.suffix.lower() in config.EBOOK_EXTS]
            child_archives = [p for p in child_files if p.suffix.lower() in config.ARCHIVE_EXTS]
            child_real_imgs = [
                p for p in child_files
                if archive_engine.is_image_name(p.name) and not _is_sidecar_poster_file(p)
            ]
            effective_chapter_dirs, _aux_dirs = _effective_chapter_subdirs(child_dirs)
            child_ebooks_are_epub = bool(child_ebooks) and all(
                f.suffix.lower() == ".epub" for f in child_ebooks
            )
            max_ebook_volumes = 120 if child_ebooks_are_epub else 60

            if child_ebooks and not child_dirs:
                same_ebook_format = (
                    2 <= len(child_ebooks) <= max_ebook_volumes
                    and not child_archives
                    and all(
                        f.suffix.lower() == child_ebooks[0].suffix.lower()
                        for f in child_ebooks
                    )
                )
                is_series_folder = (
                    (same_ebook_format and _ebook_files_are_numbered_series(child_ebooks))
                    or (
                        (structure == "category_inner" or depth >= 1)
                        and (
                            bool(_FICTION_SERIES_RE.match(entry.name))
                            or (
                                len(child_ebooks) >= 2
                                and not child_archives
                                and len(child_ebooks) <= max_ebook_volumes
                                and all(
                                    f.suffix.lower() == child_ebooks[0].suffix.lower()
                                    for f in child_ebooks
                                )
                                and structure == "category_inner"
                            )
                        )
                    )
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
                _scan_candidates(
                    entry,
                    force,
                    seen,
                    stats,
                    library_name=library_name,
                    kind_hint=kind_hint,
                    structure=structure,
                    category=category or _clean_category_name(entry.name),
                    collection=collection,
                )
                continue

            if (
                child_ebooks_are_epub
                and not child_archives
                and child_dirs
                and all(
                    _is_auxiliary_subdir(d) or _is_epub_bonus_dirname(d.name)
                    for d in child_dirs
                )
            ):
                bonus_subdir_epubs: list[Path] = []
                for d in sorted(
                    child_dirs,
                    key=lambda p: archive_engine.filename_natural_sort_key(p.name),
                ):
                    if _is_epub_bonus_dirname(d.name):
                        bonus_subdir_epubs.extend(_collect_epub_files_recursively(d))
                bonus_subdir_epubs.sort(
                    key=lambda p: archive_engine.filename_natural_sort_key(p.name)
                )
                all_epubs = sorted(
                    child_ebooks,
                    key=lambda p: archive_engine.filename_natural_sort_key(p.name),
                ) + bonus_subdir_epubs
                is_series_folder = (
                    2 <= len(all_epubs) <= 120
                    and len(child_ebooks) <= 120
                    and (
                        structure == "category_inner"
                        or bool(_FICTION_SERIES_RE.match(entry.name))
                        or _ebook_files_are_numbered_series(child_ebooks)
                        or bool(bonus_subdir_epubs)
                    )
                )
                if is_series_folder:
                    res = _scan_multi_volume_ebook_dir(
                        entry,
                        all_epubs,
                        force,
                        seen,
                        library_name=library_name,
                        category=category,
                        collection=collection,
                    )
                    _record_result(res, stats)
                    continue

            if child_ebooks and child_dirs:
                if structure in ("collections", "works"):
                    for d in child_dirs:
                        if d.name.startswith(".") or _is_auxiliary_subdir(d):
                            continue
                        _walk_library(
                            d,
                            depth + 1,
                            max_depth,
                            force,
                            seen,
                            stats,
                            library_name=library_name,
                            kind_hint=kind_hint,
                            structure="works",
                            category=category,
                            collection=collection,
                        )
                else:
                    _scan_candidates(
                        entry,
                        force,
                        seen,
                        stats,
                        library_name=library_name,
                        kind_hint=kind_hint,
                        structure=structure,
                        category=category or _clean_category_name(entry.name),
                        collection=collection,
                    )
                continue

            has_chapter_subdirs = _is_manga_directory_with_chapters(child_dirs)
            if (
                child_real_imgs
                or (has_chapter_subdirs and not child_ebooks)
                or (child_archives and not child_dirs and not child_ebooks)
            ):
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

            # A category container (or a work-bucket directory) is scanned in one
            # concurrent pass over its direct candidates rather than recursively
            # descending into every child as a separate category. In categorized
            # mode, the first-level category directory is the container.
            # Work-bucket category dirs are scanned concurrently; collection
            # groups recurse with collection scope preserved so volume groups work.
            next_category = category
            next_collection = collection
            next_structure = structure
            if structure in ("collections", "works"):
                if len(child_dirs) == 1 and not child_ebooks:
                    next_collection = collection or entry.name
                    next_structure = "works"
                else:
                    _scan_candidates(
                        entry,
                        force,
                        seen,
                        stats,
                        library_name=library_name,
                        kind_hint=kind_hint,
                        structure=structure,
                        category=category,
                        collection=collection,
                    )
                    continue
            elif structure == "category_inner":
                next_category = category or _clean_category_name(entry.name)
            _walk_library(
                entry,
                depth + 1,
                max_depth,
                force,
                seen,
                stats,
                library_name=library_name,
                kind_hint=kind_hint,
                structure=next_structure,
                category=next_category,
                collection=next_collection,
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
                    "path": p,
                    "kind_hint": str(item.get("kind_hint") or "auto").strip().lower(),
                    "structure": str(item.get("structure") or "auto").strip().lower(),
                }
            )
    if not out:
        fallback = str(settings.get("library_root") or config.LIBRARY_DIR).strip()
        out.append({"path": fallback, "kind_hint": "auto", "structure": "auto"})
    return out


def run_scan(force: bool = False, scrape_after: bool = False) -> dict[str, Any]:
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

    stats: dict[str, Any] = {
        "scanned": 0,
        "added": 0,
        "updated": 0,
        "removed": 0,
        "errors": [],
        "depth_truncated": False,
        "depth_truncated_paths": [],
    }
    try:
        settings = db.get_settings()
        meta_ver = _get_scanner_meta_version()
        roots = resolve_library_roots(settings)
        max_depth = max(1, min(8, int(settings.get("scan_depth") or 4)))
        seen: set[str] = set()
        active_roots: list[Path] = []
        truncated_paths: list[str] = []
        offline_roots: list[Path] = []

        for rcfg in roots:
            lib_root = Path(rcfg["path"]).resolve()
            if not lib_root.exists():
                stats["errors"].append(f"书库目录不存在: {lib_root}")
                offline_roots.append(lib_root)
                continue
            _walk_library(
                lib_root,
                0,
                max_depth,
                force,
                seen,
                stats,
                library_name=lib_root.name,
                kind_hint=rcfg["kind_hint"],
                structure=rcfg["structure"],
            )
            active_roots.append(lib_root)
        truncated_paths = [str(p) for p in stats.get("depth_truncated_paths", [])]

        if active_roots:
            def _within_active_root(book_path: str) -> bool:
                raw_path = str(book_path).split("::series::", 1)[0]
                try:
                    bp = Path(raw_path).resolve()
                except OSError:
                    return False
                for tp in truncated_paths:
                    try:
                        if os.path.commonpath([str(bp), tp]) == tp:
                            return False
                    except ValueError:
                        continue
                for off in offline_roots:
                    try:
                        if os.path.commonpath([str(bp), str(off)]) == str(off):
                            return False
                    except ValueError:
                        continue
                for ar in active_roots:
                    try:
                        if os.path.commonpath([str(bp), str(ar)]) == str(ar):
                            return True
                    except ValueError:
                        continue
                return False

            rows = db.get_conn().execute(
                "SELECT id, root_path, cover_hash FROM books WHERE source_type = 'local'"
            ).fetchall()
            to_delete = [
                int(r["id"])
                for r in rows
                if r["root_path"] not in seen and _within_active_root(str(r["root_path"]))
            ]
            if to_delete:
                with db.write_tx() as wconn:
                    for bid in to_delete:
                        wconn.execute("DELETE FROM books WHERE id = ?", (bid,))
                        db.delete_book_fts(wconn, bid)
                stats["removed"] = len(to_delete)
            if truncated_paths:
                stats["errors"].append("部分目录超出扫描深度，已仅跳过对应子树的缺失条目清理")

            valid_hashes = {
                str(r["cover_hash"])
                for r in db.get_conn().execute("SELECT cover_hash FROM books WHERE cover_hash != ''").fetchall()
            }
            thumb_cache.prune_orphan_thumbs(valid_hashes)

        thumb_cache.trim_thumb_cache()

        if meta_ver < _ARCHIVE_MANGA_META_VERSION:
            _set_scanner_meta_version(_ARCHIVE_MANGA_META_VERSION)

        if scrape_after or (settings.get("auto_scrape") and (stats["added"] > 0 or stats["updated"] > 0)):
            from ..metadata import scraper as meta_scraper

            meta_scraper.start_scrape_missing_async(limit=300 if scrape_after else 100)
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
        db.close_thread_conn()
    return result


def start_scan_async(force: bool = False, scrape_after: bool = False) -> dict[str, Any]:
    with _scan_lock:
        if _scan_state["running"]:
            return dict(_scan_state)
    t = threading.Thread(target=run_scan, args=(force, scrape_after), daemon=True, name="library-scanner")
    t.start()
    time.sleep(0.05)
    return get_scan_status()


def scan_single_path(path: Path) -> None:
    try:
        settings = db.get_settings()
        meta_ver = _get_scanner_meta_version()
        roots = resolve_library_roots(settings)
        rp = str(path.resolve())
        lib_name = ""
        for rcfg in roots:
            root_str = str(Path(rcfg["path"]).resolve())
            if rp == root_str or rp.startswith(root_str + os.sep):
                lib_name = Path(root_str).name
                break
        seen: set[str] = set()
        if path.is_file():
            _scan_single_file(path, True, seen, library_name=lib_name)
        elif path.is_dir():
            _scan_manga_work_dir(path, True, seen, library_name=lib_name)
    finally:
        db.close_thread_conn()
