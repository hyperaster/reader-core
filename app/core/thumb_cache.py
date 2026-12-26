import hashlib
import io
import os
import shutil
import threading
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps

from .. import config, db

_lru_lock = threading.Lock()
_key_locks_guard = threading.Lock()
_key_locks: dict[str, threading.Lock] = {}


def make_key(raw: str) -> str:
    return hashlib.sha1(raw.encode("utf-8", errors="replace")).hexdigest()[:24]


def thumb_path_for(key: str) -> Path:
    return config.THUMBS_DIR / f"{key}.webp"


def get_key_lock(key: str) -> threading.Lock:
    with _key_locks_guard:
        lk = _key_locks.get(key)
        if lk is None:
            if len(_key_locks) > 4096:
                _key_locks.clear()
            lk = threading.Lock()
            _key_locks[key] = lk
        return lk


def save_cover_bytes(key: str, raw_bytes: bytes, max_width: int = 440) -> str:
    config.ensure_dirs()
    dst = thumb_path_for(key)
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
            tmp = dst.parent / f".tmp_{key}_{threading.get_ident()}.webp"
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
        tmp = dst.parent / f".tmp_{key}_{threading.get_ident()}.webp"
        try:
            im.save(tmp, format="WEBP", quality=82, method=1)
            os.replace(tmp, dst)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
    return key


_QUALITY_PROFILES: dict[str, dict[str, int]] = {
    "low": {"max_w": 1080, "webp": 65, "avif": 52, "jpeg": 68},
    "standard": {"max_w": 1440, "webp": 80, "avif": 65, "jpeg": 82},
    "high": {"max_w": 2160, "webp": 90, "avif": 78, "jpeg": 90},
    "lossless": {"max_w": 0, "webp": 96, "avif": 88, "jpeg": 95},
}


def transcode_page_image(
    raw_bytes: bytes,
    fmt: str = "webp",
    quality_preset: str = "standard",
    cache_key: str = "",
) -> tuple[bytes, str]:
    target_fmt = (fmt or "webp").lower()
    if target_fmt not in ("webp", "avif", "jpeg"):
        target_fmt = "webp"
    prof = _QUALITY_PROFILES.get((quality_preset or "standard").lower(), _QUALITY_PROFILES["standard"])
    ext = "jpg" if target_fmt == "jpeg" else target_fmt
    mime_map = {"webp": "image/webp", "avif": "image/avif", "jpeg": "image/jpeg"}

    cache_path: Path | None = None
    if cache_key:
        config.ensure_dirs()
        ck = make_key(f"pg:{cache_key}:{target_fmt}:{quality_preset}")
        cache_path = config.THUMBS_DIR / f"pg_{ck}.{ext}"
        if cache_path.is_file():
            try:
                return cache_path.read_bytes(), mime_map[target_fmt]
            except OSError:
                pass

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
        actual_fmt = target_fmt
        try:
            if target_fmt == "avif":
                im.save(buf, format="AVIF", quality=prof["avif"], speed=6)
            elif target_fmt == "jpeg":
                im.save(buf, format="JPEG", quality=prof["jpeg"], optimize=True, progressive=True)
            else:
                im.save(buf, format="WEBP", quality=prof["webp"], method=1 if quality_preset != "lossless" else 4)
        except Exception:
            actual_fmt = "webp"
            buf = io.BytesIO()
            im.save(buf, format="WEBP", quality=prof["webp"], method=1)
        out_bytes = buf.getvalue()

    if cache_path and actual_fmt == target_fmt:
        try:
            tmp = cache_path.parent / f".tmp_{cache_path.stem}_{threading.get_ident()}.{ext}"
            tmp.write_bytes(out_bytes)
            os.replace(tmp, cache_path)
        except OSError:
            pass

    return out_bytes, mime_map[actual_fmt]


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
            for fn in files:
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
        for p in config.THUMBS_DIR.glob("*.webp"):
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
        return removed


def trim_thumb_cache() -> int:
    with _lru_lock:
        max_mb = int(db.get_settings().get("thumb_cache_max_mb") or 512)
        max_bytes = max(32, max_mb) * 1024 * 1024
        if not config.THUMBS_DIR.exists():
            return 0
        items: list[tuple[float, int, Path]] = []
        total = 0
        for p in config.THUMBS_DIR.iterdir():
            if not p.is_file() or p.name.startswith(".tmp_"):
                continue
            try:
                st = p.stat()
                items.append((st.st_atime or st.st_mtime, st.st_size, p))
                total += st.st_size
            except OSError:
                pass
        if total <= max_bytes:
            return 0
        items.sort(key=lambda x: x[0])
        removed = 0
        for _, sz, p in items:
            if total <= max_bytes:
                break
            try:
                p.unlink(missing_ok=True)
                total -= sz
                removed += 1
            except OSError:
                pass
        return removed


def clear_all_caches(clear_thumbs: bool = True, clear_extracted: bool = True) -> dict[str, int]:
    res = {"thumbs_cleared": 0, "extracted_cleared": 0}
    if clear_thumbs and config.THUMBS_DIR.exists():
        for p in config.THUMBS_DIR.glob("*"):
            try:
                if p.is_file():
                    p.unlink(missing_ok=True)
                    res["thumbs_cleared"] += 1
            except OSError:
                pass
    if clear_extracted and config.EXTRACTED_CACHE_DIR.exists():
        for p in config.EXTRACTED_CACHE_DIR.iterdir():
            try:
                if p.is_dir():
                    shutil.rmtree(p, ignore_errors=True)
                else:
                    p.unlink(missing_ok=True)
                res["extracted_cleared"] += 1
            except OSError:
                pass
    return res
