import json
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from . import config

DEFAULT_SETTINGS: dict[str, Any] = {
    "library_root": str(config.LIBRARY_DIR),
    "library_roots": [],
    "scan_depth": 4,
    "auto_scan_hours": 6,
    "browse_layout": "pagination",
    "card_density": "standard",
    "page_size": 30,
    "transcode_mode": "always",
    "transcode_format": "webp",
    "transcode_quality": "standard",
    "webp_transcode": True,
    "thumb_cache_max_mb": 512,
    "extract_cache_max_mb": 1024,
    "proxy_enabled": False,
    "proxy_url": "",
    "ntfy_enabled": False,
    "ntfy_host": "",
    "ntfy_base": "",
    "ntfy_topic": "",
    "ntfy_token": "",
    "cloud_poll_hours": 4,
    "cloud_enabled": False,
    "suwayomi_auto_download": True,
    "suwayomi_port": 14567,
    "suwayomi_external_url": "",
    "suwayomi_auth_user": "",
    "suwayomi_auth_pass": "",
    "suwayomi_github_mirror": "",
    # Metadata scraper toggles
    "auto_scrape": False,
    "scrape_douban": True,
    "scrape_bangumi": True,
    "scrape_dlsite": True,
    "scrape_openbd": True,
    "scrape_openlibrary": True,
    "skip_exam_scrape": True,
}

_INT_SETTING_SPECS: dict[str, tuple[int, int, int]] = {
    # key: (default, min, max)
    "scan_depth": (4, 1, 8),
    "auto_scan_hours": (6, 0, 168),
    "thumb_cache_max_mb": (512, 32, 65536),
    "extract_cache_max_mb": (1024, 32, 131072),
    "cloud_poll_hours": (4, 0, 168),
    "suwayomi_port": (14567, 1024, 65535),
}

_LEGACY_READER_SETTING_KEYS: tuple[str, ...] = (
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

EPUB_BONUS_DIR_NAMES: frozenset[str] = frozenset({
    "特典",
    "bonus",
    "extra",
    "extras",
    "ss",
    "番外",
    "短篇",
    "短編",
    "外传",
    "外傳",
    "小册子",
    "小冊子",
    "おまけ",
    "オマケ",
    "append",
    "appendix",
    "special",
    "sp",
})

_EPUB_BONUS_DIR_CJK_KEYWORDS: tuple[str, ...] = (
    "特典",
    "番外",
    "短篇",
    "短編",
    "外传",
    "外傳",
    "小册子",
    "小冊子",
    "おまけ",
    "オマケ",
    "書き下ろし",
    "書下ろし",
)
_EPUB_BONUS_DIR_ASCII_RE = re.compile(
    r"(?<![a-z0-9])(?:bonus|extras?|ss|sp|side[\s._-]*story|"
    r"short[\s._-]*stor(?:y|ies)|special|appendix)(?![a-z0-9])",
    re.ASCII | re.IGNORECASE,
)
_EPUB_BONUS_TITLE_CJK_KEYWORDS: tuple[str, ...] = (
    "購入特典",
    "店舗特典",
    "初回特典",
    "限定特典",
    "特典",
    "書き下ろし",
    "書下ろし",
    "ブックレット",
    "リーフレット",
    "小冊子",
    "小册子",
    "番外編",
    "番外篇",
    "番外",
    "外伝",
    "外传",
    "外傳",
    "短編集",
    "短篇集",
    "短編",
    "短篇",
    "おまけ",
    "オマケ",
)
_EPUB_BONUS_TITLE_ASCII_RE = re.compile(
    r"(?<![a-z0-9])(?:bonus|extra|ss|sp|side[\s._-]*story|"
    r"short[\s._-]*stor(?:y|ies)|special[\s._-]*edition|special|"
    r"booklet|leaflet|omake)(?![a-z0-9])",
    re.ASCII | re.IGNORECASE,
)


def is_epub_bonus_dirname(name: str) -> bool:
    """Return True if a subdirectory name inside an EPUB series folder represents bonus content."""
    low = name.strip().lower()
    if low in EPUB_BONUS_DIR_NAMES:
        return True
    if any(keyword in low for keyword in _EPUB_BONUS_DIR_CJK_KEYWORDS):
        return True
    return bool(_EPUB_BONUS_DIR_ASCII_RE.search(low))


def _epub_bonus_text_matches(text: str) -> bool:
    if not text:
        return False
    low = text.lower()
    if any(keyword in low for keyword in _EPUB_BONUS_TITLE_CJK_KEYWORDS):
        return True
    return bool(_EPUB_BONUS_TITLE_ASCII_RE.search(text))


def classify_epub_chapter_section(
    title: str,
    file_path: str = "",
    book_root_path: str = "",
) -> str:
    """Return 'bonus' if an EPUB volume filename/title or relative subdir indicates bonus/extra content, else 'main'."""
    if file_path and book_root_path:
        try:
            relative = Path(file_path).resolve().relative_to(Path(book_root_path).resolve())
        except (OSError, RuntimeError, ValueError):
            relative = None
        if relative is not None:
            for segment in relative.parts[:-1]:
                if is_epub_bonus_dirname(segment):
                    return "bonus"

    filename_stem = Path(file_path).stem if file_path else ""
    if _epub_bonus_text_matches(filename_stem) or _epub_bonus_text_matches(title):
        return "bonus"
    return "main"


def resolve_epub_chapter_sections(
    chapters_data: list[dict[str, Any]],
    book_root_path: str = "",
) -> list[str]:
    sections = [
        classify_epub_chapter_section(
            str(chapter.get("title") or ""),
            str(chapter.get("file_path") or ""),
            book_root_path,
        )
        for chapter in chapters_data
    ]
    if sections and all(section == "bonus" for section in sections):
        return ["main"] * len(chapters_data)
    return sections


def _sanitize_setting_value(key: str, value: Any) -> Any:
    if key in _INT_SETTING_SPECS:
        default, lo, hi = _INT_SETTING_SPECS[key]
        try:
            if isinstance(value, bool):
                raise ValueError
            n = int(value)
        except (TypeError, ValueError):
            return default
        return max(lo, min(hi, n))
    if key == "page_size":
        try:
            n = int(value)
        except (TypeError, ValueError):
            return 30
        return n if n in (30, 50, 80, 100) else 30
    if key == "browse_layout":
        return value if value in ("pagination", "waterfall") else "pagination"
    if key == "card_density":
        return value if value in ("comfortable", "standard", "compact") else "standard"
    if key == "transcode_quality":
        return value if value in ("standard", "high", "lossless") else "standard"
    if key in ("cloud_enabled", "suwayomi_auto_download"):
        return bool(value)
    if key in (
        "suwayomi_external_url",
        "suwayomi_github_mirror",
        "suwayomi_auth_user",
        "suwayomi_auth_pass",
    ):
        return str(value).strip() if value is not None else ""
    return value


_local = threading.local()
_write_lock = threading.RLock()


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(str(config.DB_PATH), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=15000")
    return conn


def get_conn() -> sqlite3.Connection:
    conn = getattr(_local, "conn", None)
    if conn is None:
        conn = _connect()
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA cache_size=-32000")
        _local.conn = conn
    return conn


def _has_books_fts(conn: sqlite3.Connection) -> bool:
    try:
        row = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'books_fts'"
        ).fetchone()
        return bool(row)
    except sqlite3.Error:
        return False


def close_thread_conn() -> None:
    conn = getattr(_local, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
        _local.conn = None


@contextmanager
def write_tx() -> Iterator[sqlite3.Connection]:
    with _write_lock:
        conn = get_conn()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise


def check_health() -> bool:
    try:
        row = get_conn().execute("SELECT 1 AS ok").fetchone()
        return bool(row and row["ok"] == 1)
    except Exception:
        return False


def _migrate_chapters_sort_v2(conn: sqlite3.Connection) -> None:
    """One-time in-place re-sort of multi-volume chapters preserving chapter IDs and progress."""
    done = conn.execute("SELECT value FROM meta WHERE key = 'chapters_sort_v2'").fetchone()
    if done and str(done["value"]) == "1":
        return

    # Lazy import avoids circular imports: archive_engine/scanner import db at module load.
    from .library import archive_engine, scanner

    def _chapter_vlabel(row: sqlite3.Row) -> str:
        raw_names: list[str] = []
        file_path = str(row["file_path"] or "")
        if file_path:
            raw_names.append(Path(file_path).name)
        title = str(row["title"] or "")
        if title:
            raw_names.append(title)
        for raw in raw_names:
            if not raw:
                continue
            parsed_title = str(scanner.parse_manga_work_name(raw).get("title") or raw)
            _, vlabel = scanner._extract_manga_series_base(parsed_title)
            if vlabel:
                return vlabel
        return ""

    books = conn.execute(
        "SELECT b.id, b.kind, b.format FROM books b "
        "WHERE b.is_multi_volume = 1 "
        "OR (SELECT COUNT(DISTINCT c.file_path) FROM chapters c WHERE c.book_id = b.id) > 1"
    ).fetchall()
    for book in books:
        book_id = int(book["id"])
        chapters = conn.execute(
            "SELECT id, title, file_path, format FROM chapters "
            "WHERE book_id = ? ORDER BY sort_order ASC, id ASC",
            (book_id,),
        ).fetchall()
        if len(chapters) < 2:
            continue

        is_manga_dir = str(book["kind"] or "") == "manga" and any(
            str(ch["format"] or "") == "dir" for ch in chapters
        )
        ordered: list[sqlite3.Row] = chapters
        if is_manga_dir:
            vlabels = [_chapter_vlabel(ch) for ch in chapters]
            has_vlabels = any(bool(v) for v in vlabels)
            has_unnumbered = any(not v for v in vlabels)
            if has_vlabels and has_unnumbered:
                keyed: list[tuple[tuple[Any, ...], sqlite3.Row]] = []
                for ch, vlabel in zip(chapters, vlabels):
                    file_key = archive_engine.filename_natural_sort_key(
                        Path(str(ch["file_path"] or "")).name
                    )
                    if not vlabel:
                        key: tuple[Any, ...] = (0, file_key)
                    else:
                        key = (1, archive_engine.natural_sort_key(vlabel), file_key)
                    keyed.append((key, ch))
                keyed.sort(key=lambda item: item[0])
                ordered = [ch for _, ch in keyed]
            else:
                ordered = sorted(
                    chapters,
                    key=lambda ch: archive_engine.filename_natural_sort_key(
                        Path(str(ch["file_path"] or "")).name
                    ),
                )
        else:
            ordered = sorted(
                chapters,
                key=lambda ch: archive_engine.filename_natural_sort_key(
                    Path(str(ch["file_path"] or "")).name
                ),
            )

        # Update sort_order in place by chapter id so IDs referenced by progress/bookmarks stay valid.
        for new_idx, ch in enumerate(ordered):
            conn.execute(
                "UPDATE chapters SET sort_order = ? WHERE id = ?",
                (new_idx, int(ch["id"])),
            )

    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('chapters_sort_v2', '1') "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )


def _migrate_chapters_section_v1(conn: sqlite3.Connection) -> None:
    """Classify existing multi-volume EPUB chapters in place while preserving chapter IDs and progress."""
    done = conn.execute(
        "SELECT value FROM meta WHERE key = 'chapters_section_migrated_v1'"
    ).fetchone()
    if done and str(done["value"]) == "1":
        return

    chapter_cols = {
        str(row["name"]) for row in conn.execute("PRAGMA table_info(chapters)").fetchall()
    }
    if "section" not in chapter_cols:
        conn.execute("ALTER TABLE chapters ADD COLUMN section TEXT NOT NULL DEFAULT 'main'")

    books = conn.execute(
        "SELECT id, root_path FROM books "
        "WHERE format = 'epub' AND is_multi_volume = 1 ORDER BY id ASC"
    ).fetchall()
    for book in books:
        book_id = int(book["id"])
        chapters = conn.execute(
            "SELECT id, title, file_path, sort_order FROM chapters "
            "WHERE book_id = ? ORDER BY sort_order ASC, id ASC",
            (book_id,),
        ).fetchall()
        if not chapters:
            continue

        sections = resolve_epub_chapter_sections(
            [
                {"title": chapter["title"], "file_path": chapter["file_path"]}
                for chapter in chapters
            ],
            str(book["root_path"] or ""),
        )
        for chapter, section in zip(chapters, sections):
            conn.execute(
                "UPDATE chapters SET section = ? WHERE id = ?",
                (section, int(chapter["id"])),
            )

        if "main" in sections and "bonus" in sections:
            ordered = [
                chapter
                for chapter, section in zip(chapters, sections)
                if section == "main"
            ] + [
                chapter
                for chapter, section in zip(chapters, sections)
                if section == "bonus"
            ]
            for new_idx, chapter in enumerate(ordered):
                conn.execute(
                    "UPDATE chapters SET sort_order = ? WHERE id = ?",
                    (new_idx, int(chapter["id"])),
                )

    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('chapters_section_migrated_v1', '1') "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )


def _ensure_default_shelf_on_conn(
    conn: sqlite3.Connection, user_id: int, scope: str = "local", now: int | None = None
) -> int:
    scope = "cloud" if scope == "cloud" else "local"
    uid = int(user_id)
    row = conn.execute(
        "SELECT id FROM shelves WHERE user_id = ? AND scope = ? AND name = ?",
        (uid, scope, "默认书架"),
    ).fetchone()
    if row:
        return int(row["id"])
    created_at = int(time.time()) if now is None else int(now)
    conn.execute(
        "INSERT OR IGNORE INTO shelves (user_id, name, scope, sort_order, created_at) "
        "VALUES (?, ?, ?, 0, ?)",
        (uid, "默认书架", scope, created_at),
    )
    row = conn.execute(
        "SELECT id FROM shelves WHERE user_id = ? AND scope = ? AND name = ?",
        (uid, scope, "默认书架"),
    ).fetchone()
    return int(row["id"]) if row else 0


def _migrate_shelves_scope_schema(conn: sqlite3.Connection) -> None:
    info = conn.execute("PRAGMA table_info(shelves)").fetchall()
    if not info:
        return
    columns = {str(row["name"]) for row in info}
    has_scope = "scope" in columns
    has_old_unique = False
    has_scoped_unique = False
    if has_scope:
        for idx in conn.execute("PRAGMA index_list(shelves)").fetchall():
            if not int(idx["unique"] or 0):
                continue
            idx_name = str(idx["name"] or "").replace('"', '""')
            if not idx_name:
                continue
            idx_cols = tuple(
                str(col["name"])
                for col in conn.execute(f'PRAGMA index_info("{idx_name}")').fetchall()
            )
            if idx_cols == ("user_id", "name"):
                has_old_unique = True
            elif idx_cols == ("user_id", "scope", "name"):
                has_scoped_unique = True
    if has_scope and has_scoped_unique and not has_old_unique:
        return

    if conn.in_transaction:
        conn.commit()
    conn.execute("PRAGMA foreign_keys=OFF")
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DROP TABLE IF EXISTS shelves__scope_migration")
        conn.execute(
            """
            CREATE TABLE shelves__scope_migration (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                scope TEXT NOT NULL DEFAULT 'local',
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                UNIQUE(user_id, scope, name)
            )
            """
        )
        scope_expr = (
            "CASE WHEN LOWER(TRIM(COALESCE(scope, ''))) = 'cloud' THEN 'cloud' ELSE 'local' END"
            if has_scope
            else "'local'"
        )
        conn.execute(
            """
            INSERT INTO shelves__scope_migration (id, user_id, name, scope, sort_order, created_at)
            SELECT id, user_id, name, %s, sort_order, created_at FROM shelves
            """
            % scope_expr
        )
        conn.execute("DROP TABLE shelves")
        conn.execute("ALTER TABLE shelves__scope_migration RENAME TO shelves")
        conn.commit()
    except Exception:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.execute("PRAGMA foreign_keys=ON")


def _migrate_shelves_scope_v1(conn: sqlite3.Connection) -> None:
    done = conn.execute("SELECT value FROM meta WHERE key = 'shelves_scope_v1'").fetchone()
    if done and str(done["value"]) == "1":
        return

    now = int(time.time())
    users = conn.execute("SELECT id FROM users ORDER BY id ASC").fetchall()
    for user_row in users:
        uid = int(user_row["id"])
        _ensure_default_shelf_on_conn(conn, uid, "local", now)
        cloud_sid = _ensure_default_shelf_on_conn(conn, uid, "cloud", now)
        existing_cloud = {
            (str(row["cloud_source_id"] or ""), str(row["cloud_remote_id"] or ""))
            for row in conn.execute(
                "SELECT si.cloud_source_id, si.cloud_remote_id FROM shelf_items si "
                "JOIN shelves s ON s.id = si.shelf_id AND s.user_id = si.user_id "
                "WHERE si.user_id = ? AND si.item_type = 'cloud' AND s.scope = 'cloud'",
                (uid,),
            ).fetchall()
        }
        rows = conn.execute(
            """
            SELECT si.id, si.cloud_source_id, si.cloud_remote_id
            FROM shelf_items si
            JOIN shelves s ON s.id = si.shelf_id AND s.user_id = si.user_id
            WHERE si.user_id = ? AND si.item_type = 'cloud' AND s.scope = 'local'
            ORDER BY si.added_at ASC, si.id ASC
            """,
            (uid,),
        ).fetchall()
        for row in rows:
            key = (str(row["cloud_source_id"] or ""), str(row["cloud_remote_id"] or ""))
            if key in existing_cloud:
                conn.execute("DELETE FROM shelf_items WHERE id = ? AND user_id = ?", (int(row["id"]), uid))
                continue
            conn.execute(
                "UPDATE shelf_items SET shelf_id = ? WHERE id = ? AND user_id = ?",
                (cloud_sid, int(row["id"]), uid),
            )
            existing_cloud.add(key)

    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('shelves_scope_v1', '1') "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )


def _cleanup_legacy_empty_tables(conn: sqlite3.Connection) -> None:
    for table in ("download_jobs", "source_repos", "user_cloud_progress"):
        exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (table,),
        ).fetchone()
        if not exists:
            continue
        row = conn.execute(f'SELECT COUNT(1) AS c FROM "{table}"').fetchone()
        if row is not None and int(row["c"]) == 0:
            conn.execute(f'DROP TABLE IF EXISTS "{table}"')


def init_db() -> None:
    config.ensure_dirs()
    with write_tx() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                is_admin INTEGER NOT NULL DEFAULT 0,
                token_version INTEGER NOT NULL DEFAULT 1,
                prefs_json TEXT NOT NULL DEFAULT '{}',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS books (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL DEFAULT 'manga',
                format TEXT NOT NULL DEFAULT 'dir',
                title TEXT NOT NULL,
                original_title TEXT NOT NULL DEFAULT '',
                author TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                rating_age TEXT NOT NULL DEFAULT 'all',
                region TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'completed',
                root_path TEXT UNIQUE NOT NULL,
                dir_mtime REAL NOT NULL DEFAULT 0,
                cover_path TEXT NOT NULL DEFAULT '',
                cover_hash TEXT NOT NULL DEFAULT '',
                chapter_count INTEGER NOT NULL DEFAULT 0,
                page_count INTEGER NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                manual_override INTEGER NOT NULL DEFAULT 0,
                source_type TEXT NOT NULL DEFAULT 'local',
                source_id TEXT NOT NULL DEFAULT '',
                remote_id TEXT NOT NULL DEFAULT '',
                library_name TEXT NOT NULL DEFAULT '',
                category TEXT NOT NULL DEFAULT '',
                collection TEXT NOT NULL DEFAULT '',
                lang TEXT NOT NULL DEFAULT '',
                publish_date TEXT NOT NULL DEFAULT '',
                is_multi_volume INTEGER NOT NULL DEFAULT 0,
                publisher TEXT NOT NULL DEFAULT '',
                isbn TEXT NOT NULL DEFAULT '',
                community_rating REAL NOT NULL DEFAULT 0,
                metadata_source TEXT NOT NULL DEFAULT '',
                scraped_at INTEGER NOT NULL DEFAULT 0,
                provider_ids_json TEXT NOT NULL DEFAULT '{}',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_books_kind ON books(kind);
            CREATE INDEX IF NOT EXISTS idx_books_format ON books(format);
            CREATE INDEX IF NOT EXISTS idx_books_updated ON books(updated_at DESC);

            CREATE TABLE IF NOT EXISTS chapters (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                title TEXT NOT NULL,
                chapter_num REAL NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0,
                file_path TEXT NOT NULL,
                format TEXT NOT NULL DEFAULT 'dir',
                section TEXT NOT NULL DEFAULT 'main',
                page_count INTEGER NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                mtime REAL NOT NULL DEFAULT 0,
                is_solid INTEGER NOT NULL DEFAULT 0,
                remote_id TEXT NOT NULL DEFAULT '',
                is_downloaded INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_chapters_book ON chapters(book_id, sort_order);

            CREATE TABLE IF NOT EXISTS user_progress (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                chapter_id INTEGER NOT NULL DEFAULT 0,
                chapter_index INTEGER NOT NULL DEFAULT 0,
                chapter_title TEXT NOT NULL DEFAULT '',
                page_index INTEGER NOT NULL DEFAULT 0,
                total_pages INTEGER NOT NULL DEFAULT 0,
                scroll_pct REAL NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'reading',
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, book_id)
            );
            CREATE INDEX IF NOT EXISTS idx_progress_user_updated ON user_progress(user_id, updated_at DESC);

            CREATE TABLE IF NOT EXISTS user_bookmarks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                chapter_id INTEGER NOT NULL DEFAULT 0,
                chapter_index INTEGER NOT NULL DEFAULT 0,
                chapter_title TEXT NOT NULL DEFAULT '',
                page_index INTEGER NOT NULL DEFAULT 0,
                paragraph_index INTEGER NOT NULL DEFAULT -1,
                scroll_pct REAL NOT NULL DEFAULT 0,
                label TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_bookmarks_user_book ON user_bookmarks(user_id, book_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS shelves (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                scope TEXT NOT NULL DEFAULT 'local',
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                UNIQUE(user_id, scope, name)
            );

            CREATE TABLE IF NOT EXISTS shelf_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                shelf_id INTEGER NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                item_type TEXT NOT NULL DEFAULT 'local',
                book_id INTEGER REFERENCES books(id) ON DELETE CASCADE,
                cloud_source_id TEXT NOT NULL DEFAULT '',
                cloud_remote_id TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                author TEXT NOT NULL DEFAULT '',
                cover_url TEXT NOT NULL DEFAULT '',
                track_updates INTEGER NOT NULL DEFAULT 0,
                latest_chapter TEXT NOT NULL DEFAULT '',
                known_chapter_count INTEGER NOT NULL DEFAULT 0,
                unread_count INTEGER NOT NULL DEFAULT 0,
                last_checked_at INTEGER NOT NULL DEFAULT 0,
                added_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_shelf_items_user ON shelf_items(user_id, shelf_id);
            CREATE INDEX IF NOT EXISTS idx_shelf_items_local_book ON shelf_items(user_id, item_type, book_id);

            CREATE TABLE IF NOT EXISTS cloud_progress (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                source_id TEXT NOT NULL,
                remote_id TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                cover_url TEXT NOT NULL DEFAULT '',
                chapter_id TEXT NOT NULL DEFAULT '',
                chapter_index INTEGER NOT NULL DEFAULT 0,
                chapter_title TEXT NOT NULL DEFAULT '',
                page_index INTEGER NOT NULL DEFAULT 0,
                total_pages INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'reading',
                updated_at INTEGER NOT NULL DEFAULT 0,
                UNIQUE(user_id, source_id, remote_id)
            );
            """
        )
        _migrate_shelves_scope_schema(conn)

        # Safe schema migrations for existing v0.1.0 / v0.1.1 databases
        cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(books)").fetchall()}
        migrations = [
            ("library_name", "TEXT NOT NULL DEFAULT ''"),
            ("category", "TEXT NOT NULL DEFAULT ''"),
            ("collection", "TEXT NOT NULL DEFAULT ''"),
            ("lang", "TEXT NOT NULL DEFAULT ''"),
            ("publish_date", "TEXT NOT NULL DEFAULT ''"),
            ("is_multi_volume", "INTEGER NOT NULL DEFAULT 0"),
            ("publisher", "TEXT NOT NULL DEFAULT ''"),
            ("isbn", "TEXT NOT NULL DEFAULT ''"),
            ("community_rating", "REAL NOT NULL DEFAULT 0"),
            ("metadata_source", "TEXT NOT NULL DEFAULT ''"),
            ("scraped_at", "INTEGER NOT NULL DEFAULT 0"),
            ("provider_ids_json", "TEXT NOT NULL DEFAULT '{}'"),
        ]
        for col_name, col_def in migrations:
            if col_name not in cols:
                conn.execute(f"ALTER TABLE books ADD COLUMN {col_name} {col_def}")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_lib ON books(library_name)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_cat ON books(category)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_col ON books(collection)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_author ON books(author)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_lang ON books(lang)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_pub ON books(publish_date DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_rating_age ON books(rating_age)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_source_type ON books(source_type)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_books_scraped_at ON books(scraped_at)")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_shelf_items_track ON shelf_items(item_type, track_updates)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_shelf_items_cloud "
            "ON shelf_items(user_id, item_type, cloud_source_id, cloud_remote_id)"
        )

        # Safe migration for user_bookmarks.paragraph_index
        bm_cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(user_bookmarks)").fetchall()}
        if "paragraph_index" not in bm_cols:
            conn.execute("ALTER TABLE user_bookmarks ADD COLUMN paragraph_index INTEGER NOT NULL DEFAULT -1")

        chapter_cols = {
            str(r["name"]) for r in conn.execute("PRAGMA table_info(chapters)").fetchall()
        }
        if "section" not in chapter_cols:
            conn.execute("ALTER TABLE chapters ADD COLUMN section TEXT NOT NULL DEFAULT 'main'")

        # Cloud progress reading status
        cp_cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(cloud_progress)").fetchall()}
        if "status" not in cp_cols:
            conn.execute(
                "ALTER TABLE cloud_progress ADD COLUMN status TEXT NOT NULL DEFAULT 'reading'"
            )
        conn.execute(
            "UPDATE cloud_progress SET status = 'reading' "
            "WHERE status IS NULL OR TRIM(status) = ''"
        )

        # Remove legacy removed sources/prefs tables and dead settings cleanly if present
        conn.execute("DROP TABLE IF EXISTS sources")
        conn.execute("DROP TABLE IF EXISTS user_book_prefs")
        conn.execute("DELETE FROM settings WHERE key = 'show_r18_default'")
        _cleanup_legacy_empty_tables(conn)
        _migrate_shelves_scope_v1(conn)

        _migrate_chapters_sort_v2(conn)
        _migrate_chapters_section_v1(conn)

        # Migrate legacy ntfy_url -> ntfy_host if present and ntfy_host not set
        legacy_ntfy = conn.execute("SELECT value_json FROM settings WHERE key = 'ntfy_url'").fetchone()
        if legacy_ntfy:
            try:
                val = json.loads(legacy_ntfy["value_json"])
            except Exception:
                val = ""
            if isinstance(val, str) and val.strip():
                existing_host = conn.execute("SELECT value_json FROM settings WHERE key = 'ntfy_host'").fetchone()
                cur_h = ""
                if existing_host:
                    try:
                        cur_h = str(json.loads(existing_host["value_json"]) or "").strip()
                    except Exception:
                        cur_h = ""
                if not cur_h:
                    conn.execute(
                        "INSERT INTO settings (key, value_json) VALUES ('ntfy_host', ?) "
                        "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                        (json.dumps(val.strip(), ensure_ascii=False),),
                    )

        # Ensure default settings rows exist
        for k, v in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)",
                (k, json.dumps(v, ensure_ascii=False)),
            )

        # FTS5 is optional; silently keep the library usable on SQLite builds without it.
        try:
            conn.execute(
                """
                CREATE VIRTUAL TABLE IF NOT EXISTS books_fts USING fts5(
                    title,
                    original_title,
                    author,
                    tags,
                    collection,
                    category,
                    description
                )
                """
            )
        except sqlite3.Error:
            pass
        else:
            try:
                fts_cnt = int(conn.execute("SELECT COUNT(1) AS c FROM books_fts").fetchone()["c"])
                book_cnt = int(conn.execute("SELECT COUNT(1) AS c FROM books").fetchone()["c"])
                if fts_cnt == 0 and book_cnt > 0:
                    rebuild_books_fts(conn)
            except sqlite3.Error:
                pass


def fts_enabled() -> bool:
    """Return True when the books_fts FTS5 virtual table is available."""
    return _has_books_fts(get_conn())


def _books_fts_row_values(row: sqlite3.Row) -> tuple[Any, ...]:
    tags_raw = row["tags_json"]
    try:
        tags = json.loads(tags_raw or "[]")
        if isinstance(tags, list):
            tags_text = " ".join(str(t) for t in tags if t not in (None, ""))
        elif isinstance(tags, str):
            tags_text = tags
        else:
            tags_text = str(tags or "")
    except Exception:
        tags_text = str(tags_raw or "")
    return (
        row["title"] or "",
        row["original_title"] or "",
        row["author"] or "",
        tags_text,
        row["collection"] or "",
        row["category"] or "",
        row["description"] or "",
    )


def sync_book_fts(conn: sqlite3.Connection, book_id: int) -> None:
    """Insert or replace one book's row in books_fts; no-op without FTS5."""
    if not _has_books_fts(conn):
        return
    try:
        row = conn.execute(
            "SELECT title, original_title, author, tags_json, collection, category, description "
            "FROM books WHERE id = ?",
            (int(book_id),),
        ).fetchone()
        if not row:
            conn.execute("DELETE FROM books_fts WHERE rowid = ?", (int(book_id),))
            return
        values = _books_fts_row_values(row)
        conn.execute("DELETE FROM books_fts WHERE rowid = ?", (int(book_id),))
        conn.execute(
            "INSERT INTO books_fts(rowid, title, original_title, author, tags, collection, category, description) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (int(book_id), *values),
        )
    except sqlite3.Error:
        pass


def delete_book_fts(conn: sqlite3.Connection, book_id: int) -> None:
    """Remove one book's row from books_fts; no-op without FTS5."""
    if not _has_books_fts(conn):
        return
    try:
        conn.execute("DELETE FROM books_fts WHERE rowid = ?", (int(book_id),))
    except sqlite3.Error:
        pass


def rebuild_books_fts(conn: sqlite3.Connection) -> None:
    """Rebuild books_fts from the books table; no-op without FTS5."""
    if not _has_books_fts(conn):
        return
    try:
        conn.execute("DELETE FROM books_fts")
        rows = conn.execute(
            "SELECT id, title, original_title, author, tags_json, collection, category, description "
            "FROM books ORDER BY id"
        ).fetchall()
        for row in rows:
            conn.execute(
                "INSERT INTO books_fts(rowid, title, original_title, author, tags, collection, category, description) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (int(row["id"]), *_books_fts_row_values(row)),
            )
    except sqlite3.Error:
        pass


def get_meta(key: str, default: str = "") -> str:
    row = get_conn().execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else default


def set_meta(key: str, value: str) -> None:
    with write_tx() as conn:
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )


def _load_settings(conn: sqlite3.Connection) -> dict[str, Any]:
    out = dict(DEFAULT_SETTINGS)
    rows = conn.execute("SELECT key, value_json FROM settings").fetchall()
    legacy_ntfy_url = ""
    for r in rows:
        try:
            val = json.loads(r["value_json"])
            if r["key"] == "ntfy_url" and isinstance(val, str):
                legacy_ntfy_url = val.strip()
            elif r["key"] in out:
                out[r["key"]] = val
        except Exception:
            pass
    if not str(out.get("ntfy_host") or "").strip() and legacy_ntfy_url:
        out["ntfy_host"] = legacy_ntfy_url
    for k in list(out.keys()):
        if k in _INT_SETTING_SPECS or k in ("page_size", "browse_layout", "card_density", "transcode_quality"):
            out[k] = _sanitize_setting_value(k, out.get(k))
    return out


def load_legacy_reader_defaults(conn: sqlite3.Connection) -> dict[str, Any]:
    """Read legacy flat reader settings left in the settings table without mutating them."""
    placeholders = ",".join("?" for _ in _LEGACY_READER_SETTING_KEYS)
    rows = conn.execute(
        f"SELECT key, value_json FROM settings WHERE key IN ({placeholders})",
        _LEGACY_READER_SETTING_KEYS,
    ).fetchall()
    out: dict[str, Any] = {}
    for row in rows:
        key = str(row[0])
        try:
            value = json.loads(row[1])
        except Exception:
            continue
        if key in (
            "default_reader_mode",
            "default_local_manga_mode",
            "default_cloud_manga_mode",
            "default_pdf_mode",
        ):
            if isinstance(value, str) and value in ("single", "spread", "webtoon", "webtoon_gap"):
                out[key] = value
        elif key == "default_reader_dir":
            if isinstance(value, str) and value in ("rtl", "ltr"):
                out[key] = value
        elif key in ("default_ebook_mode", "default_epub_mode", "default_txt_mode"):
            if isinstance(value, str) and value in ("paginated", "scroll"):
                out[key] = value
        elif key == "webtoon_gap_px":
            if isinstance(value, int) and not isinstance(value, bool):
                out[key] = max(0, min(20, value))
    return out


def get_settings() -> dict[str, Any]:
    return _load_settings(get_conn())


def update_settings(patch: dict[str, Any]) -> dict[str, Any]:
    with write_tx() as conn:
        cur = _load_settings(conn)
        for k, v in patch.items():
            if k not in DEFAULT_SETTINGS:
                continue
            v = _sanitize_setting_value(k, v)
            cur[k] = v
            conn.execute(
                "INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                (k, json.dumps(v, ensure_ascii=False)),
            )
    return cur


def ensure_default_shelf(user_id: int, scope: str = "local") -> int:
    scope = "cloud" if scope == "cloud" else "local"
    conn = get_conn()
    row = conn.execute(
        "SELECT id FROM shelves WHERE user_id = ? AND scope = ? AND name = ?",
        (int(user_id), scope, "默认书架"),
    ).fetchone()
    if row:
        return int(row["id"])
    with write_tx() as wconn:
        return _ensure_default_shelf_on_conn(wconn, user_id, scope)
