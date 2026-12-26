import mimetypes
import queue
import re
import threading
import time
import xml.sax.saxutils as saxutils
import zipfile
from pathlib import Path
from typing import Any

from .. import config, db
from ..core import http_client, notify
from ..library import scanner
from . import registry

_SAFE_NAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_job_queue: "queue.Queue[int]" = queue.Queue()
_worker_started = False
_worker_lock = threading.Lock()


def _safe_filename(name: str) -> str:
    cleaned = _SAFE_NAME_RE.sub("_", (name or "").strip()).strip(". ")
    return cleaned[:100] or "untitled"


def _build_comic_info_xml(book_title: str, chapter_title: str, author: str, page_count: int) -> str:
    esc = saxutils.escape
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        "<ComicInfo>\n"
        f"  <Series>{esc(book_title)}</Series>\n"
        f"  <Title>{esc(chapter_title)}</Title>\n"
        f"  <Writer>{esc(author)}</Writer>\n"
        f"  <PageCount>{page_count}</PageCount>\n"
        "  <Notes>Archived by READER HUB</Notes>\n"
        "</ComicInfo>\n"
    )


def _process_job(job_id: int) -> None:
    row = db.get_conn().execute("SELECT * FROM download_jobs WHERE id = ?", (job_id,)).fetchone()
    if not row:
        return
    job = dict(row)
    now = int(time.time())
    with db.write_tx() as conn:
        conn.execute(
            "UPDATE download_jobs SET status = 'downloading', error_msg = '', updated_at = ? WHERE id = ?",
            (now, job_id),
        )

    try:
        adapter = registry.build_adapter(job["source_id"])
        pages = adapter.pages(job["remote_chapter_id"])
        if not pages:
            raise RuntimeError("章节未返回任何图片页")

        with db.write_tx() as conn:
            conn.execute(
                "UPDATE download_jobs SET total_pages = ?, updated_at = ? WHERE id = ?",
                (len(pages), int(time.time()), job_id),
            )

        settings = db.get_settings()
        base_dir = Path(str(settings.get("download_dir") or settings.get("library_root") or config.LIBRARY_DIR)).resolve()
        series_dir = base_dir / _safe_filename(job["book_title"])
        series_dir.mkdir(parents=True, exist_ok=True)
        out_cbz = series_dir / f"{_safe_filename(job['chapter_title'])}.cbz"
        tmp_cbz = out_cbz.with_suffix(".cbz.part")

        with zipfile.ZipFile(tmp_cbz, "w", compression=zipfile.ZIP_STORED) as zf:
            for idx, img_url in enumerate(pages):
                st, rh, raw, _ = http_client.fetch(
                    img_url,
                    headers=adapter.image_headers(img_url),
                    timeout=30.0,
                    use_proxy=adapter.use_proxy,
                    allow_private=False,
                )
                if st >= 400 or not raw:
                    raise RuntimeError(f"第 {idx + 1} 页下载失败 (HTTP {st})")
                ctype = rh.get("content-type", "image/jpeg").split(";", 1)[0].strip()
                if not ctype.startswith("image/"):
                    ctype = "image/jpeg"
                raw, ctype = adapter.process_image(img_url, raw, ctype)
                ext = mimetypes.guess_extension(ctype) or ".jpg"
                if ext == ".jpe":
                    ext = ".jpg"
                zf.writestr(f"{idx + 1:04d}{ext}", raw)
                with db.write_tx() as conn:
                    conn.execute(
                        "UPDATE download_jobs SET progress = ?, updated_at = ? WHERE id = ?",
                        (idx + 1, int(time.time()), job_id),
                    )
            zf.writestr(
                "ComicInfo.xml",
                _build_comic_info_xml(job["book_title"], job["chapter_title"], "", len(pages)).encode("utf-8"),
            )

        tmp_cbz.replace(out_cbz)
        scanner.scan_single_path(series_dir)

        with db.write_tx() as conn:
            conn.execute(
                "UPDATE download_jobs SET status = 'completed', progress = ?, output_path = ?, updated_at = ? WHERE id = ?",
                (len(pages), str(out_cbz), int(time.time()), job_id),
            )
        notify.send_ntfy(
            "[READER HUB] 章节归档完成",
            f"作品：{job['book_title']}\n章节：{job['chapter_title']} ({len(pages)}P)\n状态：已归档为 CBZ 并入库",
        )
    except Exception as exc:
        with db.write_tx() as conn:
            conn.execute(
                "UPDATE download_jobs SET status = 'failed', error_msg = ?, updated_at = ? WHERE id = ?",
                (str(exc)[:300], int(time.time()), job_id),
            )


def _worker_loop() -> None:
    try:
        while True:
            job_id = _job_queue.get()
            try:
                _process_job(job_id)
            except Exception:
                pass
            finally:
                db.close_thread_conn()
                _job_queue.task_done()
    finally:
        db.close_thread_conn()


def ensure_worker() -> None:
    global _worker_started
    with _worker_lock:
        if _worker_started:
            return
        _worker_started = True
        # Re-queue orphaned jobs interrupted by container restart
        try:
            now = int(time.time())
            with db.write_tx() as conn:
                conn.execute(
                    "UPDATE download_jobs SET status = 'queued', updated_at = ? WHERE status = 'downloading'",
                    (now,),
                )
            rows = db.get_conn().execute(
                "SELECT id FROM download_jobs WHERE status = 'queued' ORDER BY id ASC"
            ).fetchall()
            for r in rows:
                _job_queue.put(int(r["id"]))
        except Exception:
            pass
        t = threading.Thread(target=_worker_loop, daemon=True, name="cbz-downloader")
        t.start()


def enqueue_chapter_download(
    user_id: int,
    source_id: str,
    remote_book_id: str,
    remote_chapter_id: str,
    book_title: str,
    chapter_title: str,
) -> dict[str, Any]:
    ensure_worker()
    now = int(time.time())
    with db.write_tx() as conn:
        cur = conn.execute(
            """
            INSERT INTO download_jobs (
                user_id, source_id, remote_book_id, remote_chapter_id,
                book_title, chapter_title, status, progress, total_pages,
                output_path, error_msg, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, 0, '', '', ?, ?)
            """,
            (user_id, source_id, remote_book_id, remote_chapter_id, book_title, chapter_title, now, now),
        )
        jid = int(cur.lastrowid)
        row = conn.execute("SELECT * FROM download_jobs WHERE id = ?", (jid,)).fetchone()
    _job_queue.put(jid)
    assert row is not None
    return dict(row)


def list_jobs(user_id: int, is_admin: bool, limit: int = 50) -> list[dict[str, Any]]:
    conn = db.get_conn()
    if is_admin:
        rows = conn.execute("SELECT * FROM download_jobs ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM download_jobs WHERE user_id = ? ORDER BY id DESC LIMIT ?",
            (user_id, limit),
        ).fetchall()
    return [dict(r) for r in rows]
