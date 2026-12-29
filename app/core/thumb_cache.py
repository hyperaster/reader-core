import hashlib
import io
import os
import secrets
import shutil
import threading
import time
import weakref
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps

from .. import config, db

_lru_lock = threading.Lock()
_key_locks_guard = threading.Lock()
_key_locks: weakref.WeakValueDictionary[str, threading.Lock] = weakref.WeakValueDictionary()


def _detect_avif_support() -> bool:
    """Probe once at import time so unsupported Pillow builds never pay a failing encode per page."""
    try:
        Image.init()
        if "AVIF" not in Image.SAVE:
            return False
        buf = io.BytesIO()
        Image.new("RGB", (2, 2), (128, 128, 128)).save(buf, format="AVIF", quality=50)
        return bool(buf.getvalue())
    except Exception:
        return False


_AVIF_SUPPORTED = _detect_avif_support()

_PAGE_DIR_NAME = "pages"
_COVER_DIR_NAME = "covers"
_PAGE_WRITE_TRIM_EVERY = 50
_PAGE_WRITE_COUNTER = 0
_PAGE_WRITE_GUARD = threading.Lock()
_MTIME_REFRESH_SECONDS = 600
_PAGE_MEDIA_TYPES = {"webp": "image/webp", "avif": "image/avif", "jpeg": "image/jpeg", "jpg": "image/jpeg", "png": "image/png"}


def make_key(raw: str) -> str:
    return hashlib.sha1(raw.encode("utf-8", errors="replace")).hexdigest()[:24]


def _covers_dir() -> Path:
    return config.THUMBS_DIR / _COVER_DIR_NAME


def _pages_dir() -> Path:
    return config.THUMBS_DIR / _PAGE_DIR_NAME


def thumb_path_for(key: str) -> Path:
    return _covers_dir() / f"{key}.webp"


def get_key_lock(key: str) -> threading.Lock:
    with _key_locks_guard:
        lk = _key_locks.get(key)
        if lk is None:
            lk = threading.Lock()
            _key_locks[key] = lk
        return lk


def _refresh_lru_mtime(path: Path, now: float | None = None) -> None:
    """Refresh mtime at most once every 10 minutes so true LRU tracking costs almost no I/O."""
    try:
        cur = time.time() if now is None else now
        st = path.stat()
        if cur - st.st_mtime > _MTIME_REFRESH_SECONDS:
            os.utime(path, None)
    except OSError:
        pass


def _normalize_page_format(fmt: str) -> tuple[str, str]:
    target = (fmt or "webp").lower()
    if target == "jpg":
        target = "jpeg"
    if target == "avif" and not _AVIF_SUPPORTED:
        target = "webp"
    if target not in ("webp", "avif", "jpeg", "png"):
        target = "webp"
    ext = "jpg" if target == "jpeg" else target
    return target, ext


def _page_cache_path(cache_key: str, fmt: str = "webp", quality_preset: str = "standard") -> tuple[Path, str, str]:
    target_fmt, ext = _normalize_page_format(fmt)
    preset = (quality_preset or "standard").lower()
    if preset not in _QUALITY_PROFILES:
        preset = "standard"
    ck = make_key(f"pg:{cache_key}:{target_fmt}:{preset}")
    return _pages_dir() / f"pg_{ck}.{ext}", target_fmt, preset


def get_cached_page(
    cache_key: str,
    *,
    fmt: str = "webp",
    quality_preset: str = "standard",
) -> tuple[bytes, str, Path] | None:
    path, target_fmt, _ = _page_cache_path(cache_key, fmt=fmt, quality_preset=quality_preset)
    if not path.is_file():
        return None
    try:
        raw = path.read_bytes()
    except OSError:
        return None
    _refresh_lru_mtime(path)
    return raw, _PAGE_MEDIA_TYPES[target_fmt], path


def _trigger_background_trim() -> None:
    def _job() -> None:
        try:
            trim_thumb_cache()
        except Exception:
            pass

    try:
        threading.Thread(target=_job, name="rdhub-thumb-trim", daemon=True).start()
    except Exception:
        pass


def save_cached_page(
    cache_key: str,
    raw: bytes,
    *,
    fmt: str = "webp",
    quality_preset: str = "standard",
) -> Path:
    global _PAGE_WRITE_COUNTER
    config.ensure_dirs()
    path, _, _ = _page_cache_path(cache_key, fmt=fmt, quality_preset=quality_preset)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".tmp_{path.stem}_{secrets.token_hex(4)}.{path.suffix.lstrip('.')}"
    try:
        tmp.write_bytes(raw)
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    with _PAGE_WRITE_GUARD:
        _PAGE_WRITE_COUNTER += 1
        should_trim = _PAGE_WRITE_COUNTER >= _PAGE_WRITE_TRIM_EVERY
        if should_trim:
            _PAGE_WRITE_COUNTER = 0
    if should_trim:
        _trigger_background_trim()
    return path


def save_cover_bytes(key: str, raw_bytes: bytes, max_width: int = 440) -> str:
    config.ensure_dirs()
    dst = thumb_path_for(key)
    dst.parent.mkdir(parents=True, exist_ok=True)
    with get_key_lock(key):
        with Image.open(io.BytesIO(raw_bytes)) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode not in ("RGB", "RGBA"):
                im = im.convert("RGB")
            elif im.mode == "RGBA":
                bg = Image.new("RGB", im.size, (24, 26, 31))
                bg.paste(im, mask=im.split()[-1])
                im = bg
            if im.width > max_width:
                new_h = max(1, int(im.height * (max_width / float(im.width))))
                im = im.resize((max_width, new_h), Image.Resampling.BILINEAR)
            tmp = dst.parent / f".tmp_{key}_{secrets.token_hex(4)}.webp"
            try:
                im.save(tmp, format="WEBP", quality=82, method=1)
                os.replace(tmp, dst)
            finally:
                if tmp.exists():
                    tmp.unlink(missing_ok=True)
    return key


def generate_placeholder_cover(key: str, title: str, badge: str) -> str:
    config.ensure_dirs()
    dst = thumb_path_for(key)
    dst.parent.mkdir(parents=True, exist_ok=True)
    with get_key_lock(key):
        im = Image.new("RGB", (360, 540), (24, 26, 31))
        draw = ImageDraw.Draw(im)
        for x in range(0, 360, 24):
            draw.line([(x, 0), (x, 540)], fill=(34, 37, 44), width=1)
        for y in range(0, 540, 24):
            draw.line([(0, y), (360, y)], fill=(34, 37, 44), width=1)
        draw.rectangle([0, 0, 360, 12], fill=(243, 199, 4))
        draw.rectangle([28, 36, 132, 68], fill=(243, 199, 4))
        draw.text((40, 46), badge.upper()[:10], fill=(20, 22, 26))
        draw.rectangle([72, 160, 174, 330], outline=(243, 199, 4), width=4)
        draw.rectangle([186, 160, 288, 330], outline=(230, 232, 236), width=4)
        draw.rectangle([90, 184, 156, 226], fill=(42, 46, 56))
        draw.rectangle([90, 244, 156, 304], fill=(42, 46, 56))
        draw.rectangle([204, 184, 270, 212], fill=(42, 46, 56))
        draw.rectangle([204, 226, 270, 254], fill=(42, 46, 56))
        draw.rectangle([204, 268, 270, 304], fill=(42, 46, 56))
        safe = "".join(ch if ord(ch) < 128 else " " for ch in (title or "")).strip()[:28] or "READER HUB ARCHIVE"
        draw.rectangle([24, 460, 336, 510], fill=(32, 35, 42), outline=(64, 68, 78), width=1)
        draw.text((36, 478), safe, fill=(224, 228, 235))
        tmp = dst.parent / f".tmp_{key}_{secrets.token_hex(4)}.webp"
        try:
            im.save(tmp, format="WEBP", quality=82, method=1)
            os.replace(tmp, dst)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
    return key


_QUALITY_PROFILES: dict[str, dict[str, int]] = {
    "standard": {"max_w": 1440, "webp": 80, "avif": 65, "jpeg": 82},
    "high": {"max_w": 2160, "webp": 90, "avif": 78, "jpeg": 90},
    "lossless": {"max_w": 0, "webp": 100, "avif": 100, "jpeg": 100},
}


def transcode_page_image(
    raw_bytes: bytes,
    fmt: str = "webp",
    quality_preset: str = "standard",
    cache_key: str = "",
) -> tuple[bytes, str]:
    target_fmt, _ = _normalize_page_format(fmt)
    preset = (quality_preset or "standard").lower()
    if preset not in _QUALITY_PROFILES:
        preset = "standard"

    if cache_key:
        cached = get_cached_page(cache_key, fmt=target_fmt, quality_preset=preset)
        if cached is not None:
            return cached[0], cached[1]

    def _encode() -> tuple[bytes, str]:
        prof = _QUALITY_PROFILES[preset]
        actual_fmt = target_fmt
        with Image.open(io.BytesIO(raw_bytes)) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode == "RGBA":
                bg = Image.new("RGB", im.size, (18, 20, 24))
                bg.paste(im, mask=im.split()[-1])
                im = bg
            elif im.mode != "RGB":
                im = im.convert("RGB")
            max_w = prof["max_w"]
            if max_w > 0 and im.width > max_w:
                new_h = max(1, int(im.height * (max_w / float(im.width))))
                im = im.resize((max_w, new_h), Image.Resampling.LANCZOS)

            buf = io.BytesIO()
            try:
                if target_fmt == "avif":
                    if not _AVIF_SUPPORTED:
                        raise RuntimeError("AVIF encoder unavailable")
                    im.save(buf, format="AVIF", quality=prof["avif"], speed=6)
                elif target_fmt == "jpeg":
                    im.save(buf, format="JPEG", quality=prof["jpeg"], optimize=True, progressive=True)
                elif target_fmt == "png":
                    im.save(buf, format="PNG")
                else:
                    im.save(
                        buf,
                        format="WEBP",
                        quality=prof["webp"],
                        method=1 if preset != "lossless" else 4,
                    )
            except Exception:
                actual_fmt = "webp"
                buf = io.BytesIO()
                im.save(buf, format="WEBP", quality=prof["webp"], method=1)
        return buf.getvalue(), _PAGE_MEDIA_TYPES[actual_fmt]

    if not cache_key:
        return _encode()

    with get_key_lock(f"page:{cache_key}:{target_fmt}:{preset}"):
        cached = get_cached_page(cache_key, fmt=target_fmt, quality_preset=preset)
        if cached is not None:
            return cached[0], cached[1]
        out_bytes, mime = _encode()
        # If AVIF failed unexpectedly on the exact requested format, keep pre-degraded/predicted path stable.
        actual_fmt = mime.removeprefix("image/").replace("jpg", "jpeg")
        if actual_fmt == target_fmt:
            try:
                save_cached_page(cache_key, out_bytes, fmt=target_fmt, quality_preset=preset)
            except OSError:
                pass
        else:
            try:
                save_cached_page(cache_key, out_bytes, fmt="webp", quality_preset=preset)
            except OSError:
                pass
        return out_bytes, mime


def transcode_page_webp(raw_bytes: bytes, quality: int = 84) -> bytes:
    data, _ = transcode_page_image(raw_bytes, fmt="webp", quality_preset="standard")
    return data


def get_cache_stats() -> dict[str, int]:
    def dir_size(p: Path) -> tuple[int, int]:
        if not p.exists():
            return 0, 0
        total = 0
        cnt = 0
        for root, _, files in os.walk(p):
            if os.path.basename(root).startswith(".tmp_"):
                continue
            for fn in files:
                if fn.startswith(".tmp_"):
                    continue
                fp = os.path.join(root, fn)
                try:
                    total += os.path.getsize(fp)
                    cnt += 1
                except OSError:
                    pass
        return total, cnt

    t_bytes, t_cnt = dir_size(config.THUMBS_DIR)
    e_bytes, e_cnt = dir_size(config.EXTRACTED_CACHE_DIR)
    return {
        "thumb_bytes": t_bytes,
        "thumb_files": t_cnt,
        "extracted_bytes": e_bytes,
        "extracted_files": e_cnt,
    }


def prune_orphan_thumbs(valid_hashes: set[str]) -> int:
    with _lru_lock:
        if not config.THUMBS_DIR.exists():
            return 0
        removed = 0
        # Clean legacy root-level cover/pages artifacts and current covers/ dir.
        candidates: list[Path] = []
        candidates.extend(config.THUMBS_DIR.glob("*.webp"))
        if _covers_dir().exists():
            candidates.extend(_covers_dir().glob("*.webp"))
        for p in candidates:
            if p.name.startswith("pg_"):
                continue
            if p.name.startswith(".tmp_"):
                try:
                    p.unlink(missing_ok=True)
                except OSError:
                    pass
                continue
            if p.stem not in valid_hashes:
                try:
                    p.unlink(missing_ok=True)
                    removed += 1
                except OSError:
                    pass
        if _covers_dir().exists():
            for p in _covers_dir().glob(".tmp_*"):
                try:
                    p.unlink(missing_ok=True)
                except OSError:
                    pass
        return removed


def _collect_files(root: Path) -> tuple[list[tuple[Path, os.stat_result]], int]:
    items: list[tuple[Path, os.stat_result]] = []
    total = 0
    if not root.exists():
        return items, total
    for p in root.iterdir():
        if p.name.startswith(".tmp_") or not p.is_file():
            continue
        try:
            st = p.stat()
        except OSError:
            continue
        items.append((p, st))
        total += st.st_size
    return items, total


def trim_thumb_cache() -> int:
    with _lru_lock:
        max_mb = int(db.get_settings().get("thumb_cache_max_mb") or 512)
        max_bytes = max(32, max_mb) * 1024 * 1024
        if not config.THUMBS_DIR.exists():
            return 0

        pages_items, pages_total = _collect_files(_pages_dir())
        covers_items, covers_total = _collect_files(_covers_dir())
        # Legacy flat-root files were stored alongside the old cover cache; count and clean them too.
        legacy_items, legacy_total = _collect_files(config.THUMBS_DIR)
        legacy_items = [(p, st) for p, st in legacy_items if p.parent == config.THUMBS_DIR]

        total = pages_total + covers_total + legacy_total
        if total <= max_bytes:
            return 0

        removed = 0

        def _evict(items: list[tuple[Path, os.stat_result]]) -> None:
            nonlocal total, removed
            items.sort(key=lambda item: item[1].st_mtime)
            for p, st in items:
                if total <= max_bytes:
                    break
                try:
                    p.unlink(missing_ok=True)
                    total -= st.st_size
                    removed += 1
                except OSError:
                    pass

        # Priority policy: evict pages first, then covers, then very old flat-root leftovers.
        _evict(pages_items)
        _evict(covers_items)
        _evict(legacy_items)
        return removed


def clear_all_caches(clear_thumbs: bool = True, clear_extracted: bool = True) -> dict[str, int]:
    res = {"thumbs_cleared": 0, "extracted_cleared": 0}
    # Lazy import avoids a module cycle with archive_engine/scheduler.
    archive_lock = None
    try:
        from ..library import archive_engine

        archive_lock = archive_engine._extract_lru_lock
    except Exception:
        archive_lock = None

    def _clear_thumbs_locked() -> None:
        if not clear_thumbs or not config.THUMBS_DIR.exists():
            return
        for root, dirs, files in os.walk(config.THUMBS_DIR, topdown=True):
            dirs[:] = [d for d in dirs if not d.startswith(".tmp_")]
            for fn in files:
                if fn.startswith(".tmp_"):
                    continue
                p = Path(root) / fn
                try:
                    p.unlink(missing_ok=True)
                    res["thumbs_cleared"] += 1
                except OSError:
                    pass

    def _clear_extracted_locked() -> None:
        if not clear_extracted or not config.EXTRACTED_CACHE_DIR.exists():
            return
        for p in config.EXTRACTED_CACHE_DIR.iterdir():
            if p.name.startswith(".tmp_"):
                continue
            try:
                if p.is_dir():
                    shutil.rmtree(p, ignore_errors=True)
                else:
                    p.unlink(missing_ok=True)
                res["extracted_cleared"] += 1
            except OSError:
                pass

    with _lru_lock:
        if archive_lock is not None:
            with archive_lock:
                _clear_thumbs_locked()
                _clear_extracted_locked()
        else:
            _clear_thumbs_locked()
            _clear_extracted_locked()
    return res
