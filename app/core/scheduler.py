import threading
import time
from typing import Any

from .. import db
from ..library import archive_engine, scanner
from ..sources import registry
from . import notify, thumb_cache

_stop_event = threading.Event()
_thread: threading.Thread | None = None


def check_cloud_shelf_updates(user_id: int | None = None) -> dict[str, Any]:
    conn = db.get_conn()
    if user_id is not None:
        rows = conn.execute(
            "SELECT * FROM shelf_items WHERE item_type = 'cloud' AND track_updates = 1 AND user_id = ?",
            (user_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM shelf_items WHERE item_type = 'cloud' AND track_updates = 1"
        ).fetchall()

    checked = 0
    updated_titles: list[str] = []
    errors: list[str] = []
    now = int(time.time())

    for r in rows:
        item = dict(r)
        sid = item["cloud_source_id"]
        rid = item["cloud_remote_id"]
        if not sid or not rid:
            continue
        checked += 1
        try:
            ad = registry.build_adapter(sid)
            chs = ad.chapters(rid)
            cnt = len(chs)
            latest_title = chs[-1]["title"] if chs else item.get("latest_chapter", "")
            prev_cnt = int(item.get("known_chapter_count") or 0)
            diff = max(0, cnt - prev_cnt) if prev_cnt > 0 else 0
            unread = int(item.get("unread_count") or 0) + diff
            with db.write_tx() as wconn:
                wconn.execute(
                    """
                    UPDATE shelf_items
                    SET latest_chapter = ?, known_chapter_count = ?, unread_count = ?, last_checked_at = ?
                    WHERE id = ?
                    """,
                    (latest_title, cnt, unread, now, item["id"]),
                )
            if diff > 0:
                updated_titles.append(f"《{item['title']}》+{diff} 话 ({latest_title})")
        except Exception as exc:
            errors.append(f"{item['title']}: {exc}")

    if updated_titles:
        notify.send_ntfy(
            "[READER HUB] 云端追更提醒",
            "\n".join(f"{i + 1}. {t}" for i, t in enumerate(updated_titles[:10])),
        )
    return {"checked": checked, "updated": len(updated_titles), "details": updated_titles, "errors": errors}


def _loop() -> None:
    last_scan = time.time()
    last_poll = time.time()
    try:
        while not _stop_event.wait(60.0):
            try:
                s = db.get_settings()
                now = time.time()
                scan_hrs = max(0, int(s.get("auto_scan_hours") or 0))
                if scan_hrs > 0 and (now - last_scan) >= scan_hrs * 3600:
                    last_scan = now
                    scanner.run_scan(force=False)
                    archive_engine.trim_extracted_cache()
                    thumb_cache.trim_thumb_cache()
                poll_hrs = max(0, int(s.get("cloud_poll_hours") or 0))
                if poll_hrs > 0 and (now - last_poll) >= poll_hrs * 3600:
                    last_poll = now
                    check_cloud_shelf_updates(user_id=None)
            except Exception:
                pass
            finally:
                db.close_thread_conn()
    finally:
        db.close_thread_conn()


def start() -> None:
    global _thread
    if _thread and _thread.is_alive():
        return
    _stop_event.clear()
    _thread = threading.Thread(target=_loop, daemon=True, name="rdhub-scheduler")
    _thread.start()


def stop() -> None:
    _stop_event.set()
