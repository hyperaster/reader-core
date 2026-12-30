import hashlib
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import weakref
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

from .. import config, db

_extract_lru_lock = threading.Lock()
_extract_locks_guard = threading.Lock()
_extract_locks: weakref.WeakValueDictionary[str, threading.Lock] = weakref.WeakValueDictionary()
_list_cache_lock = threading.Lock()
_list_cache: dict[tuple[str, float, int], list[str]] = {}

_NAT_RE = re.compile(r"(\d+)")
_CHAP_CN_RE = re.compile(r"第\s*(\d+(?:\.\d+)?)\s*[话話回章卷册集]", re.I)
_CHAP_EN_RE = re.compile(
    r"(?<![A-Za-z])(?:chapter|chap|ch|volume|vol|episode|ep|part)[\s._#-]*(\d+(?:\.\d+)?)",
    re.I,
)
_BRACKET_YEAR_RE = re.compile(r"\[\s*(?:19|20)\d{2}\s*\]")
_BARE_NUM_RE = re.compile(r"(\d+(?:\.\d+)?)")


def natural_sort_key(text: str) -> list[Any]:
    parts = _NAT_RE.split(text or "")
    out: list[Any] = []
    for p in parts:
        if p.isdigit():
            out.append((0, int(p)))
        else:
            out.append((1, p.lower()))
    return out


def filename_natural_sort_key(name: str) -> tuple[Any, ...]:
    """Natural sort key for a file path that ignores the extension when ordering stems.

    Separating the stem from its extension keeps a stem-first volume (e.g. ``Title.epub``)
    before numbered siblings (``Title 2.epub``, ``Title2.epub``, ``Title-2.epub``) instead of
    sorting by the raw filename where the extension's leading ``.`` compares after punctuation.
    """
    normalized = (name or "").replace("\\", "/")
    parts = [seg for seg in normalized.split("/") if seg]
    if not parts:
        return ([], natural_sort_key(""), "")
    dir_segs = parts[:-1]
    base = parts[-1]
    stem, ext = os.path.splitext(base)
    return (
        [natural_sort_key(seg) for seg in dir_segs],
        natural_sort_key(stem.strip()),
        ext.lower(),
    )


def extract_chapter_number(title: str, fallback: float = 0.0) -> float:
    text = title or ""
    # Prefer explicit chapter/volume markers; search each in textual order so "Vol. 2 第3卷" uses Vol. 2.
    candidates = [
        (m.start(), m.group(1))
        for m in (_CHAP_CN_RE.search(text), _CHAP_EN_RE.search(text))
        if m is not None
    ]
    if candidates:
        candidates.sort(key=lambda item: item[0])
        raw = candidates[0][1]
        if raw:
            try:
                return float(raw)
            except ValueError:
                pass
    # Fall back to a bare number, but ignore bracketed 4-digit years like [2024].
    cleaned = _BRACKET_YEAR_RE.sub(" ", text)
    m = _BARE_NUM_RE.search(cleaned)
    if m:
        try:
            return float(m.group(1))
        except ValueError:
            pass
    return fallback


def is_image_name(name: str) -> bool:
    base = os.path.basename(name)
    if not base or base.startswith(".") or "__MACOSX" in name:
        return False
    return os.path.splitext(base)[1].lower() in config.IMAGE_EXTS


def detect_format(path: Path) -> str:
    if path.is_dir():
        return "dir"
    ext = path.suffix.lower()
    return ext.lstrip(".")


def _find_7z_bin() -> str:
    for cand in ("7zz", "7z", "7za"):
        found = shutil.which(cand)
        if found:
            return found
    return ""


def _find_bsdtar_bin() -> str:
    return shutil.which("bsdtar") or ""


def _archive_cache_key(path: Path) -> str:
    st = path.stat()
    raw = f"{path.resolve()}|{st.st_mtime_ns}|{st.st_size}"
    return hashlib.sha1(raw.encode("utf-8", errors="replace")).hexdigest()[:24]


def _get_extract_lock(key: str) -> threading.Lock:
    with _extract_locks_guard:
        lk = _extract_locks.get(key)
        if lk is None:
            lk = threading.Lock()
            _extract_locks[key] = lk
        return lk


def is_solid_archive(path: Path, fmt: str) -> bool:
    if fmt in ("dir", "zip", "cbz"):
        return False
    if not path.is_file():
        return False
    bin7z = _find_7z_bin()
    if fmt in ("7z", "cb7") and bin7z:
        try:
            proc = subprocess.run(
                [bin7z, "l", "-slt", str(path)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=15,
                check=False,
            )
            if proc.returncode != 0:
                return False
            txt = proc.stdout.decode("utf-8", errors="ignore")
            if "Solid = +" in txt:
                return True
            if "Solid = -" in txt:
                return False
        except (OSError, RuntimeError, subprocess.SubprocessError):
            pass
        return True
    if fmt in ("rar", "cbr"):
        try:
            import rarfile  # type: ignore

            with rarfile.RarFile(str(path)) as rf:
                return bool(
                    rf.needs_password()
                    or any(getattr(i, "is_solid", lambda: False)() for i in rf.infolist()[:5])
                )
        except Exception:
            # Corrupt/encrypted RAR: route through the conservative "solid" extraction path.
            return True
    return False


def trim_extracted_cache() -> int:
    with _extract_lru_lock:
        max_mb = int(db.get_settings().get("extract_cache_max_mb") or 1024)
        max_bytes = max(64, max_mb) * 1024 * 1024
        if not config.EXTRACTED_CACHE_DIR.exists():
            return 0
        entries: list[tuple[float, int, Path]] = []
        total = 0
        now = time.time()
        for d in config.EXTRACTED_CACHE_DIR.iterdir():
            if not d.is_dir() or d.name.startswith(".tmp_"):
                continue
            try:
                sz = 0
                mt = d.stat().st_mtime
                marker = d / ".atime"
                if marker.exists():
                    try:
                        mt = marker.stat().st_mtime
                    except OSError:
                        pass
                for root, _, files in os.walk(d):
                    for fn in files:
                        try:
                            sz += os.path.getsize(os.path.join(root, fn))
                        except OSError:
                            pass
            except OSError:
                continue
            total += sz
            # Recent activity window prevents trimming a directory that is actively being read.
            if now - mt < 60:
                continue
            entries.append((mt, sz, d))
        if total <= max_bytes:
            return 0
        entries.sort(key=lambda x: x[0])
        removed = 0
        for _, sz, d in entries:
            if total <= max_bytes:
                break
            shutil.rmtree(d, ignore_errors=True)
            total -= sz
            removed += 1
        return removed


def _assert_no_symlinks(root: Path) -> None:
    for cur_root, dirs, files in os.walk(root, followlinks=False):
        for name in [*dirs, *files]:
            entry = Path(cur_root) / name
            if entry.is_symlink():
                raise PermissionError("归档包含非法符号链接")


def ensure_extracted_cache(path: Path, fmt: str) -> Path:
    config.ensure_dirs()
    key = _archive_cache_key(path)
    target = config.EXTRACTED_CACHE_DIR / key
    done_marker = target / ".done"
    if done_marker.exists():
        try:
            marker = target / ".atime"
            now = time.time()
            if not marker.exists() or now - marker.stat().st_mtime > 30:
                marker.write_text(str(now), encoding="utf-8")
        except OSError:
            pass
        return target

    lk = _get_extract_lock(key)
    with lk:
        if done_marker.exists():
            try:
                marker = target / ".atime"
                now = time.time()
                if not marker.exists() or now - marker.stat().st_mtime > 30:
                    marker.write_text(str(now), encoding="utf-8")
            except OSError:
                pass
            return target
        tmp_dir = config.EXTRACTED_CACHE_DIR / f".tmp_{key}_{secrets.token_hex(4)}"
        shutil.rmtree(tmp_dir, ignore_errors=True)
        tmp_dir.mkdir(parents=True, exist_ok=True)
        ok = False
        try:
            if fmt in ("7z", "cb7"):
                bin7z = _find_7z_bin()
                if bin7z:
                    res = subprocess.run(
                        [bin7z, "x", "-y", f"-o{tmp_dir}", str(path)],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        timeout=180,
                        check=False,
                    )
                    ok = res.returncode == 0
            if not ok and fmt in ("rar", "cbr", "7z", "cb7"):
                bsdtar = _find_bsdtar_bin()
                if bsdtar:
                    res = subprocess.run(
                        [bsdtar, "-xf", str(path), "-C", str(tmp_dir)],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        timeout=180,
                        check=False,
                    )
                    ok = res.returncode == 0
            if not ok and fmt in ("rar", "cbr"):
                bin7z = _find_7z_bin()
                if bin7z:
                    res = subprocess.run(
                        [bin7z, "x", "-y", f"-o{tmp_dir}", str(path)],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        timeout=180,
                        check=False,
                    )
                    ok = res.returncode == 0
            if not ok:
                raise RuntimeError(f"无法解压归档文件: {path.name}")
            _assert_no_symlinks(tmp_dir)
            (tmp_dir / ".done").write_text("1", encoding="utf-8")
            (tmp_dir / ".atime").write_text(str(time.time()), encoding="utf-8")
            shutil.rmtree(target, ignore_errors=True)
            os.replace(tmp_dir, target)
            trim_extracted_cache()
            return target
        except Exception:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            raise


def _list_dir_images(root: Path, recursive: bool = False) -> list[str]:
    out: list[str] = []
    if recursive:
        for r, _, files in os.walk(root):
            for fn in files:
                rel = os.path.relpath(os.path.join(r, fn), root).replace("\\", "/")
                if is_image_name(rel):
                    out.append(rel)
    else:
        for entry in root.iterdir():
            if entry.is_file() and is_image_name(entry.name):
                out.append(entry.name)
    out.sort(key=filename_natural_sort_key)
    return out


def _list_7z_entries(path: Path) -> list[str]:
    bin7z = _find_7z_bin()
    if bin7z:
        try:
            proc = subprocess.run(
                [bin7z, "l", "-slt", str(path)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=30,
                check=False,
            )
        except (OSError, RuntimeError, subprocess.SubprocessError):
            proc = None
        if proc is not None and proc.returncode == 0:
            entries: list[str] = []
            for line in proc.stdout.decode("utf-8", errors="ignore").splitlines():
                if line.startswith("Path = "):
                    p = line[7:].strip().replace("\\", "/")
                    if p != str(path) and is_image_name(p):
                        entries.append(p)
            entries.sort(key=filename_natural_sort_key)
            return entries
    bsdtar = _find_bsdtar_bin()
    if bsdtar:
        try:
            proc = subprocess.run(
                [bsdtar, "-tf", str(path)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=30,
                check=False,
            )
        except (OSError, RuntimeError, subprocess.SubprocessError):
            proc = None
        if proc is not None and proc.returncode == 0:
            entries = [
                ln.strip().replace("\\", "/")
                for ln in proc.stdout.decode("utf-8", errors="ignore").splitlines()
                if is_image_name(ln.strip())
            ]
            entries.sort(key=filename_natural_sort_key)
            return entries
    return []


def list_pages(path: Path, fmt: str) -> list[str]:
    if not path.exists():
        return []
    st = path.stat()
    cache_key = (str(path), st.st_mtime, st.st_size)
    with _list_cache_lock:
        cached = _list_cache.get(cache_key)
        if cached is not None:
            return cached

    pages: list[str] = []
    if fmt == "dir":
        pages = _list_dir_images(path, recursive=False)
    elif fmt in ("cbz", "zip"):
        try:
            with zipfile.ZipFile(path, "r") as zf:
                pages = [n for n in zf.namelist() if not n.endswith("/") and is_image_name(n)]
                pages.sort(key=filename_natural_sort_key)
        except (zipfile.BadZipFile, OSError, RuntimeError):
            pages = []
    elif fmt in ("cb7", "7z", "cbr", "rar"):
        try:
            pages = _list_7z_entries(path)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            pages = []
        if not pages and fmt in ("cbr", "rar"):
            try:
                import rarfile  # type: ignore

                with rarfile.RarFile(str(path)) as rf:
                    pages = [n for n in rf.namelist() if not n.endswith("/") and is_image_name(n)]
                    pages.sort(key=filename_natural_sort_key)
            except Exception:
                pages = []

    with _list_cache_lock:
        if len(_list_cache) > 1024:
            _list_cache.clear()
        _list_cache[cache_key] = pages
    return pages


def read_page(path: Path, fmt: str, page_index: int) -> tuple[bytes, str]:
    pages = list_pages(path, fmt)
    if page_index < 0 or page_index >= len(pages):
        raise IndexError("页码越界")
    member = pages[page_index]
    mime = mimetypes.guess_type(member)[0] or "image/jpeg"

    if fmt == "dir":
        target = (path / member).resolve()
        if os.path.commonpath([str(path.resolve()), str(target)]) != str(path.resolve()):
            raise PermissionError("非法路径")
        return target.read_bytes(), mime

    if fmt in ("cbz", "zip"):
        with zipfile.ZipFile(path, "r") as zf:
            return zf.read(member), mime

    if fmt in ("cb7", "7z", "cbr", "rar"):
        # Use Solid Smart Cache so subsequent page flips are <1ms from local disk!
        try:
            extracted_dir = ensure_extracted_cache(path, fmt)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            raise RuntimeError(f"无法读取归档文件: {path.name}") from exc
        extracted_root = extracted_dir.resolve()

        def _safe_extracted_file(rel: str) -> Path | None:
            raw_path = extracted_dir / rel
            if raw_path.is_symlink():
                return None
            cand = raw_path.resolve()
            try:
                if os.path.commonpath([str(extracted_root), str(cand)]) != str(extracted_root):
                    return None
            except ValueError:
                return None
            if cand.exists() and cand.is_file() and not cand.is_symlink():
                return cand
            return None

        def _touch_extracted_atime() -> None:
            try:
                marker = extracted_dir / ".atime"
                now = time.time()
                if not marker.exists() or now - marker.stat().st_mtime > 30:
                    marker.write_text(str(now), encoding="utf-8")
            except OSError:
                pass

        # Try exact relative match first, then fallback by scanning extracted images
        cand = _safe_extracted_file(member)
        if cand is not None:
            _touch_extracted_atime()
            return cand.read_bytes(), mime
        extracted_pages = _list_dir_images(extracted_dir, recursive=True)
        if page_index < len(extracted_pages):
            cand2 = _safe_extracted_file(extracted_pages[page_index])
            if cand2 is not None:
                _touch_extracted_atime()
                return cand2.read_bytes(), mimetypes.guess_type(cand2.name)[0] or mime
        raise FileNotFoundError(f"归档内未找到页面: {member}")

    raise ValueError(f"不支持的图像章节格式: {fmt}")


def parse_comic_info_xml(xml_bytes: bytes) -> dict[str, Any]:
    out: dict[str, Any] = {}
    try:
        root = ET.fromstring(xml_bytes)
    except Exception:
        return out

    def txt(tag: str) -> str:
        el = root.find(tag)
        return (el.text or "").strip() if el is not None else ""

    title = txt("Series") or txt("Title")
    if title:
        out["title"] = title
    author = txt("Writer") or txt("Penciller") or txt("Author")
    if author:
        out["author"] = author
    summary = txt("Summary")
    if summary:
        out["description"] = summary
    tags: list[str] = []
    for k in ("Genre", "Tags"):
        val = txt(k)
        if val:
            tags.extend([t.strip() for t in re.split(r"[,，;/]", val) if t.strip()])
    if tags:
        out["tags"] = list(dict.fromkeys(tags))[:16]
    age = txt("AgeRating").lower()
    if any(w in age for w in ("18", "adult", "x18", "r18", "mature", "erotica")):
        out["rating_age"] = "r18"
    return out


def read_comic_info(path: Path, fmt: str) -> dict[str, Any]:
    try:
        if fmt == "dir":
            for cand in (path / "ComicInfo.xml", path / "comicinfo.xml"):
                if cand.is_file():
                    return parse_comic_info_xml(cand.read_bytes())
        elif fmt in ("cbz", "zip"):
            with zipfile.ZipFile(path, "r") as zf:
                for n in zf.namelist():
                    if os.path.basename(n).lower() == "comicinfo.xml":
                        return parse_comic_info_xml(zf.read(n))
    except Exception:
        pass
    return {}
