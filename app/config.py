import os
from pathlib import Path

PORT = int(os.environ.get("PORT", "11050"))
HOST = os.environ.get("HOST", "0.0.0.0")
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data")).resolve()
LIBRARY_DIR = Path(os.environ.get("LIBRARY_DIR", "/LIBRARY")).resolve()
WEB_DIR = Path(os.environ.get("WEB_DIR", str(Path(__file__).resolve().parent.parent / "web"))).resolve()

DB_PATH = DATA_DIR / "reader_hub.db"
LEGACY_DB_PATH = DATA_DIR / "manga_hub.db"
THUMBS_DIR = DATA_DIR / "thumbs"
EXTRACTED_CACHE_DIR = DATA_DIR / "cache" / "extracted"
PLUGINS_DIR = DATA_DIR / "sources" / "plugins"

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif"}
ZIP_EXTS = {".cbz", ".zip"}
RAR_EXTS = {".cbr", ".rar"}
SEVENZ_EXTS = {".cb7", ".7z"}
ARCHIVE_EXTS = ZIP_EXTS | RAR_EXTS | SEVENZ_EXTS
EBOOK_EXTS = {".epub", ".pdf", ".txt"}


def ensure_dirs() -> None:
    for d in (DATA_DIR, THUMBS_DIR, EXTRACTED_CACHE_DIR, PLUGINS_DIR):
        d.mkdir(parents=True, exist_ok=True)
    # Seamless migration from legacy manga_hub.db if present
    if not DB_PATH.exists() and LEGACY_DB_PATH.exists():
        for suffix in ("", "-wal", "-shm"):
            src = Path(f"{LEGACY_DB_PATH}{suffix}")
            dst = Path(f"{DB_PATH}{suffix}")
            if src.exists() and not dst.exists():
                try:
                    os.replace(src, dst)
                except OSError:
                    pass
