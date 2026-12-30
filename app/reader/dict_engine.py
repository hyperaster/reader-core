"""Managed offline SQLite dictionary engine for ZH, EN, and JA lookups."""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
import unicodedata
import zlib
from collections import deque
from contextlib import closing
from pathlib import Path
from typing import Any, Iterable

from .. import config, db
from ..core import stream_download

logger = logging.getLogger(__name__)

_UA = "ReaderHub-Dict/1.0"
_LANGS = ("zh", "en", "ja")
_LABELS = {"zh": "中文词典", "en": "英语双解词典", "ja": "日语词典"}
_SOURCES = {
    "zh": "chinese-xinhua (word/ci/idiom) + Kaikki zhwiktionary 汉语 · GitHub Releases dicts-latest",
    "en": "ECDICT + Kaikki zhwiktionary 英语 + Kaikki English Wiktionary · GitHub Releases dicts-latest",
    "ja": "Kaikki jawiktionary 日本語 + zhwiktionary 日语 + English Wiktionary (Japanese) + Kanjium accents · GitHub Releases dicts-latest",
}
_DEFAULT_RELEASE_BASE = (
    "https://github.com/hyperaster/reader-core/releases/download/dicts-latest"
)
_CHUNK = 64 * 1024
_MAX_ENTRIES = 6
_MAX_EXAMPLES = 3
_MAX_EXAMPLE_CHARS = 220
_ACTIVE_STATES = ("downloading", "building")


_lang_locks = {lang: threading.RLock() for lang in _LANGS}
_lang_state: dict[str, dict[str, Any]] = {
    lang: {
        "state": "idle",
        "progress_pct": 0,
        "stage": "",
        "downloaded_bytes": 0,
        "total_bytes": 0,
        "error": "",
    }
    for lang in _LANGS
}
_queue_lock = threading.RLock()
_pending_queue: deque[str] = deque()
_active_lang: str | None = None
_worker_thread: threading.Thread | None = None
_stats_lock = threading.Lock()
_stats_cache: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}


def _dicts_dir() -> Path:
    return Path(config.DATA_DIR) / "dicts"


def _dict_path(lang: str) -> Path:
    return _dicts_dir() / f"dict_{lang}.db"


def _release_base() -> str:
    return (
        os.environ.get("READER_HUB_DICT_RELEASE_BASE") or _DEFAULT_RELEASE_BASE
    ).strip().rstrip("/")


def _check_lang(lang: str, *, allow_all: bool = False) -> str:
    value = str(lang or "").strip().lower()
    if allow_all and value == "all":
        return value
    if value not in _LANGS:
        raise ValueError("lang 必须是 zh、en、ja 或 all")
    return value


def _short_error(exc: BaseException, proxy_url: str = "") -> str:
    detail = str(exc).strip() or type(exc).__name__
    proxy = (proxy_url or "").strip()
    if proxy:
        detail = detail.replace(proxy, "<proxy>")
    detail = " ".join(detail.split())
    if len(detail) > 140:
        detail = detail[:137].rstrip() + "..."
    return detail


_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]")
_ASCII_ALPHA_RE = re.compile(r"[A-Za-z]")


def _strip_trailing_punct(value: str) -> str:
    text = str(value or "").strip()
    while text and (
        text[-1].isspace() or unicodedata.category(text[-1]).startswith("P")
    ):
        text = text[:-1].rstrip()
    return text


def _normalize_key(value: str, lang: str) -> str:
    text = unicodedata.normalize("NFKC", str(value or ""))
    text = _strip_trailing_punct(text)
    if lang == "en":
        return " ".join(text.split()).casefold()
    if lang == "ja":
        out: list[str] = []
        for ch in text:
            cp = ord(ch)
            out.append(chr(cp - 0x60) if 0x30A1 <= cp <= 0x30F6 else ch)
        text = "".join(out)
    return " ".join(text.split())


def _detect_lang(word: str) -> str:
    text = unicodedata.normalize("NFKC", str(word or ""))
    if _KANA_RE.search(text):
        return "ja"
    if _ASCII_ALPHA_RE.search(text):
        return "en"
    return "zh"


def _clean_text(value: Any) -> str:
    text = str(value or "").replace("\x00", "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.strip()


def _clean_examples(
    raw_examples: Iterable[Any],
    *,
    limit: int = _MAX_EXAMPLES,
    max_chars: int = _MAX_EXAMPLE_CHARS,
) -> list[dict[str, str]]:
    """Keep up to `limit` concise, deduplicated structured examples."""
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw in raw_examples:
        if isinstance(raw, str):
            text = _clean_text(raw)
            translation = ""
            reading = ""
        elif isinstance(raw, dict):
            text = _clean_text(raw.get("text") or raw.get("example") or "")
            translation = _clean_text(raw.get("translation") or "")
            reading = _clean_text(
                raw.get("roman") or raw.get("reading") or ""
            )
        else:
            continue
        if not text or text.strip(" \t\r\n。．.！!？?；;") in {"无", "暂无"}:
            continue
        if len(text) > max_chars:
            text = text[: max_chars - 1].rstrip() + "…"
        if text in seen:
            continue
        seen.add(text)
        if re.match(
            r"^\(?\s*please\s+add\s+(?:an?\s+)?(?:english\s+)?"
            r"translation\s+of\s+this\s+example\.?\s*\)?$",
            translation,
            flags=re.IGNORECASE,
        ):
            translation = ""
        out.append({
            "text": text,
            "translation": translation,
            "reading": reading,
        })
        if len(out) >= limit:
            break
    return out


_JA_DEINFLECT_MAP: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("ませんでした", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("ました", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("かった", ("い",)),
    ("くない", ("い",)),
    ("なかった", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("ません", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("ない", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("ます", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("いた", ("く",)),
    ("いだ", ("ぐ",)),
    ("した", ("す",)),
    ("った", ("う", "つ", "る")),
    ("んだ", ("ぶ", "む", "ぬ")),
    ("て", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("で", ("る", "ぶ", "ぬ", "む", "ぐ")),
    ("た", ("る", "う", "く", "ぐ", "す", "つ", "ぬ", "ぶ", "む")),
    ("だ", ("る", "ぶ", "ぬ", "む", "ぐ")),
)


def _ja_deinflect_variants(value: str) -> list[str]:
    """Return conservative dictionary-form variants for inflected Japanese."""
    text = _normalize_key(value, "ja")
    out: list[str] = []
    if len(text) < 3:
        return out
    for tail, endings in _JA_DEINFLECT_MAP:
        if not text.endswith(tail) or len(text) <= len(tail):
            continue
        stem = text[: -len(tail)]
        for ending in endings:
            candidate = stem + ending
            if (
                len(candidate) >= 3
                and candidate != text
                and candidate not in out
            ):
                out.append(candidate)
    return out


_EN_IRREGULAR_LEMMAS = {
    "gave": "give", "given": "give", "gives": "give", "went": "go",
    "gone": "go", "did": "do", "done": "do", "was": "be", "were": "be",
    "been": "be", "is": "be", "are": "be", "am": "be", "had": "have",
    "has": "have", "took": "take", "taken": "take", "made": "make",
    "got": "get", "gotten": "get", "came": "come", "saw": "see",
    "seen": "see", "said": "say", "found": "find", "thought": "think",
    "told": "tell", "became": "become", "left": "leave", "felt": "feel",
    "put": "put", "brought": "bring", "began": "begin", "begun": "begin",
    "kept": "keep", "held": "hold", "wrote": "write", "written": "write",
    "stood": "stand", "heard": "hear", "meant": "mean", "met": "meet",
    "ran": "run", "paid": "pay", "sat": "sit", "spoke": "speak",
    "grew": "grow", "grown": "grow", "fell": "fall", "fallen": "fall",
    "sent": "send", "built": "build", "understood": "understand",
    "drew": "draw", "drawn": "draw", "broke": "break", "broken": "break",
    "spent": "spend", "rose": "rise", "drove": "drive", "driven": "drive",
    "bought": "buy", "wore": "wear", "chose": "choose", "chosen": "choose",
    "threw": "throw", "thrown": "throw", "caught": "catch",
    "dealt": "deal", "won": "win", "forgot": "forget",
    "forgotten": "forget", "taught": "teach", "ate": "eat", "eaten": "eat",
    "drank": "drink", "drunk": "drink", "sang": "sing", "sung": "sing",
    "swam": "swim", "swum": "swim", "flew": "fly", "flown": "fly",
    "slept": "sleep", "woke": "wake", "woken": "wake", "rang": "ring",
    "rung": "ring", "stole": "steal", "stolen": "steal",
    "froze": "freeze", "frozen": "freeze", "hid": "hide", "hidden": "hide",
    "rode": "ride", "ridden": "ride", "shook": "shake", "shaken": "shake",
    "bit": "bite", "bitten": "bite", "blew": "blow", "blown": "blow",
    "fought": "fight", "forgave": "forgive", "forgiven": "forgive",
    "beat": "beat", "beaten": "beat", "bent": "bend", "clung": "cling",
    "crept": "creep", "forbade": "forbid", "forbidden": "forbid",
    "knelt": "kneel", "laid": "lay", "lent": "lend", "proven": "prove",
    "quit": "quit", "sewn": "sew", "shed": "shed", "shrank": "shrink",
    "shrunk": "shrink", "sank": "sink", "sunk": "sink", "slid": "slide",
    "smelt": "smell", "sown": "sow", "sped": "speed", "spelt": "spell",
    "split": "split",
}


def _en_fallback_lemmas(token: str) -> list[str]:
    token = _normalize_key(token, "en")
    out: list[str] = []
    if token in _EN_IRREGULAR_LEMMAS:
        out.append(_EN_IRREGULAR_LEMMAS[token])
    rules = (
        ("ies", "y"), ("ied", "y"), ("ing", ""), ("ing", "e"),
        ("ed", ""), ("ed", "e"), ("es", ""), ("s", ""),
    )
    for suffix, replacement in rules:
        if not token.endswith(suffix) or len(token) <= len(suffix) + 1:
            continue
        stem = token[: -len(suffix)] + replacement
        if stem:
            out.append(stem)
        if suffix in ("ing", "ed") and replacement == "":
            raw_stem = token[: -len(suffix)]
            if (
                len(raw_stem) >= 3
                and raw_stem[-1] == raw_stem[-2]
                and raw_stem[-1] not in "lsz"
            ):
                out.append(raw_stem[:-1])
    return list(dict.fromkeys(item for item in out if item and item != token))


def _en_token_lemmas(
    conn: sqlite3.Connection,
    token: str,
    has_forms: bool,
    *,
    extra: Iterable[str] = (),
    limit: int = 12,
) -> list[str]:
    norm = _normalize_key(token, "en")
    out: list[str] = []

    def add(value: Any) -> None:
        item = _normalize_key(str(value or ""), "en")
        if item and " " not in item and item not in out:
            out.append(item)

    add(norm)
    if has_forms and norm:
        try:
            rows = conn.execute(
                "SELECT DISTINCT lemma FROM forms "
                "WHERE form = ? ORDER BY rowid LIMIT 16",
                (norm,),
            ).fetchall()
            for row in rows:
                add(row[0])
        except sqlite3.Error:
            pass
    for item in extra:
        add(item)
    for item in _en_fallback_lemmas(norm):
        add(item)
    return out[:limit]


def _set_lang_state(
    lang: str,
    *,
    state: str | None = None,
    progress_pct: int | None = None,
    stage: str | None = None,
    downloaded_bytes: int | None = None,
    total_bytes: int | None = None,
    error: str | None = None,
) -> None:
    with _lang_locks[lang]:
        info = _lang_state[lang]
        if state is not None:
            info["state"] = state
        if progress_pct is not None:
            info["progress_pct"] = max(0, min(100, int(progress_pct)))
        if stage is not None:
            info["stage"] = stage
        if downloaded_bytes is not None:
            info["downloaded_bytes"] = max(0, int(downloaded_bytes))
        if total_bytes is not None:
            info["total_bytes"] = max(0, int(total_bytes))
        if error is not None:
            info["error"] = error


def _pack_url(lang: str, pack_meta: dict[str, Any]) -> str:
    """Build a release URL without ever trusting an external manifest URL."""
    base = _release_base()
    expected_filename = f"dict_{lang}.db.gz"
    filename = str(
        pack_meta.get("filename") or expected_filename
    ).strip()
    if filename != expected_filename:
        raise RuntimeError("词典发布清单中的数据包文件名无效，请稍后重试")
    claimed_url = str(pack_meta.get("url") or "").strip()
    if claimed_url and claimed_url.startswith(base + "/"):
        return claimed_url
    return f"{base}/{filename}"


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(_CHUNK)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _decompress_pack(lang: str, src: Path, dst: Path) -> str:
    """Stream-decompress a gzip pack to SQLite and return the DB SHA-256."""
    dst.unlink(missing_ok=True)
    try:
        gz_size = src.stat().st_size
    except OSError:
        gz_size = 0
    digest = hashlib.sha256()
    last_pct = 90
    try:
        with src.open("rb") as raw:
            with gzip.GzipFile(fileobj=raw, mode="rb") as gz:
                with dst.open("wb") as out:
                    while True:
                        chunk = gz.read(_CHUNK)
                        if not chunk:
                            break
                        out.write(chunk)
                        digest.update(chunk)
                        if gz_size > 0:
                            ratio = min(
                                1.0, max(0.0, raw.tell() / gz_size)
                            )
                            pct = int(90 + 7 * ratio)
                            if pct > last_pct:
                                last_pct = min(97, pct)
                                _set_lang_state(
                                    lang,
                                    state="building",
                                    progress_pct=last_pct,
                                    stage="解压离线词典数据库...",
                                )
            if gz_size > 0:
                ratio = min(1.0, max(0.0, raw.tell() / gz_size))
                pct = int(90 + 7 * ratio)
                if pct > last_pct:
                    last_pct = min(97, pct)
                    _set_lang_state(
                        lang,
                        state="building",
                        progress_pct=last_pct,
                        stage="解压离线词典数据库...",
                    )
    except (EOFError, gzip.BadGzipFile, zlib.error) as exc:
        raise RuntimeError(
            "词典压缩包已损坏或不完整，请重新下载"
        ) from exc
    return digest.hexdigest()


def _validate_sqlite_db(path: Path) -> None:
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as conn:
            tables = {
                str(row[0])
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            if "entries" not in tables or "meta" not in tables:
                raise RuntimeError("词典数据库缺少 entries 或 meta 表，请重试")
            entries_row = conn.execute(
                "SELECT COUNT(*) FROM entries"
            ).fetchone()
            meta_row = conn.execute("SELECT COUNT(*) FROM meta").fetchone()
            if not entries_row or int(entries_row[0]) <= 0:
                raise RuntimeError("词典数据库条目为空，请重试")
            if not meta_row or int(meta_row[0]) <= 0:
                raise RuntimeError("词典数据库元数据为空，请重试")
    except sqlite3.Error as exc:
        raise RuntimeError("下载的词典数据库无效或已损坏，请重试") from exc


def _dict_worker(lang: str) -> None:
    directory = _dicts_dir()
    directory.mkdir(parents=True, exist_ok=True)
    tmp_gz = directory / f".tmp_{lang}.db.gz"
    tmp_db = directory / f".tmp_{lang}.db"
    final_path = _dict_path(lang)
    proxy_url = ""
    try:
        settings = db.get_settings()
        proxy_url = (
            str(settings.get("proxy_url") or "").strip()
            if settings.get("proxy_enabled")
            else ""
        )
        mirror = str(settings.get("suwayomi_github_mirror") or "").strip()
        base = _release_base()
        _set_lang_state(
            lang,
            state="downloading",
            progress_pct=2,
            downloaded_bytes=0,
            total_bytes=0,
            stage="获取词典清单...",
            error="",
        )
        try:
            manifest_raw = stream_download.fetch_bytes(
                f"{base}/manifest.json",
                proxy_url=proxy_url,
                mirror=mirror,
                user_agent=_UA,
                timeout=30.0,
                max_retries=3,
                max_bytes=2 * 1024 * 1024,
            )
        except Exception as exc:
            detail = _short_error(exc, proxy_url)
            if "404" in detail:
                raise RuntimeError(
                    "词典发布清单中未找到该语种数据包，请稍后重试"
                ) from exc
            raise RuntimeError(f"获取词典清单失败: {detail}") from exc
        try:
            if isinstance(manifest_raw, (bytes, bytearray)):
                manifest_text = bytes(manifest_raw).decode("utf-8-sig")
            elif isinstance(manifest_raw, str):
                manifest_text = manifest_raw.lstrip("\ufeff")
            else:
                raise ValueError("manifest response is not bytes")
            manifest = json.loads(manifest_text)
        except (UnicodeDecodeError, TypeError, ValueError) as exc:
            raise RuntimeError("词典发布清单格式无效，请稍后重试") from exc
        packs = manifest.get("packs") if isinstance(manifest, dict) else None
        pack_meta = packs.get(lang) if isinstance(packs, dict) else None
        if not isinstance(pack_meta, dict):
            raise RuntimeError(
                "词典发布清单中未找到该语种数据包，请稍后重试"
            )

        expected_sha256 = str(pack_meta.get("sha256") or "").strip()
        expected_db_sha256 = str(pack_meta.get("db_sha256") or "").strip()
        try:
            expected_gz_size = max(
                0, int(pack_meta.get("gz_size_bytes") or 0)
            )
        except (TypeError, ValueError):
            expected_gz_size = 0
        pack_url = _pack_url(lang, pack_meta)

        _set_lang_state(
            lang,
            state="downloading",
            progress_pct=4,
            stage=f"下载 {_LABELS[lang]}包",
            downloaded_bytes=0,
            total_bytes=expected_gz_size,
        )
        last_pct = 4
        last_downloaded = 0

        def on_progress(downloaded: int, total: int) -> None:
            nonlocal last_pct, last_downloaded
            downloaded = max(0, int(downloaded or 0))
            total = max(0, int(total or 0))
            eff_total = total if total > 0 else expected_gz_size
            if eff_total > 0:
                pct = int(
                    4 + 80 * min(1.0, downloaded / eff_total)
                )
                pct = max(4, min(84, pct))
                last_pct = pct
            else:
                if downloaded > last_downloaded:
                    last_pct = min(84, last_pct + 1)
                pct = last_pct
            last_downloaded = downloaded
            _set_lang_state(
                lang,
                state="downloading",
                progress_pct=pct,
                stage=f"下载 {_LABELS[lang]}包",
                downloaded_bytes=downloaded,
                total_bytes=eff_total,
            )

        try:
            stream_download.download_file(
                pack_url,
                tmp_gz,
                proxy_url=proxy_url,
                mirror=mirror,
                user_agent=_UA,
                expected_kind="gzip",
                max_retries=5,
                on_progress=on_progress,
            )
        except Exception as exc:
            detail = _short_error(exc, proxy_url)
            raise RuntimeError(
                f"下载 {_LABELS[lang]}包失败: {detail}"
            ) from exc

        _set_lang_state(
            lang,
            state="building",
            progress_pct=86,
            stage="校验数据包完整性...",
        )
        if expected_sha256:
            actual_sha256 = _file_sha256(tmp_gz)
            if actual_sha256.casefold() != expected_sha256.casefold():
                raise RuntimeError("词典压缩包 SHA-256 校验失败，请重试")

        _set_lang_state(
            lang,
            state="building",
            progress_pct=90,
            stage="解压离线词典数据库...",
        )
        actual_db_sha256 = _decompress_pack(lang, tmp_gz, tmp_db)
        _set_lang_state(
            lang,
            state="building",
            progress_pct=98,
            stage="解压离线词典数据库...",
        )
        if expected_db_sha256 and (
            actual_db_sha256.casefold() != expected_db_sha256.casefold()
        ):
            raise RuntimeError("词典数据库 SHA-256 校验失败，请重试")
        _validate_sqlite_db(tmp_db)

        for suffix in ("-wal", "-shm"):
            Path(f"{tmp_db}{suffix}").unlink(missing_ok=True)
        os.replace(tmp_db, final_path)
        for suffix in ("-wal", "-shm"):
            Path(f"{final_path}{suffix}").unlink(missing_ok=True)
        with _stats_lock:
            _stats_cache.pop(str(final_path), None)
        _set_lang_state(
            lang,
            state="ready",
            progress_pct=100,
            stage="ready",
            downloaded_bytes=0,
            total_bytes=0,
            error="",
        )
    except Exception as exc:
        logger.exception("下载或安装 %s 词典失败", lang)
        message = _short_error(exc, proxy_url)
        _set_lang_state(
            lang,
            state="error",
            progress_pct=0,
            stage="error",
            downloaded_bytes=0,
            total_bytes=0,
            error=f"安装词典失败: {message}",
        )
    finally:
        for path in directory.glob(f".tmp_{lang}*"):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass


def _read_db_stats(lang: str) -> dict[str, Any]:
    path = _dict_path(lang)
    empty = {
        "entry_count": 0,
        "size_bytes": 0,
        "updated_at": 0,
        "warnings": [],
        "schema_version": 0,
        "sources": "",
    }
    try:
        stat = path.stat()
    except OSError:
        return empty
    identity = (stat.st_mtime_ns, stat.st_size)
    key = str(path)
    with _stats_lock:
        cached = _stats_cache.get(key)
        if cached and cached[0] == identity:
            return dict(cached[1])
    entry_count = 0
    updated_at = int(stat.st_mtime)
    warnings: list[str] = []
    schema_version = 0
    sources = ""
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as conn:
            meta: dict[str, str] = {}
            if _has_table(conn, "meta"):
                for k, v in conn.execute("SELECT key, value FROM meta"):
                    meta[str(k)] = "" if v is None else str(v)
            try:
                entry_count = int(meta.get("entry_count") or 0)
            except (TypeError, ValueError):
                entry_count = 0
            if not entry_count and _has_table(conn, "entries"):
                row = conn.execute("SELECT COUNT(*) FROM entries").fetchone()
                entry_count = int(row[0]) if row else 0
            try:
                updated_at = int(meta.get("updated_at") or updated_at)
            except (TypeError, ValueError):
                pass
            try:
                schema_version = int(meta.get("schema_version") or 0)
            except (TypeError, ValueError):
                schema_version = 0
            sources = str(meta.get("sources") or "").strip()
            raw_warnings = meta.get("warnings_json")
            if raw_warnings:
                try:
                    decoded = json.loads(raw_warnings)
                except (TypeError, ValueError):
                    decoded = []
                if isinstance(decoded, list):
                    warnings = [
                        item for item in decoded if isinstance(item, str)
                    ]
    except sqlite3.Error:
        pass
    result = {
        "entry_count": entry_count,
        "size_bytes": stat.st_size,
        "updated_at": updated_at,
        "warnings": warnings,
        "schema_version": max(0, schema_version),
        "sources": sources,
    }
    with _stats_lock:
        _stats_cache[key] = (identity, dict(result))
    return result


def _is_lang_active_or_queued(lang: str) -> bool:
    with _queue_lock:
        return _active_lang == lang or lang in _pending_queue


def _queue_worker() -> None:
    global _active_lang, _worker_thread
    while True:
        with _queue_lock:
            if not _pending_queue:
                _worker_thread = None
                return
            lang = _pending_queue.popleft()
            _active_lang = lang
        try:
            _dict_worker(lang)
        except Exception as exc:
            logger.exception("下载或安装 %s 词典失败", lang)
            _set_lang_state(
                lang, state="error", progress_pct=0, stage="error",
                downloaded_bytes=0, total_bytes=0,
                error=f"安装词典失败: {_short_error(exc)}",
            )
        finally:
            with _queue_lock:
                if _active_lang == lang:
                    _active_lang = None


def get_status() -> dict[str, dict[str, Any]]:
    """Return installation and active download/build status for all languages."""
    result: dict[str, dict[str, Any]] = {}
    for lang in _LANGS:
        path = _dict_path(lang)
        installed = path.is_file()
        stats = _read_db_stats(lang) if installed else {
            "entry_count": 0, "size_bytes": 0, "updated_at": 0,
            "warnings": [], "schema_version": 0, "sources": "",
        }
        with _queue_lock:
            active = _is_lang_active_or_queued(lang)
            with _lang_locks[lang]:
                info = dict(_lang_state[lang])
                if active and info["state"] == "idle":
                    info.update(
                        state="downloading", progress_pct=0,
                        downloaded_bytes=0, total_bytes=0,
                        stage="排队等待下载...", error="",
                    )
                if not active and info["state"] in _ACTIVE_STATES:
                    info["state"] = "error" if info.get("error") else "idle"
                if installed and info["state"] == "idle":
                    info.update(
                        state="ready", progress_pct=100, stage="ready",
                        downloaded_bytes=0, total_bytes=0,
                    )
                if not installed and info["state"] == "ready":
                    info.update(
                        state="idle", progress_pct=0, stage="",
                        downloaded_bytes=0, total_bytes=0,
                    )
                if info["state"] == "ready":
                    info.update(
                        progress_pct=100, stage="ready",
                        downloaded_bytes=0, total_bytes=0,
                    )
        result[lang] = {
            "lang": lang,
            "label": _LABELS[lang],
            "state": info["state"],
            "installed": installed,
            "progress_pct": max(0, min(100, int(info.get("progress_pct") or 0))),
            "stage": str(info.get("stage") or ""),
            "downloaded_bytes": max(
                0, int(info.get("downloaded_bytes") or 0)
            ),
            "total_bytes": max(0, int(info.get("total_bytes") or 0)),
            "schema_version": max(
                0, int(stats.get("schema_version") or 0)
            ),
            "entry_count": int(stats["entry_count"]),
            "size_bytes": int(stats["size_bytes"]),
            "updated_at": int(stats["updated_at"]),
            "error": str(info.get("error") or ""),
            "sources": (
                str(stats.get("sources") or "").strip() or _SOURCES[lang]
            ),
            "warnings": list(stats.get("warnings") or []),
        }
    return result


def trigger_download(lang: str) -> dict[str, dict[str, Any]]:
    """Start background dictionary downloads idempotently and return status."""
    global _worker_thread
    value = _check_lang(lang, allow_all=True)
    targets = ("zh", "ja", "en") if value == "all" else (value,)
    with _queue_lock:
        for item in targets:
            if _is_lang_active_or_queued(item):
                continue
            _pending_queue.append(item)
            with _lang_locks[item]:
                _lang_state[item].update(
                    state="downloading", progress_pct=0,
                    downloaded_bytes=0, total_bytes=0,
                    stage="排队等待下载...", error="",
                )
        if _pending_queue and (
            _worker_thread is None or not _worker_thread.is_alive()
        ):
            thread = threading.Thread(
                target=_queue_worker,
                daemon=True,
                name="reader-dict-queue",
            )
            _worker_thread = thread
            try:
                thread.start()
            except Exception as exc:
                _worker_thread = None
                failed = list(_pending_queue)
                _pending_queue.clear()
                for item in failed:
                    with _lang_locks[item]:
                        _lang_state[item].update(
                            state="error", progress_pct=0, stage="error",
                            downloaded_bytes=0, total_bytes=0,
                            error=f"启动词典下载线程失败: {exc}",
                        )
                raise RuntimeError("启动词典下载线程失败") from exc
    return get_status()


def delete_dict(lang: str) -> dict[str, dict[str, Any]]:
    """Delete an installed dictionary pack unless its worker is active."""
    value = _check_lang(lang)
    directory = _dicts_dir()
    path = _dict_path(value)
    with _queue_lock:
        if _is_lang_active_or_queued(value):
            raise ValueError("词典正在下载或构建，无法删除")
        with _lang_locks[value]:
            for suffix in ("", "-wal", "-shm"):
                Path(f"{path}{suffix}").unlink(missing_ok=True)
            for tmp in directory.glob(f".tmp_{value}*"):
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass
            _lang_state[value] = {
                "state": "idle", "progress_pct": 0, "stage": "",
                "downloaded_bytes": 0, "total_bytes": 0, "error": "",
            }
    with _stats_lock:
        _stats_cache.pop(str(path), None)
    return get_status()


_LOOKUP_SELECT = (
    "SELECT id, headword, normalized, reading, pitch, pos, source_name, "
    "sections_json, freq, is_phrase FROM entries"
)
_SECTION_ORDER: dict[str, tuple[str, ...]] = {
    "ja": ("中日释义", "日日释义", "日英释义"),
    "en": ("英中释义", "英英释义"),
    "zh": ("现代释义", "成语释义", "中文释义", "古义考据"),
}


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    try:
        return {
            str(row[1])
            for row in conn.execute(f"PRAGMA table_info('{table}')")
        }
    except sqlite3.Error:
        return set()


def _has_table(conn: sqlite3.Connection, table: str) -> bool:
    try:
        row = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (table,),
        ).fetchone()
        return row is not None
    except sqlite3.Error:
        return False


def _lookup_select(conn: sqlite3.Connection) -> str:
    if "is_phrase" in _table_columns(conn, "entries"):
        return _LOOKUP_SELECT
    return (
        "SELECT id, headword, normalized, reading, pitch, pos, source_name, "
        "sections_json, freq, 0 AS is_phrase FROM entries"
    )


def _fetch_lookup_rows(
    conn: sqlite3.Connection,
    headwords: Iterable[str] = (),
    normalized: Iterable[str] = (),
    readings: Iterable[str] = (),
    select_sql: str | None = None,
) -> list[sqlite3.Row]:
    select_sql = select_sql or _lookup_select(conn)
    clauses: list[str] = []
    params: list[str] = []
    for column, values in (
        ("headword", list(dict.fromkeys(x for x in headwords if x))),
        ("normalized", list(dict.fromkeys(x for x in normalized if x))),
        ("reading", list(dict.fromkeys(x for x in readings if x))),
    ):
        if values:
            clauses.append(
                f"{column} IN ({','.join('?' for _ in values)})"
            )
            params.extend(values)
    if not clauses:
        return []
    sql = (
        f"{select_sql} WHERE {' OR '.join(clauses)} "
        "ORDER BY id ASC LIMIT 512"
    )
    return list(conn.execute(sql, params))


def _remember_match(
    matches: dict[int, dict[str, Any]], row: sqlite3.Row, priority: int
) -> None:
    row_id = int(row["id"])
    current = matches.get(row_id)
    if current is None or priority < current["priority"]:
        matches[row_id] = {"priority": priority, "row": row}


def _sorted_matches(
    matches: dict[int, dict[str, Any]]
) -> list[dict[str, Any]]:
    return sorted(
        matches.values(),
        key=lambda item: (
            item["priority"],
            -int(item["row"]["freq"] or 0),
            int(item["row"]["id"]),
        ),
    )[:_MAX_ENTRIES]


def _clean_pos(value: Any, headword: str = "") -> str:
    pos = " ".join(
        unicodedata.normalize("NFKC", _clean_text(value)).split()
    )
    if not pos:
        return ""
    drop_character = len(str(headword or "").strip()) > 1
    parts = re.split(r"(\s*(?:·|•|\||/|,|，|、)\s*)", pos)
    tokens = [token for token in parts[::2] if token]
    if not tokens:
        return ""
    kept: list[str] = []
    for token in tokens:
        key = token.strip().casefold().rstrip(".。 ")
        if key == "unknown":
            continue
        if drop_character and key in ("character", "char"):
            continue
        if token not in kept:
            kept.append(token)
    if len(kept) == len(tokens):
        return pos
    return " · ".join(kept)


def _decode_sections(
    raw: Any,
    fallback_pos: str,
    headword: str = "",
    lang: str = "",
) -> list[dict[str, Any]]:
    try:
        decoded = json.loads(str(raw or "[]"))
    except (TypeError, ValueError):
        decoded = []
    if not isinstance(decoded, list):
        return []
    cleaned_fallback = _clean_pos(fallback_pos, headword)
    sections: list[dict[str, Any]] = []
    for section in decoded:
        if not isinstance(section, dict):
            continue
        items: list[Any] = []
        for item in section.get("items") or []:
            if isinstance(item, dict):
                gloss = _clean_text(item.get("gloss") or item.get("text"))
                if not gloss:
                    continue
                examples = _clean_examples(item.get("examples") or [])
                sense: dict[str, Any] = {
                    "gloss": gloss,
                    "examples": examples,
                }
                domain = _clean_text(item.get("domain") or "")
                if domain:
                    sense["domain"] = domain
                items.append(sense)
            elif isinstance(item, str):
                text = _clean_text(item)
                if text:
                    items.append(text)
            elif item is not None:
                text = _clean_text(item)
                if text:
                    items.append(text)
        if not items:
            continue
        label = _clean_text(section.get("label") or "")
        pos = _clean_pos(section.get("pos"), headword) or cleaned_fallback
        sections.append({
            "label": label,
            "pos": pos,
            "items": items,
        })
    order = _SECTION_ORDER.get(str(lang or "").strip().lower(), ())
    if order and len(sections) > 1:
        rank = {label: idx for idx, label in enumerate(order)}
        sections.sort(
            key=lambda section: rank.get(
                str(section.get("label") or "").strip(), len(order)
            )
        )
    return sections


def _entry_from_row(row: sqlite3.Row, lang: str = "") -> dict[str, Any]:
    headword = str(row["headword"] or "")
    pos = _clean_pos(row["pos"], headword)
    is_phrase = bool(row["is_phrase"]) if "is_phrase" in row.keys() else False
    return {
        "headword": headword,
        "reading": str(row["reading"] or ""),
        "pitch": str(row["pitch"] or ""),
        "pos": pos,
        "source_name": str(row["source_name"] or ""),
        "is_phrase": is_phrase,
        "sections": _decode_sections(
            row["sections_json"], pos, headword=headword, lang=lang
        ),
    }


def _entries_from_matches(
    matches: Iterable[dict[str, Any]],
    lang: str = "",
    limit: int = _MAX_ENTRIES,
) -> list[dict[str, Any]]:
    return [
        _entry_from_row(item["row"], lang)
        for item in list(matches)[:limit]
    ]


def _build_lookup_result(
    *,
    query: str,
    lang: str,
    installed: bool,
    matched_word: str = "",
    lemma: str = "",
    matched_phrase: str = "",
    matches: Iterable[dict[str, Any]] = (),
    fallback_entries: Iterable[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    entries = _entries_from_matches(matches, lang, _MAX_ENTRIES)
    fallback = list(fallback_entries or [])[:3]
    return {
        "ok": True,
        "query": query,
        "lang": lang,
        "installed": installed,
        "matched_word": matched_word,
        "matched_phrase": matched_phrase,
        "lemma": lemma,
        "entries": entries,
        "fallback_entries": fallback,
    }


def _query_phrases_by_norm(
    conn: sqlite3.Connection, norms: Iterable[str]
) -> list[sqlite3.Row]:
    values = list(dict.fromkeys(n for n in norms if n))
    rows: list[sqlite3.Row] = []
    for start in range(0, len(values), 200):
        chunk = values[start:start + 200]
        placeholders = ",".join("?" for _ in chunk)
        rows.extend(conn.execute(
            "SELECT phrase, normalized, first_token, word_count, headword "
            f"FROM phrases WHERE normalized IN ({placeholders}) "
            "ORDER BY rowid ASC LIMIT 256",
            chunk,
        ))
    return rows


def _phrase_variants(
    conn: sqlite3.Connection,
    query: str,
    lang_key: str,
    candidate_values: Iterable[str],
    has_forms: bool,
) -> list[str]:
    variants: list[str] = []

    def add(value: str) -> None:
        norm = _normalize_key(value, lang_key)
        if norm and norm not in variants:
            variants.append(norm)

    add(query)
    single_candidates = [
        candidate for candidate in candidate_values
        if len(candidate.split()) == 1
    ]
    if lang_key == "en":
        norm = _normalize_key(query, "en")
        parts = norm.split()
        if len(parts) >= 2:
            first = parts[0]
            rest = parts[1:]
            lemmas = _en_token_lemmas(
                conn, first, has_forms, extra=single_candidates
            )
            for lemma in lemmas:
                add(" ".join((lemma, *rest)))
        else:
            for candidate in candidate_values:
                if len(candidate.split()) == 1:
                    add(candidate)
    else:
        if lang_key == "ja":
            for value in (query, *candidate_values):
                for variant in _ja_deinflect_variants(value):
                    add(variant)
        for candidate in candidate_values:
            add(candidate)
    return variants[:64]


def _matches_for_phrase_rows(
    conn: sqlite3.Connection,
    phrase_rows: Iterable[sqlite3.Row],
    select_sql: str,
    lang_key: str,
) -> list[dict[str, Any]]:
    matches: dict[int, dict[str, Any]] = {}
    for idx, phrase_row in enumerate(phrase_rows):
        headword = str(
            phrase_row["headword"] or phrase_row["phrase"] or ""
        ).strip()
        if not headword:
            continue
        normalized = str(phrase_row["normalized"] or "") or _normalize_key(
            headword, lang_key
        )
        rows = _fetch_lookup_rows(
            conn,
            (headword, str(phrase_row["phrase"] or headword)),
            (normalized,),
            select_sql=select_sql,
        )
        prioritized = sorted(
            enumerate(rows),
            key=lambda pair: (
                0 if bool(pair[1]["is_phrase"]) else 1,
                pair[0],
            ),
        )
        for order, (_, row) in enumerate(prioritized):
            _remember_match(matches, row, idx * 1000 + order)
    return _sorted_matches(matches)


def _row_is_phrase(row: sqlite3.Row, lang_key: str) -> bool:
    is_phrase = bool(row["is_phrase"]) if "is_phrase" in row.keys() else False
    if is_phrase:
        return True
    headword = str(row["headword"] or "").strip()
    return lang_key == "en" and len(headword.split()) >= 2


def _lookup_direct_phrase(
    conn: sqlite3.Connection,
    query: str,
    lang_key: str,
    candidate_values: Iterable[str],
    *,
    select_sql: str,
    has_phrases: bool,
    has_forms: bool,
) -> tuple[str, list[dict[str, Any]], str] | None:
    variants = _phrase_variants(
        conn, query, lang_key, candidate_values, has_forms
    )
    if not variants:
        return None
    if has_phrases:
        phrase_rows = _query_phrases_by_norm(conn, variants)
        if phrase_rows:
            by_norm: dict[str, list[sqlite3.Row]] = {}
            for row in phrase_rows:
                by_norm.setdefault(str(row["normalized"] or ""), []).append(row)
            ordered_rows: list[sqlite3.Row] = []
            seen_rows: set[tuple[str, str]] = set()
            for variant in variants:
                for row in by_norm.get(variant, []):
                    key = (
                        str(row["headword"] or row["phrase"] or ""),
                        str(row["normalized"] or ""),
                    )
                    if key not in seen_rows:
                        seen_rows.add(key)
                        ordered_rows.append(row)
            for phrase_row in ordered_rows:
                headword = str(
                    phrase_row["headword"] or phrase_row["phrase"] or ""
                ).strip()
                matches = _matches_for_phrase_rows(
                    conn,
                    [row for row in ordered_rows
                     if row["normalized"] == phrase_row["normalized"]],
                    select_sql,
                    lang_key,
                )
                if matches:
                    matched_phrase = (
                        headword
                        if _row_is_phrase(matches[0]["row"], lang_key)
                        else ""
                    )
                    return headword, matches, matched_phrase
    rows = _fetch_lookup_rows(
        conn,
        (query,),
        variants,
        select_sql=select_sql,
    )
    phrase_entries: list[sqlite3.Row] = []
    for row in rows:
        if _row_is_phrase(row, lang_key):
            phrase_entries.append(row)
    if not phrase_entries:
        return None
    order_index = {variant: idx for idx, variant in enumerate(variants)}

    def priority(row: sqlite3.Row) -> tuple[int, int, int, int]:
        headword = str(row["headword"] or "")
        normalized = str(row["normalized"] or "")
        is_phrase = bool(row["is_phrase"]) if "is_phrase" in row.keys() else False
        return (
            0 if is_phrase else 1,
            0 if headword == query else 1,
            order_index.get(normalized, 999),
            int(row["id"]),
        )

    phrase_entries.sort(key=priority)
    matches: dict[int, dict[str, Any]] = {}
    for idx, row in enumerate(phrase_entries):
        _remember_match(matches, row, idx)
    ordered = _sorted_matches(matches)
    best_row = ordered[0]["row"]
    best_headword = str(best_row["headword"] or "").strip()
    matched_phrase = (
        best_headword if _row_is_phrase(best_row, lang_key) else ""
    )
    return best_headword, ordered, matched_phrase


_EN_TOKEN_RE = re.compile(r"[^\W_]+(?:['’\-][^\W_]+)*", re.UNICODE)


def _en_context_phrase(
    conn: sqlite3.Connection,
    window: str,
    offset: int,
    query: str,
    candidates: Iterable[str],
    *,
    select_sql: str,
    has_forms: bool,
) -> tuple[str, list[dict[str, Any]]] | None:
    text = str(window or "")
    if len(text) < 3:
        return None
    tokens: list[tuple[str, int, int]] = []
    for match in _EN_TOKEN_RE.finditer(text):
        norm = _normalize_key(match.group(0), "en")
        if norm:
            tokens.append((norm, match.start(), match.end()))
    if len(tokens) < 2:
        return None
    off = max(0, min(int(offset), len(text)))
    clicked: int | None = None
    for idx, (_, start, end) in enumerate(tokens):
        if start <= off < end:
            clicked = idx
            break
    if clicked is None:
        nearest: tuple[int, int] | None = None
        for idx, (_, start, end) in enumerate(tokens):
            dist = 0 if start <= off <= end else min(
                abs(off - start), abs(off - end)
            )
            if nearest is None or dist < nearest[0]:
                nearest = (dist, idx)
        if nearest is None:
            return None
        clicked = nearest[1]
    extra_candidates = [
        candidate for candidate in candidates
        if candidate and len(candidate.split()) == 1
    ]
    lemma_cache: dict[str, list[str]] = {}

    def lemmas_for(index: int) -> list[str]:
        token = tokens[index][0]
        if token not in lemma_cache:
            extra = extra_candidates if index == clicked else ()
            lemma_cache[token] = _en_token_lemmas(
                conn, token, has_forms, extra=extra
            )
        return lemma_cache[token]

    total = len(tokens)
    for length in range(min(6, total), 1, -1):
        low = max(0, clicked - length + 1)
        high = min(clicked, total - length)
        starts = sorted(
            range(low, high + 1),
            key=lambda start: (abs(start - clicked), start),
        )
        for start in starts:
            end = start + length
            rest = [tokens[pos][0] for pos in range(start + 1, end)]
            for variant in lemmas_for(start):
                phrase_norm = " ".join((variant, *rest))
                rows = list(conn.execute(
                    "SELECT phrase, normalized, first_token, word_count, "
                    "headword FROM phrases WHERE first_token = ? "
                    "AND normalized = ? LIMIT 4",
                    (variant, phrase_norm),
                ))
                if not rows:
                    continue
                matches = _matches_for_phrase_rows(
                    conn, rows, select_sql, "en"
                )
                if matches:
                    headword = str(
                        rows[0]["headword"] or rows[0]["phrase"] or ""
                    ).strip()
                    return headword, matches
    return None


def _ja_context_phrase(
    conn: sqlite3.Connection,
    window: str,
    offset: int,
    query: str,
    candidates: Iterable[str],
    *,
    select_sql: str,
) -> tuple[str, list[dict[str, Any]]] | None:
    text = _normalize_key(window, "ja")
    if len(text) < 3 or int(offset) < 0:
        return None
    off = max(0, min(int(offset), len(text) - 1))
    query_norm = _normalize_key(query, "ja")
    candidate_norms: list[str] = []
    for raw in (query, *candidates):
        norm = _normalize_key(str(raw or ""), "ja")
        if norm and norm not in candidate_norms:
            candidate_norms.append(norm)
    sub_map: dict[str, tuple[int, int]] = {}

    def collect(probe: str, anchor: int) -> None:
        size = len(probe)
        if size < 3:
            return
        anchor = max(0, min(anchor, size - 1))
        for length in range(min(12, size), 2, -1):
            low = max(0, anchor - length + 1)
            high = min(anchor, size - length)
            for start in range(low, high + 1):
                piece = probe[start:start + length]
                if not piece:
                    continue
                if piece not in sub_map:
                    sub_map[piece] = (length, start)
                for variant in _ja_deinflect_variants(piece):
                    if variant not in sub_map:
                        sub_map[variant] = (length, start)

    collect(text, off)
    q_start: int | None = None
    if query_norm:
        if text.startswith(query_norm, off):
            q_start = off
        else:
            found = text.find(query_norm)
            while found != -1:
                if q_start is None or abs(found - off) < abs(q_start - off):
                    q_start = found
                found = text.find(query_norm, found + 1)
    if q_start is not None and query_norm:
        q_len = len(query_norm)
        for candidate_norm in candidate_norms:
            if not candidate_norm or candidate_norm == query_norm:
                continue
            replaced = (
                text[:q_start] + candidate_norm
                + text[q_start + q_len:]
            )
            if len(replaced) < 3:
                continue
            new_off = q_start + min(
                max(0, off - q_start), max(0, len(candidate_norm) - 1)
            )
            collect(replaced, new_off)
    for candidate_norm in candidate_norms:
        if 3 <= len(candidate_norm) <= 12 and candidate_norm not in sub_map:
            sub_map[candidate_norm] = (len(candidate_norm), off)
    if not sub_map:
        return None
    rows = _query_phrases_by_norm(conn, sub_map.keys())
    if not rows:
        return None
    ranked = sorted(rows, key=lambda row: (
        -len(str(row["normalized"] or "")),
        abs(sub_map.get(str(row["normalized"] or ""), (0, off))[1] - off),
        str(row["headword"] or ""),
    ))
    for row in ranked:
        normalized = str(row["normalized"] or "")
        group = [item for item in rows if item["normalized"] == normalized]
        matches = _matches_for_phrase_rows(conn, group, select_sql, "ja")
        if matches:
            headword = str(
                row["headword"] or row["phrase"] or ""
            ).strip()
            return headword, matches
    return None


def _lookup_context_phrase(
    conn: sqlite3.Connection,
    query: str,
    lang_key: str,
    candidate_values: Iterable[str],
    window: str,
    offset: int,
    *,
    select_sql: str,
    has_phrases: bool,
    has_forms: bool,
) -> tuple[str, list[dict[str, Any]]] | None:
    if not has_phrases or not window or offset < 0:
        return None
    if lang_key == "en":
        return _en_context_phrase(
            conn, window, offset, query, candidate_values,
            select_sql=select_sql, has_forms=has_forms,
        )
    if lang_key == "ja":
        return _ja_context_phrase(
            conn, window, offset, query, candidate_values,
            select_sql=select_sql,
        )
    return None


def lookup(
    word: str,
    lang: str = "auto",
    candidates: list[str] | None = None,
    phrase_window: str = "",
    phrase_offset: int = -1,
) -> dict[str, Any]:
    """Look up words or phrases with optional context-aware longest matching."""
    query = str(word or "").strip()
    lang_key = str(lang or "auto").strip().lower()
    if lang_key == "auto":
        lang_key = _detect_lang(query)
    elif lang_key not in _LANGS:
        raise ValueError("lang 必须是 auto、zh、en 或 ja")
    path = _dict_path(lang_key)
    installed = path.is_file()
    if not query or not installed:
        return _build_lookup_result(
            query=query, lang=lang_key, installed=installed, matches=()
        )

    if isinstance(candidates, str):
        raw_candidates: Iterable[Any] = (candidates,)
    else:
        raw_candidates = candidates or ()
    candidate_values: list[str] = []
    seen_candidates = {query}
    for candidate in raw_candidates:
        if not isinstance(candidate, str):
            continue
        text = candidate.strip()
        if text and text not in seen_candidates:
            seen_candidates.add(text)
            candidate_values.append(text)
        if len(candidate_values) >= 24:
            break

    raw_inputs = [query, *candidate_values]
    clean_inputs = [_strip_trailing_punct(x) or x for x in raw_inputs]
    norm_inputs = [_normalize_key(x, lang_key) for x in clean_inputs]
    primary_raw = raw_inputs[0]
    primary_clean = clean_inputs[0]
    primary_norm = norm_inputs[0]

    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as conn:
            conn.row_factory = sqlite3.Row
            select_sql = _lookup_select(conn)
            has_phrases = _has_table(conn, "phrases")
            has_forms = _has_table(conn, "forms")
            window_text = str(phrase_window or "")[:200]
            try:
                offset = int(phrase_offset)
            except (TypeError, ValueError):
                offset = -1
            if window_text and offset >= 0 and has_phrases:
                contextual = _lookup_context_phrase(
                    conn, query, lang_key, candidate_values,
                    window_text, offset,
                    select_sql=select_sql,
                    has_phrases=has_phrases,
                    has_forms=has_forms,
                )
                if contextual is not None:
                    headword, ordered = contextual
                    fallback_result = lookup(
                        query,
                        lang_key,
                        candidate_values,
                    )
                    fallback_entries = list(
                        fallback_result.get("entries") or []
                    )[:3]
                    return _build_lookup_result(
                        query=query,
                        lang=lang_key,
                        installed=True,
                        matched_word=headword,
                        matched_phrase=headword,
                        lemma=headword,
                        matches=ordered,
                        fallback_entries=fallback_entries,
                    )
            direct = _lookup_direct_phrase(
                conn, query, lang_key, candidate_values,
                select_sql=select_sql,
                has_phrases=has_phrases,
                has_forms=has_forms,
            )
            if direct is not None:
                headword, ordered, matched_phrase = direct
                return _build_lookup_result(
                    query=query,
                    lang=lang_key,
                    installed=True,
                    matched_word=headword,
                    matched_phrase=matched_phrase,
                    lemma=headword,
                    matches=ordered,
                    fallback_entries=[],
                )
            norm_keys = list(dict.fromkeys((
                _normalize_key(primary_raw, lang_key), primary_norm,
            )))
            reading_keys = (
                list(dict.fromkeys((primary_raw, primary_clean, primary_norm)))
                if lang_key == "ja" else []
            )
            rows = _fetch_lookup_rows(
                conn,
                (primary_raw, primary_clean),
                norm_keys,
                reading_keys,
            )
            matches: dict[int, dict[str, Any]] = {}
            for row in rows:
                headword = str(row["headword"] or "")
                if headword == primary_raw:
                    priority = 0
                elif headword == primary_clean:
                    priority = 1
                elif str(row["normalized"] or "") in norm_keys:
                    priority = 2
                elif (
                    lang_key == "ja"
                    and str(row["reading"] or "") in reading_keys
                ):
                    priority = 50
                else:
                    priority = 51
                _remember_match(matches, row, priority)
            if matches:
                ordered = _sorted_matches(matches)
                best = ordered[0]["row"]
                return _build_lookup_result(
                    query=query,
                    lang=lang_key,
                    installed=True,
                    matched_word=str(best["headword"]),
                    lemma=str(best["headword"]),
                    matches=ordered,
                )

            if candidate_values:
                cand_raw = raw_inputs[1:]
                cand_clean = clean_inputs[1:]
                cand_norm = norm_inputs[1:]
                cand_readings = (
                    list(dict.fromkeys((*cand_raw, *cand_clean, *cand_norm)))
                    if lang_key == "ja" else []
                )
                rows = _fetch_lookup_rows(
                    conn,
                    list(dict.fromkeys((*cand_raw, *cand_clean))),
                    list(dict.fromkeys(cand_norm)),
                    cand_readings,
                )
                matches = {}
                for row in rows:
                    headword = str(row["headword"] or "")
                    normalized = str(row["normalized"] or "")
                    priority = 99
                    for idx in range(len(cand_raw)):
                        base = 10 + idx * 3
                        if headword == cand_raw[idx]:
                            priority = base
                            break
                        if headword == cand_clean[idx]:
                            priority = base + 1
                            break
                        if normalized == cand_norm[idx]:
                            priority = base + 2
                            break
                    if priority == 99 and lang_key == "ja":
                        reading = str(row["reading"] or "")
                        for idx in range(len(cand_raw)):
                            if reading in (
                                cand_raw[idx], cand_clean[idx], cand_norm[idx]
                            ):
                                priority = 60 + idx
                                break
                    if priority < 99:
                        _remember_match(matches, row, priority)
                if matches:
                    ordered = _sorted_matches(matches)
                    best = ordered[0]["row"]
                    return _build_lookup_result(
                        query=query,
                        lang=lang_key,
                        installed=True,
                        matched_word=str(best["headword"]),
                        lemma=str(best["headword"]),
                        matches=ordered,
                    )

            form_priorities: dict[str, int] = {}
            for idx in range(len(raw_inputs)):
                base = 0 if idx == 0 else 10 + idx * 3
                for value, offset in (
                    (raw_inputs[idx], 0),
                    (clean_inputs[idx], 1),
                    (norm_inputs[idx], 2),
                ):
                    if value and (
                        value not in form_priorities
                        or base + offset < form_priorities[value]
                    ):
                        form_priorities[value] = base + offset
            if form_priorities and has_forms:
                form_values = list(form_priorities)
                placeholders = ",".join("?" for _ in form_values)
                form_rows = list(conn.execute(
                    "SELECT rowid AS rid, form, lemma FROM forms "
                    f"WHERE form IN ({placeholders}) ORDER BY rowid LIMIT 256",
                    form_values,
                ))
                lemma_rank: dict[str, tuple[int, int]] = {}
                for order, form_row in enumerate(form_rows):
                    form_value = str(form_row["form"] or "")
                    lemma = str(form_row["lemma"] or "")
                    if not lemma:
                        continue
                    rank = (form_priorities.get(form_value, 999), order)
                    if lemma not in lemma_rank or rank < lemma_rank[lemma]:
                        lemma_rank[lemma] = rank
                if lemma_rank:
                    ordered_lemmas = [
                        lemma for lemma, _ in sorted(
                            lemma_rank.items(), key=lambda pair: pair[1]
                        )
                    ]
                    lemma_norms = list(dict.fromkeys(
                        _normalize_key(lemma, lang_key)
                        for lemma in ordered_lemmas
                    ))
                    rows = _fetch_lookup_rows(
                        conn, ordered_lemmas, lemma_norms
                    )
                    matches = {}
                    row_lemma: dict[int, str] = {}
                    for row in rows:
                        headword = str(row["headword"] or "")
                        normalized = str(row["normalized"] or "")
                        for idx, lemma in enumerate(ordered_lemmas):
                            if headword == lemma:
                                priority = 100 + idx * 2
                                break
                            if normalized == _normalize_key(lemma, lang_key):
                                priority = 101 + idx * 2
                                break
                        else:
                            continue
                        _remember_match(matches, row, priority)
                        row_id = int(row["id"])
                        if row_id not in row_lemma or priority < (
                            100 + ordered_lemmas.index(row_lemma[row_id]) * 2
                        ):
                            row_lemma[row_id] = lemma
                    if matches:
                        ordered = _sorted_matches(matches)
                        best = ordered[0]["row"]
                        best_id = int(best["id"])
                        return _build_lookup_result(
                            query=query,
                            lang=lang_key,
                            installed=True,
                            matched_word=str(best["headword"]),
                            lemma=row_lemma.get(
                                best_id, str(best["headword"])
                            ),
                            matches=ordered,
                        )

            if lang_key in ("zh", "ja") and len(primary_norm) > 1:
                prefixes: list[str] = []
                for length in range(len(primary_norm) - 1, 0, -1):
                    prefix = primary_norm[:length]
                    if prefix and prefix not in prefixes:
                        prefixes.append(prefix)
                if prefixes:
                    placeholders = ",".join("?" for _ in prefixes)
                    rows = list(conn.execute(
                        f"{select_sql} WHERE normalized IN ({placeholders}) "
                        "ORDER BY id ASC LIMIT 512",
                        prefixes,
                    ))
                    prefix_order = {
                        prefix: idx for idx, prefix in enumerate(prefixes)
                    }
                    best_order: int | None = None
                    for row in rows:
                        order = prefix_order.get(
                            str(row["normalized"] or "")
                        )
                        if order is not None and (
                            best_order is None or order < best_order
                        ):
                            best_order = order
                    if best_order is not None:
                        matches = {}
                        for row in rows:
                            order = prefix_order.get(
                                str(row["normalized"] or "")
                            )
                            if order == best_order:
                                _remember_match(
                                    matches, row, 200 + order
                                )
                        if matches:
                            ordered = _sorted_matches(matches)
                            best = ordered[0]["row"]
                            return _build_lookup_result(
                                query=query,
                                lang=lang_key,
                                installed=True,
                                matched_word=str(best["headword"]),
                                lemma=str(best["headword"]),
                                matches=ordered,
                            )
            return _build_lookup_result(
                query=query, lang=lang_key, installed=True, matches=()
            )
    except sqlite3.Error:
        return _build_lookup_result(
            query=query, lang=lang_key, installed=True, matches=()
        )
