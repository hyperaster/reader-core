import logging
import threading
import time
from typing import Any

from .. import db
from ..library import archive_engine, scanner
from ..suwayomi import client as suwayomi_client
from . import notify, thumb_cache

logger = logging.getLogger(__name__)

_stop_event = threading.Event()
_thread: threading.Thread | None = None
_cloud_poll_lock = threading.Lock()

_LAST_AUTO_SCAN_KEY = "last_auto_scan_at"
_LAST_CLOUD_POLL_KEY = "last_cloud_poll_at"


def _read_meta_timestamp(key: str) -> float:
    raw = db.get_meta(key, "")
    if not raw:
        return 0.0
    try:
        return float(raw)
    except (TypeError, ValueError):
        return 0.0


def _write_meta_timestamp(key: str, value: float) -> None:
    try:
        db.set_meta(key, str(value))
    except Exception:
        logger.warning("读取/写入 meta 时间戳失败: %s", key, exc_info=True)


def check_cloud_shelf_updates(user_id: int | None = None) -> dict[str, Any]:
    if not _cloud_poll_lock.acquire(blocking=False):
        return {"checked": 0, "updated": 0, "details": [], "errors": ["云端追更检查正在进行中"]}
    try:
        return _check_cloud_shelf_updates_locked(user_id=user_id)
    finally:
        _cloud_poll_lock.release()


def _check_cloud_shelf_updates_locked(user_id: int | None = None) -> dict[str, Any]:
    s = db.get_settings()
    if not s.get("cloud_enabled"):
        return {"checked": 0, "updated": 0, "details": [], "errors": []}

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

    # Group all tracked shelf items by (source, remote work) so each remote work is fetched once
    # and fanned out to every subscribing user's shelf entry.
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for r in rows:
        item = dict(r)
        sid = str(item.get("cloud_source_id") or "").strip()
        rid = str(item.get("cloud_remote_id") or "").strip()
        if not sid or not rid:
            continue
        groups.setdefault((sid, rid), []).append(item)

    checked = 0
    updated_titles: list[str] = []
    notified_lines: list[str] = []
    notified_keys: set[tuple[str, str, str]] = set()
    errors: list[str] = []
    now = int(time.time())

    for (sid, rid), items in groups.items():
        tip = items[0].get("title", rid) if items else rid
        if not rid.isdigit():
            errors.append(f"{tip}: 无效的云端漫画 ID: {rid}")
            continue
        try:
            chs = suwayomi_client.get_manga_chapters(rid)
        except Exception as exc:
            errors.append(f"{tip}: {exc}")
            continue

        cnt = len(chs)
        latest_title = ""
        if chs:
            first_num = archive_engine.extract_chapter_number(str(chs[0].get("title") or ""))
            last_num = archive_engine.extract_chapter_number(str(chs[-1].get("title") or ""))
            latest_ch = chs[0] if first_num > last_num else chs[-1]
            latest_title = str(latest_ch.get("title") or "")

        group_updates: list[tuple[str, int, int, int, int]] = []
        for item in items:
            latest_for_item = latest_title or str(item.get("latest_chapter") or "")
            prev_cnt = int(item.get("known_chapter_count") or 0)
            diff = max(0, cnt - prev_cnt) if prev_cnt > 0 else 0
            unread = int(item.get("unread_count") or 0) + diff
            group_updates.append((latest_for_item, cnt, unread, now, int(item["id"])))
            checked += 1
            if diff > 0:
                title_line = f"《{item['title']}》+{diff} 话 ({latest_for_item})"
                updated_titles.append(title_line)
                # Deduplicate NTFY notifications across users sharing the same remote work/chapter.
                dedupe_key = (sid, rid, latest_for_item)
                if dedupe_key not in notified_keys:
                    notified_keys.add(dedupe_key)
                    notified_lines.append(title_line)

        with db.write_tx() as wconn:
            for latest_for_item, cnt_val, unread_val, checked_at, item_id in group_updates:
                wconn.execute(
                    """
                    UPDATE shelf_items
                    SET latest_chapter = ?, known_chapter_count = ?, unread_count = ?, last_checked_at = ?
                    WHERE id = ?
                    """,
                    (latest_for_item, cnt_val, unread_val, checked_at, item_id),
                )

    if notified_lines:
        notify.send_ntfy(
            "[READER HUB] 云端追更提醒",
            "\n".join(f"{i + 1}. {t}" for i, t in enumerate(notified_lines[:10])),
        )

    return {"checked": checked, "updated": len(updated_titles), "details": updated_titles, "errors": errors}


def _loop() -> None:
    last_scan = _read_meta_timestamp(_LAST_AUTO_SCAN_KEY)
    last_poll = _read_meta_timestamp(_LAST_CLOUD_POLL_KEY)
    try:
        while not _stop_event.wait(60.0):
            try:
                s = db.get_settings()
                now = int(time.time())
                scan_hrs = max(0, int(s.get("auto_scan_hours") or 0))
                if scan_hrs > 0 and (now - last_scan) >= scan_hrs * 3600:
                    last_scan = now
                    _write_meta_timestamp(_LAST_AUTO_SCAN_KEY, last_scan)
                    scanner.run_scan(force=False)
                    archive_engine.trim_extracted_cache()
                    thumb_cache.trim_thumb_cache()
                poll_hrs = max(0, int(s.get("cloud_poll_hours") or 0))
                if bool(s.get("cloud_enabled")) and poll_hrs > 0 and (now - last_poll) >= poll_hrs * 3600:
                    last_poll = now
                    _write_meta_timestamp(_LAST_CLOUD_POLL_KEY, last_poll)
                    check_cloud_shelf_updates(user_id=None)
            except Exception as exc:
                logger.warning("定时任务循环异常: %s", exc, exc_info=True)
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
