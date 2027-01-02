"""Dynamic offline & imported dictionary engine with multi-direction lookup."""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
import time
import unicodedata
import zlib
from collections import deque
from contextlib import closing
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import quote

from .. import config, db
from ..core import stream_download
from . import dict_importer, ja_disambig

logger = logging.getLogger(__name__)

_UA = "ReaderHub-Dict/2.0"
_DEFAULT_RELEASE_BASE = (
    "https://github.com/hyperaster/reader-core/releases/download/dicts-latest"
)
_CHUNK = 64 * 1024
_MAX_ENTRIES = 6
_MAX_TOTAL_ENTRIES = 18
_MAX_EXAMPLES = 3
_MAX_EXAMPLE_CHARS = 220
_ACTIVE_STATES = ("downloading", "building")

KNOWN_LANGUAGES: dict[str, dict[str, str]] = {
    "zh": {"code": "zh", "label": "中文", "short_label": "中"},
    "ja": {"code": "ja", "label": "日语", "short_label": "日"},
    "en": {"code": "en", "label": "英语", "short_label": "英"},
    "ko": {"code": "ko", "label": "韩语", "short_label": "韩"},
    "fr": {"code": "fr", "label": "法语", "short_label": "法"},
    "de": {"code": "de", "label": "德语", "short_label": "德"},
    "es": {"code": "es", "label": "西班牙语", "short_label": "西"},
    "ru": {"code": "ru", "label": "俄语", "short_label": "俄"},
    "pt": {"code": "pt", "label": "葡萄牙语", "short_label": "葡"},
    "it": {"code": "it", "label": "意大利语", "short_label": "意"},
    "ar": {"code": "ar", "label": "阿拉伯语", "short_label": "阿"},
    "th": {"code": "th", "label": "泰语", "short_label": "泰"},
    "vi": {"code": "vi", "label": "越南语", "short_label": "越"},
}

_DEFAULT_BUILTIN_ORDER: tuple[str, ...] = ("zh", "ja", "en")

_DEFAULT_BUILTIN_PACKS: dict[str, dict[str, Any]] = {
    "zh": {
        "id": "builtin:zh",
        "pack_key": "zh",
        "name": "现代汉语多向词典",
        "source_lang": "zh",
        "target_langs": ["zh", "en", "ja"],
        "directions": ["zh-zh", "zh-en", "zh-ja"],
        "priority": 10,
        "coverage_desc": "涵盖现代汉语释义、成语、古义考据，以及中英/中日双向释义与双语例句",
        "sources": "chinese-xinhua + Kaikki Chinese + CC-CEDICT + Tatoeba",
        "features": ["multi_direction", "pinyin", "idioms", "classical", "examples"],
        "schema_version": "4",
    },
    "ja": {
        "id": "builtin:ja",
        "pack_key": "ja",
        "name": "日语综合多向词典",
        "source_lang": "ja",
        "target_langs": ["zh", "ja", "en"],
        "directions": ["ja-zh", "ja-ja", "ja-en"],
        "priority": 10,
        "coverage_desc": "涵盖中日/日日/日英三向释义、完整多读音聚合、Kanjium 声调核与双语例句",
        "sources": "Kaikki jawiktionary + zhwiktionary + English Wiktionary (Japanese) + JMdict + Kanjium + Tatoeba",
        "features": [
            "multi_direction",
            "multi_reading",
            "pitch_accent",
            "context_disambig",
            "examples",
        ],
        "schema_version": "4",
    },
    "en": {
        "id": "builtin:en",
        "pack_key": "en",
        "name": "英语综合多向词典",
        "source_lang": "en",
        "target_langs": ["zh", "en", "ja"],
        "directions": ["en-zh", "en-en", "en-ja"],
        "priority": 10,
        "coverage_desc": "涵盖英中/英英/英日三向释义、英美双音标（UK/US IPA）、短语与双语例句",
        "sources": "ECDICT + Kaikki zhwiktionary + Kaikki English Wiktionary + Tatoeba",
        "features": ["multi_direction", "dual_ipa", "phrases", "examples"],
        "schema_version": "4",
    },
}

_LANG_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,15}$")
_SAFE_DB_FILENAME_RE = re.compile(r"^dict_[a-z0-9][a-z0-9_-]{0,31}\.db\.gz$")

_registry_lock = threading.RLock()
_pack_locks: dict[str, threading.RLock] = {}
_pack_state: dict[str, dict[str, Any]] = {}
_queue_lock = threading.RLock()
_pending_queue: deque[str] = deque()
_active_pack_id: str | None = None
_worker_thread: threading.Thread | None = None
_stats_lock = threading.Lock()
_stats_cache: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}


def _dicts_dir() -> Path:
    return Path(config.DATA_DIR) / "dicts"


def _registry_path() -> Path:
    return _dicts_dir() / "registry.json"


def _dict_path(pack_key: str) -> Path:
    key = _normalize_lang_code(pack_key)
    return _dicts_dir() / f"dict_{key}.db"


def _release_base() -> str:
    return (
        os.environ.get("READER_HUB_DICT_RELEASE_BASE") or _DEFAULT_RELEASE_BASE
    ).strip().rstrip("/")


def _normalize_lang_code(
    lang: str,
    *,
    allow_auto: bool = False,
    allow_empty: bool = False,
) -> str:
    value = str(lang or "").strip().lower()
    if not value:
        if allow_empty:
            return ""
        if allow_auto:
            return "auto"
        raise ValueError("语种代码不能为空")
    if allow_auto and value == "auto":
        return "auto"
    if not _LANG_CODE_RE.fullmatch(value):
        raise ValueError(f"无效的语种代码: {lang!r}")
    return value


def get_language_meta(code: str) -> dict[str, str]:
    """Return display metadata for any ISO language code, generating dynamically if unknown."""
    raw = str(code or "").strip().lower()
    if not raw or raw == "auto":
        return {"code": "auto", "label": "通用", "short_label": "通"}
    if raw in KNOWN_LANGUAGES:
        return dict(KNOWN_LANGUAGES[raw])
    base = raw.split("-", 1)[0].split("_", 1)[0]
    if base in KNOWN_LANGUAGES and raw == base:
        return dict(KNOWN_LANGUAGES[base])
    upper = raw.upper()
    return {
        "code": raw,
        "label": upper,
        "short_label": upper[:2],
    }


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
_HANGUL_RE = re.compile(r"[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]")
_CYRILLIC_RE = re.compile(r"[\u0400-\u04ff]")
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
    lang_key = str(lang or "").strip().lower()
    if lang_key == "ja":
        out: list[str] = []
        for ch in text:
            cp = ord(ch)
            out.append(chr(cp - 0x60) if 0x30A1 <= cp <= 0x30F6 else ch)
        return " ".join("".join(out).split())
    if lang_key == "zh":
        return " ".join(text.split())
    if lang_key == "en" or _ASCII_ALPHA_RE.search(text):
        return " ".join(text.split()).casefold()
    return " ".join(text.split())


def _detect_lang(word: str) -> str:
    text = unicodedata.normalize("NFKC", str(word or ""))
    if _HANGUL_RE.search(text):
        return "ko"
    if _KANA_RE.search(text):
        return "ja"
    if _CYRILLIC_RE.search(text):
        return "ru"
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


# ---------------------------------------------------------------------------
# Persistent dynamic dictionary registry & catalog sync
# ---------------------------------------------------------------------------


def _default_registry_doc() -> dict[str, Any]:
    return {
        "version": 1,
        "catalog_updated_at": 0,
        "remote_packs": {},
        "overrides": {},
    }


def _read_registry_doc() -> dict[str, Any]:
    path = _registry_path()
    with _registry_lock:
        if not path.is_file():
            return _default_registry_doc()
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return _default_registry_doc()
        if not isinstance(raw, dict):
            return _default_registry_doc()
        doc = _default_registry_doc()
        try:
            doc["catalog_updated_at"] = max(0, int(raw.get("catalog_updated_at") or 0))
        except (TypeError, ValueError):
            doc["catalog_updated_at"] = 0
        if isinstance(raw.get("remote_packs"), dict):
            doc["remote_packs"] = dict(raw["remote_packs"])
        if isinstance(raw.get("overrides"), dict):
            doc["overrides"] = dict(raw["overrides"])
        return doc


def _write_registry_doc(doc: dict[str, Any]) -> None:
    path = _registry_path()
    with _registry_lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".registry_{os.getpid()}.json.tmp")
        tmp.write_text(
            json.dumps(doc, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        os.replace(tmp, path)


def _get_pack_lock(dict_id: str) -> threading.RLock:
    with _queue_lock:
        lock = _pack_locks.get(dict_id)
        if lock is None:
            lock = threading.RLock()
            _pack_locks[dict_id] = lock
        return lock


def _default_pack_state() -> dict[str, Any]:
    return {
        "state": "uninstalled",
        "progress_pct": 0,
        "stage": "",
        "downloaded_bytes": 0,
        "total_bytes": 0,
        "error": "",
    }


def _set_pack_state(
    dict_id: str,
    *,
    state: str | None = None,
    progress_pct: int | None = None,
    stage: str | None = None,
    downloaded_bytes: int | None = None,
    total_bytes: int | None = None,
    error: str | None = None,
) -> None:
    lock = _get_pack_lock(dict_id)
    with lock:
        info = _pack_state.setdefault(dict_id, _default_pack_state())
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


def _unique_lang_list(values: Any) -> list[str]:
    if not isinstance(values, (list, tuple)):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for raw in values:
        text = str(raw or "").strip().lower()
        if not text or not _LANG_CODE_RE.fullmatch(text):
            continue
        if text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _unique_str_list(values: Any) -> list[str]:
    if not isinstance(values, (list, tuple)):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for raw in values:
        text = str(raw or "").strip()
        if text and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _build_directions(source_lang: str, target_langs: list[str]) -> list[str]:
    if not source_lang or source_lang == "auto" or not target_langs:
        return []
    return [f"{source_lang}-{t}" for t in target_langs]


def _normalize_remote_pack(pack_key: str, raw_meta: dict[str, Any]) -> dict[str, Any]:
    key = _normalize_lang_code(pack_key.removeprefix("builtin:"))
    src = _normalize_lang_code(
        str(raw_meta.get("source_lang") or raw_meta.get("lang") or key)
    )
    directions = _unique_str_list(raw_meta.get("directions"))
    target_langs = _unique_lang_list(raw_meta.get("target_langs"))
    if not target_langs and directions:
        target_langs = _unique_lang_list([
            d.split("-", 1)[1] for d in directions if "-" in d
        ])
    if not target_langs:
        target_langs = [src]
    if not directions:
        directions = _build_directions(src, target_langs)

    lang_meta = get_language_meta(src)
    default_pack = _DEFAULT_BUILTIN_PACKS.get(key, {})
    name = str(
        raw_meta.get("name")
        or default_pack.get("name")
        or f"{lang_meta['label']}词典"
    ).strip()
    filename = str(raw_meta.get("filename") or f"dict_{key}.db.gz").strip()
    if not _SAFE_DB_FILENAME_RE.fullmatch(filename):
        filename = f"dict_{key}.db.gz"
    return {
        "id": f"builtin:{key}",
        "pack_key": key,
        "name": name,
        "source_lang": src,
        "target_langs": target_langs,
        "directions": directions,
        "filename": filename,
        "url": str(raw_meta.get("url") or "").strip(),
        "sha256": str(raw_meta.get("sha256") or "").strip(),
        "db_sha256": str(raw_meta.get("db_sha256") or "").strip(),
        "gz_size_bytes": max(0, int(raw_meta.get("gz_size_bytes") or 0)),
        "db_size_bytes": max(0, int(raw_meta.get("db_size_bytes") or 0)),
        "entry_count": max(0, int(raw_meta.get("entry_count") or 0)),
        "phrase_count": max(0, int(raw_meta.get("phrase_count") or 0)),
        "updated_at": max(0, int(raw_meta.get("updated_at") or 0)),
        "coverage_desc": str(
            raw_meta.get("coverage_desc")
            or default_pack.get("coverage_desc")
            or ""
        ).strip(),
        "sources": str(
            raw_meta.get("sources")
            or default_pack.get("sources")
            or ""
        ).strip(),
        "features": _unique_str_list(
            raw_meta.get("features") or default_pack.get("features") or []
        ),
        "warnings": _unique_str_list(raw_meta.get("warnings") or []),
        "schema_version": str(raw_meta.get("schema_version") or "4").strip(),
    }


def _parse_manifest_packs(manifest: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(manifest, dict):
        raise RuntimeError("词典发布清单格式无效，请稍后重试")
    raw_packs = manifest.get("packs")
    schema_ver = str(manifest.get("schema_version") or "4").strip()
    out: dict[str, dict[str, Any]] = {}
    if isinstance(raw_packs, dict):
        items = list(raw_packs.items())
    elif isinstance(raw_packs, list):
        items = []
        for entry in raw_packs:
            if isinstance(entry, dict):
                key = str(
                    entry.get("pack_key")
                    or entry.get("lang")
                    or entry.get("source_lang")
                    or str(entry.get("id") or "").removeprefix("builtin:")
                ).strip()
                if key:
                    items.append((key, entry))
    else:
        raise RuntimeError("词典发布清单缺少 packs 字段，请稍后重试")

    for raw_key, pack_meta in items:
        if not isinstance(pack_meta, dict):
            continue
        meta_copy = dict(pack_meta)
        meta_copy.setdefault("schema_version", schema_ver)
        try:
            norm = _normalize_remote_pack(str(raw_key), meta_copy)
        except ValueError:
            continue
        out[norm["pack_key"]] = norm
    return out


def _fetch_remote_manifest() -> tuple[dict[str, dict[str, Any]], str]:
    settings = db.get_settings()
    proxy_url = (
        str(settings.get("proxy_url") or "").strip()
        if settings.get("proxy_enabled")
        else ""
    )
    mirror = str(settings.get("suwayomi_github_mirror") or "").strip()
    base = _release_base()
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
                "词典发布清单不存在或暂无权限访问，请稍后重试"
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
    parsed = _parse_manifest_packs(manifest)
    with _registry_lock:
        doc = _read_registry_doc()
        doc["remote_packs"] = parsed
        doc["catalog_updated_at"] = int(time.time())
        _write_registry_doc(doc)
    return parsed, proxy_url


def refresh_catalog() -> dict[str, Any]:
    """Fetch remote manifest.json, absorb any newly published packs/languages, and return registry."""
    _fetch_remote_manifest()
    return get_registry()


def _pack_url(pack_key: str, pack_meta: dict[str, Any]) -> str:
    """Build a safe release URL for a builtin pack without trusting external hosts."""
    base = _release_base()
    expected_filename = f"dict_{pack_key}.db.gz"
    filename = str(pack_meta.get("filename") or expected_filename).strip()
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


def _decompress_pack(dict_id: str, src: Path, dst: Path) -> str:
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
                            ratio = min(1.0, max(0.0, raw.tell() / gz_size))
                            pct = int(90 + 7 * ratio)
                            if pct > last_pct:
                                last_pct = min(97, pct)
                                _set_pack_state(
                                    dict_id,
                                    state="building",
                                    progress_pct=last_pct,
                                    stage="解压离线词典数据库...",
                                )
            if gz_size > 0:
                ratio = min(1.0, max(0.0, raw.tell() / gz_size))
                pct = int(90 + 7 * ratio)
                if pct > last_pct:
                    last_pct = min(97, pct)
                    _set_pack_state(
                        dict_id,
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


def _dict_worker(dict_id: str) -> None:
    pack_key = dict_id.removeprefix("builtin:")
    directory = _dicts_dir()
    directory.mkdir(parents=True, exist_ok=True)
    tmp_gz = directory / f".tmp_{pack_key}.db.gz"
    tmp_db = directory / f".tmp_{pack_key}.db"
    final_path = _dict_path(pack_key)
    proxy_url = ""
    try:
        settings = db.get_settings()
        proxy_url = (
            str(settings.get("proxy_url") or "").strip()
            if settings.get("proxy_enabled")
            else ""
        )
        mirror = str(settings.get("suwayomi_github_mirror") or "").strip()
        _set_pack_state(
            dict_id,
            state="downloading",
            progress_pct=2,
            downloaded_bytes=0,
            total_bytes=0,
            stage="获取词典清单...",
            error="",
        )
        packs, proxy_url = _fetch_remote_manifest()
        pack_meta = packs.get(pack_key)
        if not isinstance(pack_meta, dict):
            raise RuntimeError(
                "词典发布清单中未找到该语种数据包，请稍后重试"
            )

        pack_label = str(pack_meta.get("name") or dict_id)
        expected_sha256 = str(pack_meta.get("sha256") or "").strip()
        expected_db_sha256 = str(pack_meta.get("db_sha256") or "").strip()
        try:
            expected_gz_size = max(
                0, int(pack_meta.get("gz_size_bytes") or 0)
            )
        except (TypeError, ValueError):
            expected_gz_size = 0
        pack_url = _pack_url(pack_key, pack_meta)

        _set_pack_state(
            dict_id,
            state="downloading",
            progress_pct=4,
            stage=f"下载 {pack_label} 包",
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
                pct = int(4 + 80 * min(1.0, downloaded / eff_total))
                pct = max(4, min(84, pct))
                last_pct = pct
            else:
                if downloaded > last_downloaded:
                    last_pct = min(84, last_pct + 1)
                pct = last_pct
            last_downloaded = downloaded
            _set_pack_state(
                dict_id,
                state="downloading",
                progress_pct=pct,
                stage=f"下载 {pack_label} 包",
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
            raise RuntimeError(f"下载 {pack_label} 包失败: {detail}") from exc

        _set_pack_state(
            dict_id,
            state="building",
            progress_pct=86,
            stage="校验数据包完整性...",
        )
        if expected_sha256:
            actual_sha256 = _file_sha256(tmp_gz)
            if actual_sha256.casefold() != expected_sha256.casefold():
                raise RuntimeError("词典压缩包 SHA-256 校验失败，请重试")

        _set_pack_state(
            dict_id,
            state="building",
            progress_pct=90,
            stage="解压离线词典数据库...",
        )
        actual_db_sha256 = _decompress_pack(dict_id, tmp_gz, tmp_db)
        _set_pack_state(
            dict_id,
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
        _set_pack_state(
            dict_id,
            state="ready",
            progress_pct=100,
            stage="ready",
            downloaded_bytes=0,
            total_bytes=0,
            error="",
        )
    except Exception as exc:
        logger.exception("下载或安装 %s 词典失败", dict_id)
        message = _short_error(exc, proxy_url)
        _set_pack_state(
            dict_id,
            state="error",
            progress_pct=0,
            stage="error",
            downloaded_bytes=0,
            total_bytes=0,
            error=f"安装词典失败: {message}",
        )
    finally:
        for path in directory.glob(f".tmp_{pack_key}*"):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass


def _read_db_stats(pack_key: str) -> dict[str, Any]:
    path = _dict_path(pack_key)
    empty = {
        "entry_count": 0,
        "phrase_count": 0,
        "size_bytes": 0,
        "updated_at": 0,
        "warnings": [],
        "schema_version": "0",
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
    phrase_count = 0
    updated_at = int(stat.st_mtime)
    warnings: list[str] = []
    schema_version = "0"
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
                phrase_count = int(meta.get("phrase_count") or 0)
            except (TypeError, ValueError):
                phrase_count = 0
            if not phrase_count and _has_table(conn, "phrases"):
                row = conn.execute("SELECT COUNT(*) FROM phrases").fetchone()
                phrase_count = int(row[0]) if row else 0
            try:
                updated_at = int(meta.get("updated_at") or updated_at)
            except (TypeError, ValueError):
                pass
            sv = str(meta.get("schema_version") or "").strip()
            if sv:
                schema_version = sv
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
        "phrase_count": phrase_count,
        "size_bytes": stat.st_size,
        "updated_at": updated_at,
        "warnings": warnings,
        "schema_version": schema_version,
        "sources": sources,
    }
    with _stats_lock:
        _stats_cache[key] = (identity, dict(result))
    return result


def _is_pack_active_or_queued(dict_id: str) -> bool:
    with _queue_lock:
        return _active_pack_id == dict_id or dict_id in _pending_queue


def _queue_worker() -> None:
    global _active_pack_id, _worker_thread
    while True:
        with _queue_lock:
            if not _pending_queue:
                _worker_thread = None
                return
            dict_id = _pending_queue.popleft()
            _active_pack_id = dict_id
        try:
            _dict_worker(dict_id)
        except Exception as exc:
            logger.exception("下载或安装 %s 词典失败", dict_id)
            _set_pack_state(
                dict_id,
                state="error",
                progress_pct=0,
                stage="error",
                downloaded_bytes=0,
                total_bytes=0,
                error=f"安装词典失败: {_short_error(exc)}",
            )
        finally:
            with _queue_lock:
                if _active_pack_id == dict_id:
                    _active_pack_id = None


def _dir_size_bytes(path_str: str) -> int:
    root = Path(path_str)
    total = 0
    try:
        for p in root.rglob("*"):
            if p.is_file():
                try:
                    total += p.stat().st_size
                except OSError:
                    pass
    except OSError:
        pass
    return total


def _apply_pack_overrides(
    record: dict[str, Any],
    override: dict[str, Any] | None,
) -> dict[str, Any]:
    if isinstance(override, dict):
        if "enabled" in override:
            record["enabled"] = bool(override["enabled"])
        if "priority" in override:
            try:
                record["priority"] = max(0, min(9999, int(override["priority"])))
            except (TypeError, ValueError):
                pass
        if isinstance(override.get("name"), str) and override["name"].strip():
            record["name"] = override["name"].strip()[:120]
        if isinstance(override.get("source_lang"), str):
            raw_sl = override["source_lang"].strip().lower()
            if raw_sl and _LANG_CODE_RE.fullmatch(raw_sl):
                record["source_lang"] = raw_sl
        if "target_langs" in override and isinstance(override["target_langs"], list):
            record["target_langs"] = _unique_lang_list(override["target_langs"])

    src_lang = str(record.get("source_lang") or "").strip().lower()
    record["source_lang"] = src_lang
    record["source_lang_label"] = get_language_meta(src_lang)["label"]
    targets = _unique_lang_list(record.get("target_langs"))
    record["target_langs"] = targets
    if src_lang and src_lang != "auto" and targets:
        record["directions"] = _build_directions(src_lang, targets)
    elif not isinstance(record.get("directions"), list):
        record["directions"] = []
    return record


def _discover_builtin_keys(doc: dict[str, Any]) -> list[str]:
    keys: list[str] = []
    seen: set[str] = set()

    def add(k: str) -> None:
        norm = k.strip().lower()
        if norm and _LANG_CODE_RE.fullmatch(norm) and norm not in seen:
            seen.add(norm)
            keys.append(norm)

    for k in _DEFAULT_BUILTIN_ORDER:
        add(k)
    remote = doc.get("remote_packs") or {}
    if isinstance(remote, dict):
        for k in sorted(remote.keys()):
            add(str(k).removeprefix("builtin:"))
    d = _dicts_dir()
    if d.is_dir():
        for db_file in sorted(d.glob("dict_*.db")):
            stem = db_file.stem
            if stem.startswith("dict_") and len(stem) > 5:
                add(stem[5:])
    return keys


def _build_builtin_record(
    pack_key: str,
    doc: dict[str, Any],
) -> dict[str, Any]:
    dict_id = f"builtin:{pack_key}"
    base = dict(_DEFAULT_BUILTIN_PACKS.get(pack_key) or {})
    remote_all = doc.get("remote_packs") or {}
    remote = remote_all.get(pack_key) if isinstance(remote_all, dict) else None
    if not isinstance(remote, dict):
        remote = {}

    lang_meta = get_language_meta(pack_key)
    src_lang = str(
        remote.get("source_lang") or base.get("source_lang") or pack_key
    ).strip().lower()
    target_langs = _unique_lang_list(
        remote.get("target_langs") or base.get("target_langs") or [src_lang]
    )
    directions = _unique_str_list(
        remote.get("directions") or base.get("directions") or _build_directions(src_lang, target_langs)
    )
    name = str(
        remote.get("name") or base.get("name") or f"{lang_meta['label']}词典"
    ).strip()

    db_path = _dict_path(pack_key)
    installed = db_path.is_file()
    stats = _read_db_stats(pack_key) if installed else {
        "entry_count": int(remote.get("entry_count") or 0),
        "phrase_count": int(remote.get("phrase_count") or 0),
        "size_bytes": int(remote.get("db_size_bytes") or 0),
        "updated_at": int(remote.get("updated_at") or 0),
        "warnings": list(remote.get("warnings") or []),
        "schema_version": str(
            remote.get("schema_version") or base.get("schema_version") or "4"
        ),
        "sources": str(remote.get("sources") or base.get("sources") or ""),
    }

    with _queue_lock:
        active = _is_pack_active_or_queued(dict_id)
        lock = _get_pack_lock(dict_id)
        with lock:
            info = dict(_pack_state.setdefault(dict_id, _default_pack_state()))
            if active and info["state"] in ("uninstalled", "idle"):
                info.update(
                    state="downloading",
                    progress_pct=0,
                    downloaded_bytes=0,
                    total_bytes=0,
                    stage="排队等待下载...",
                    error="",
                )
            if not active and info["state"] in _ACTIVE_STATES:
                info["state"] = (
                    "error"
                    if info.get("error")
                    else ("ready" if installed else "uninstalled")
                )
            if installed and info["state"] in ("uninstalled", "idle"):
                info.update(
                    state="ready",
                    progress_pct=100,
                    stage="ready",
                    downloaded_bytes=0,
                    total_bytes=0,
                )
            if not installed and info["state"] == "ready":
                info.update(
                    state="uninstalled",
                    progress_pct=0,
                    stage="",
                    downloaded_bytes=0,
                    total_bytes=0,
                )
            if info["state"] == "ready":
                info.update(
                    progress_pct=100,
                    stage="ready",
                    downloaded_bytes=0,
                    total_bytes=0,
                )
            if info["state"] == "idle":
                info["state"] = "ready" if installed else "uninstalled"

    schema_ver = str(
        stats.get("schema_version")
        or remote.get("schema_version")
        or base.get("schema_version")
        or "4"
    )
    if schema_ver == "0":
        schema_ver = str(base.get("schema_version") or "4")

    record: dict[str, Any] = {
        "id": dict_id,
        "name": name,
        "source_lang": src_lang,
        "source_lang_label": get_language_meta(src_lang)["label"],
        "target_langs": target_langs,
        "directions": directions,
        "origin": "builtin",
        "format": "sqlite_v4",
        "enabled": True,
        "priority": int(base.get("priority") or 10),
        "installed": installed,
        "state": str(info["state"]),
        "progress_pct": max(0, min(100, int(info.get("progress_pct") or 0))),
        "stage": str(info.get("stage") or ""),
        "downloaded_bytes": max(0, int(info.get("downloaded_bytes") or 0)),
        "total_bytes": max(0, int(info.get("total_bytes") or 0)),
        "error": str(info.get("error") or ""),
        "entry_count": int(stats["entry_count"]),
        "phrase_count": int(stats["phrase_count"]),
        "size_bytes": int(stats["size_bytes"]),
        "schema_version": schema_ver,
        "coverage_desc": str(
            remote.get("coverage_desc") or base.get("coverage_desc") or ""
        ).strip(),
        "sources": (
            str(stats.get("sources") or "").strip()
            or str(remote.get("sources") or "").strip()
            or str(base.get("sources") or "").strip()
        ),
        "features": _unique_str_list(
            remote.get("features") or base.get("features") or []
        ),
        "warnings": list(stats.get("warnings") or []),
        "updated_at": int(stats["updated_at"]),
    }
    override = (doc.get("overrides") or {}).get(dict_id)
    return _apply_pack_overrides(record, override)


def _build_imported_record(
    item: dict[str, Any],
    doc: dict[str, Any],
    default_priority: int = 20,
) -> dict[str, Any]:
    dict_id = str(item["dict_id"])
    fmt = str(item.get("format") or "mdx").strip().lower()
    if fmt not in ("mdx", "stardict", "yomitan"):
        fmt = "mdx"
    src_lang = str(item.get("source_lang") or "").strip().lower()
    target_langs = _unique_lang_list(item.get("target_langs"))
    has_mdd = bool(item.get("has_mdd"))
    mdd_count = int(item.get("mdd_count") or 0)
    features = ["imported"]
    if has_mdd:
        features.append("mdd_media")
    if fmt in ("mdx", "yomitan"):
        features.append("html_rich")

    size_bytes = _dir_size_bytes(str(item.get("dir_path") or ""))
    sources = str(
        item.get("author")
        or item.get("source_filename")
        or item.get("source_name")
        or fmt.upper()
    ).strip()
    coverage_desc = str(item.get("description") or "").strip() or (
        f"本地导入词典（{fmt.upper()}）"
    )

    record: dict[str, Any] = {
        "id": dict_id,
        "name": str(item.get("name") or dict_id).strip(),
        "source_lang": src_lang,
        "source_lang_label": get_language_meta(src_lang)["label"],
        "target_langs": target_langs,
        "directions": _build_directions(src_lang, target_langs),
        "origin": "imported",
        "format": fmt,
        "enabled": True,
        "priority": default_priority,
        "installed": True,
        "state": "ready",
        "progress_pct": 100,
        "stage": "ready",
        "downloaded_bytes": 0,
        "total_bytes": 0,
        "error": "",
        "entry_count": int(item.get("entry_count") or 0),
        "phrase_count": 0,
        "size_bytes": size_bytes,
        "schema_version": "1",
        "coverage_desc": coverage_desc,
        "sources": sources,
        "features": features,
        "warnings": [],
        "updated_at": int(item.get("created_at") or 0),
        "has_mdd": has_mdd,
        "mdd_count": mdd_count,
    }
    override = (doc.get("overrides") or {}).get(dict_id)
    return _apply_pack_overrides(record, override)


def _summarize_languages(dicts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_code: dict[str, dict[str, Any]] = {}
    for pack in dicts:
        code = str(pack.get("source_lang") or "").strip().lower()
        if not code:
            continue
        bucket = by_code.get(code)
        if bucket is None:
            meta = get_language_meta(code)
            bucket = {
                "code": meta["code"],
                "label": meta["label"],
                "short_label": meta["short_label"],
                "dict_count": 0,
                "installed_count": 0,
                "enabled_count": 0,
                "target_langs": [],
            }
            by_code[code] = bucket
        bucket["dict_count"] += 1
        if pack.get("installed"):
            bucket["installed_count"] += 1
        if pack.get("installed") and pack.get("enabled"):
            bucket["enabled_count"] += 1
        for tgt in pack.get("target_langs") or []:
            if tgt not in bucket["target_langs"]:
                bucket["target_langs"].append(tgt)
    return list(by_code.values())


def get_registry() -> dict[str, Any]:
    """Return dynamic registry containing all builtin/remote and imported dictionaries."""
    doc = _read_registry_doc()
    builtin_keys = _discover_builtin_keys(doc)
    dicts: list[dict[str, Any]] = [
        _build_builtin_record(key, doc) for key in builtin_keys
    ]
    imported_items = dict_importer.list_imported_dicts(Path(config.DATA_DIR))
    for idx, item in enumerate(imported_items):
        dicts.append(_build_imported_record(item, doc, default_priority=20 + idx * 10))

    dicts.sort(
        key=lambda p: (
            int(p.get("priority", 10)),
            0 if p.get("origin") == "builtin" else 1,
            str(p.get("id") or ""),
        )
    )
    languages = _summarize_languages(dicts)
    return {
        "dicts": dicts,
        "languages": languages,
        "catalog_updated_at": int(doc.get("catalog_updated_at") or 0),
    }


def get_status() -> dict[str, Any]:
    """Alias for get_registry() returning the dynamic dictionary registry."""
    return get_registry()


def get_reader_catalog() -> dict[str, Any]:
    """Return active reader-facing language options, directions, and enabled dicts."""
    reg = get_registry()
    all_dicts = reg["dicts"]
    active_dicts = [
        p for p in all_dicts if p.get("installed") and p.get("enabled")
    ]
    languages = _summarize_languages(all_dicts)

    target_codes: list[str] = []
    directions: list[str] = []
    for p in active_dicts:
        for tgt in p.get("target_langs") or []:
            if tgt not in target_codes:
                target_codes.append(tgt)
        for d in p.get("directions") or []:
            if d not in directions:
                directions.append(d)

    dict_summaries = [
        {
            "id": p["id"],
            "name": p["name"],
            "source_lang": p["source_lang"],
            "source_lang_label": p["source_lang_label"],
            "target_langs": p["target_langs"],
            "directions": p["directions"],
            "origin": p["origin"],
            "format": p["format"],
            "priority": p["priority"],
            "entry_count": p["entry_count"],
            "features": p["features"],
            "has_mdd": bool(p.get("has_mdd")),
        }
        for p in active_dicts
    ]
    return {
        "ok": True,
        "languages": languages,
        "target_languages": [get_language_meta(c) for c in target_codes],
        "directions": directions,
        "dicts": dict_summaries,
    }


def _resolve_install_targets(ids_or_all: Any) -> list[str]:
    reg = get_registry()
    builtin_ids = [
        str(p["id"]) for p in reg["dicts"] if p.get("origin") == "builtin"
    ]
    builtin_set = set(builtin_ids)

    if ids_or_all == "all":
        return builtin_ids
    if isinstance(ids_or_all, str):
        raw_list = [ids_or_all]
    elif isinstance(ids_or_all, (list, tuple, set)):
        raw_list = [str(x) for x in ids_or_all]
    else:
        raise ValueError("dict_id 或 ids 参数格式无效")

    resolved: list[str] = []
    for raw in raw_list:
        token = str(raw or "").strip().lower()
        if not token:
            continue
        if token == "all":
            return builtin_ids
        candidate = token if ":" in token else f"builtin:{token}"
        if candidate not in builtin_set:
            raise ValueError(f"未找到可安装的官方词典包: {raw}")
        if candidate not in resolved:
            resolved.append(candidate)
    if not resolved:
        raise ValueError("请指定要安装的词典包 dict_id")
    return resolved


def trigger_install(ids: str | list[str]) -> dict[str, Any]:
    """Queue installation/update for one or more builtin dictionary packs."""
    global _worker_thread
    targets = _resolve_install_targets(ids)
    with _queue_lock:
        for dict_id in targets:
            if _is_pack_active_or_queued(dict_id):
                continue
            _pending_queue.append(dict_id)
            _set_pack_state(
                dict_id,
                state="downloading",
                progress_pct=0,
                downloaded_bytes=0,
                total_bytes=0,
                stage="排队等待下载...",
                error="",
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
                for dict_id in failed:
                    _set_pack_state(
                        dict_id,
                        state="error",
                        progress_pct=0,
                        stage="error",
                        downloaded_bytes=0,
                        total_bytes=0,
                        error=f"启动词典下载线程失败: {exc}",
                    )
                raise RuntimeError("启动词典下载线程失败") from exc
    return get_registry()


def trigger_download(lang: str) -> dict[str, Any]:
    """Backward-compatible wrapper for trigger_install."""
    return trigger_install(lang)


def update_dict_config(dict_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    """Persist enabled/priority/name/source_lang/target_langs overrides for any dict."""
    if not isinstance(patch, dict):
        raise ValueError("请求体必须是对象")
    raw_id = str(dict_id or "").strip()
    reg = get_registry()
    by_id = {p["id"]: p for p in reg["dicts"]}
    if raw_id not in by_id and ":" not in raw_id and f"builtin:{raw_id}" in by_id:
        raw_id = f"builtin:{raw_id}"
    if raw_id not in by_id:
        raise FileNotFoundError(f"词典不存在: {dict_id}")

    allowed = {"enabled", "priority", "name", "source_lang", "target_langs"}
    cleaned: dict[str, Any] = {}
    if "enabled" in patch:
        cleaned["enabled"] = bool(patch["enabled"])
    if "priority" in patch:
        raw_prio = patch["priority"]
        if isinstance(raw_prio, bool):
            raise ValueError("priority 必须是整数")
        try:
            prio = int(raw_prio)
        except (TypeError, ValueError) as exc:
            raise ValueError("priority 必须是整数") from exc
        cleaned["priority"] = max(0, min(9999, prio))
    if "name" in patch:
        name = str(patch["name"] or "").strip()
        if not name:
            raise ValueError("name 不能为空")
        cleaned["name"] = name[:120]
    if "source_lang" in patch:
        cleaned["source_lang"] = _normalize_lang_code(
            str(patch["source_lang"] or ""), allow_empty=False
        )
    if "target_langs" in patch:
        raw_tl = patch["target_langs"]
        if isinstance(raw_tl, str):
            raw_tl = [x.strip() for x in raw_tl.split(",") if x.strip()]
        if not isinstance(raw_tl, list):
            raise ValueError("target_langs 必须是字符串数组")
        cleaned["target_langs"] = [
            _normalize_lang_code(str(x)) for x in raw_tl if str(x).strip()
        ]

    if not any(k in patch for k in allowed):
        raise ValueError("未提供可更新的配置字段")

    with _registry_lock:
        doc = _read_registry_doc()
        overrides = doc.setdefault("overrides", {})
        cur = dict(overrides.get(raw_id) or {})
        cur.update(cleaned)
        overrides[raw_id] = cur
        _write_registry_doc(doc)

    updated_reg = get_registry()
    updated_item = next(
        (p for p in updated_reg["dicts"] if p["id"] == raw_id), None
    )
    return {"dict": updated_item, **updated_reg}


def delete_dict_pack(dict_id: str) -> dict[str, Any]:
    """Uninstall a builtin dictionary pack or delete an imported dictionary."""
    raw_id = str(dict_id or "").strip()
    if ":" not in raw_id:
        raw_id = f"builtin:{raw_id.lower()}"

    if raw_id.startswith("builtin:"):
        pack_key = _normalize_lang_code(raw_id.removeprefix("builtin:"))
        reg = get_registry()
        known_ids = {p["id"] for p in reg["dicts"]}
        if raw_id not in known_ids:
            raise FileNotFoundError(f"词典不存在: {dict_id}")
        directory = _dicts_dir()
        path = _dict_path(pack_key)
        with _queue_lock:
            if _is_pack_active_or_queued(raw_id):
                raise ValueError("词典正在下载或构建，无法删除")
            with _get_pack_lock(raw_id):
                for suffix in ("", "-wal", "-shm"):
                    Path(f"{path}{suffix}").unlink(missing_ok=True)
                for tmp in directory.glob(f".tmp_{pack_key}*"):
                    try:
                        tmp.unlink(missing_ok=True)
                    except OSError:
                        pass
                _pack_state[raw_id] = _default_pack_state()
        with _stats_lock:
            _stats_cache.pop(str(path), None)
        return get_registry()

    if raw_id.startswith("imported:"):
        deleted = dict_importer.delete_imported_dict(
            Path(config.DATA_DIR), raw_id
        )
        if not deleted:
            raise FileNotFoundError(f"导入词典不存在: {dict_id}")
        with _registry_lock:
            doc = _read_registry_doc()
            overrides = doc.get("overrides")
            if isinstance(overrides, dict) and raw_id in overrides:
                overrides.pop(raw_id, None)
                _write_registry_doc(doc)
        return get_registry()

    raise FileNotFoundError(f"词典不存在: {dict_id}")


def delete_dict(lang: str) -> dict[str, Any]:
    """Backward-compatible wrapper for delete_dict_pack."""
    return delete_dict_pack(lang)


def import_local_dict(
    filename: str,
    raw_bytes: bytes,
    *,
    source_lang: str = "",
    target_langs: list[str] | None = None,
    custom_name: str = "",
) -> dict[str, Any]:
    """Import an uploaded MDX/StarDict/Yomitan archive and return record + registry."""
    src_lang = _normalize_lang_code(source_lang, allow_empty=True)
    tgt_langs = (
        [_normalize_lang_code(t) for t in target_langs if str(t).strip()]
        if target_langs is not None
        else None
    )
    summary = dict_importer.import_uploaded_file(
        Path(config.DATA_DIR),
        filename,
        raw_bytes,
        source_lang=src_lang,
        target_langs=tgt_langs,
        custom_name=str(custom_name or "").strip(),
    )
    reg = get_registry()
    record = next(
        (p for p in reg["dicts"] if p["id"] == summary.get("dict_id")),
        None,
    )
    return {"imported": record or summary, **reg}


def scan_local_imports() -> dict[str, Any]:
    """Scan imports/dropin/ for local dictionaries and return imported records + registry."""
    imported_list = dict_importer.scan_import_folder(Path(config.DATA_DIR))
    reg = get_registry()
    by_id = {p["id"]: p for p in reg["dicts"]}
    records = [
        by_id.get(item.get("dict_id"), item) for item in imported_list
    ]
    return {"imported": records, "count": len(records), **reg}


# ---------------------------------------------------------------------------
# Lookup helpers (Schema v3 & v4 + Imported MDX/StarDict/Yomitan)
# ---------------------------------------------------------------------------


_SECTION_ORDER: dict[str, tuple[str, ...]] = {
    "zh": ("现代释义", "成语释义", "中文释义", "古义考据", "中英释义", "中日释义"),
    "ja": ("中日释义", "日日释义", "日英释义"),
    "en": ("英中释义", "英英释义", "英日释义"),
}

_SECTION_LABEL_TARGET: dict[str, str] = {
    "现代释义": "zh",
    "成语释义": "zh",
    "中文释义": "zh",
    "古义考据": "zh",
    "古汉语释义": "zh",
    "汉语释义": "zh",
    "中中释义": "zh",
    "汉汉释义": "zh",
    "英中释义": "zh",
    "日中释义": "zh",
    "韩中释义": "zh",
    "法中释义": "zh",
    "德中释义": "zh",
    "西中释义": "zh",
    "俄中释义": "zh",
    "日日释义": "ja",
    "日语释义": "ja",
    "英日释义": "ja",
    "韩日释义": "ja",
    "英英释义": "en",
    "英语释义": "en",
    "中英释义": "en",
    "日英释义": "en",
    "韩英释义": "en",
}

_CHAR_LANG_MAP: dict[str, str] = {
    "中": "zh",
    "汉": "zh",
    "日": "ja",
    "英": "en",
    "韩": "ko",
    "法": "fr",
    "德": "de",
    "西": "es",
    "俄": "ru",
}


def _infer_section_target_lang(
    section: dict[str, Any],
    source_lang: str,
    dict_target_langs: list[str] | None = None,
    sample_text: str = "",
) -> str:
    explicit = str(section.get("target_lang") or "").strip().lower()
    if explicit and _LANG_CODE_RE.fullmatch(explicit):
        return explicit

    label = _clean_text(section.get("label") or "")
    if label == "中日释义":
        return "ja" if source_lang == "zh" else "zh"
    if label in _SECTION_LABEL_TARGET:
        return _SECTION_LABEL_TARGET[label]

    if label.endswith("释义") and len(label) >= 4:
        pair = label[:-2]
        if len(pair) == 2 and pair[0] in _CHAR_LANG_MAP and pair[1] in _CHAR_LANG_MAP:
            l1, l2 = _CHAR_LANG_MAP[pair[0]], _CHAR_LANG_MAP[pair[1]]
            if l1 == source_lang:
                return l2
            if l2 == source_lang:
                return l1
            return l2

    if dict_target_langs and len(dict_target_langs) == 1:
        return dict_target_langs[0]

    if sample_text:
        detected = _detect_lang(sample_text)
        if not dict_target_langs or detected in dict_target_langs:
            return detected

    if dict_target_langs:
        return dict_target_langs[0]
    return ""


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
    cols = _table_columns(conn, "entries")
    is_phrase_expr = "is_phrase" if "is_phrase" in cols else "0 AS is_phrase"
    readings_expr = (
        "readings_json" if "readings_json" in cols else "'[]' AS readings_json"
    )
    ipa_uk_expr = "ipa_uk" if "ipa_uk" in cols else "'' AS ipa_uk"
    ipa_us_expr = "ipa_us" if "ipa_us" in cols else "'' AS ipa_us"
    ipa_same_expr = "ipa_same" if "ipa_same" in cols else "0 AS ipa_same"
    return (
        "SELECT id, headword, normalized, reading, pitch, pos, source_name, "
        f"sections_json, freq, {is_phrase_expr}, {readings_expr}, "
        f"{ipa_uk_expr}, {ipa_us_expr}, {ipa_same_expr} FROM entries"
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


def _split_pitch_tokens(raw_pitch: str) -> list[str]:
    if not raw_pitch:
        return []
    out: list[str] = []
    for part in re.split(r"[/,、\s]+", str(raw_pitch).strip()):
        tok = part.strip()
        if tok and tok not in out:
            out.append(tok)
    return out


def _normalize_readings_list(
    raw_items: Any,
    *,
    fallback_reading: str = "",
    fallback_pitch: str = "",
    lang: str = "",
) -> list[dict[str, Any]]:
    if isinstance(raw_items, str):
        try:
            decoded = json.loads(raw_items or "[]")
        except (TypeError, ValueError):
            decoded = []
    elif isinstance(raw_items, list):
        decoded = raw_items
    else:
        decoded = []

    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for idx, item in enumerate(decoded):
        if isinstance(item, str):
            r_text = _clean_text(item)
            if not r_text:
                continue
            kana = _normalize_key(r_text, lang) if lang else r_text
            key = (kana or r_text).casefold()
            if key in seen:
                continue
            seen.add(key)
            out.append({
                "reading": r_text,
                "kana": kana,
                "pitch": _split_pitch_tokens(fallback_pitch) if idx == 0 else [],
                "common": idx == 0,
                "freq_rank": 0,
                "tags": [],
                "senses_hint": [],
            })
        elif isinstance(item, dict):
            r_text = _clean_text(item.get("reading") or item.get("kana") or "")
            kana = _clean_text(item.get("kana") or "")
            if not r_text and not kana:
                continue
            if not kana:
                kana = _normalize_key(r_text, lang) if lang else r_text
            if not r_text:
                r_text = kana
            key = (kana or r_text).casefold()
            if key in seen:
                continue
            seen.add(key)
            raw_p = item.get("pitch")
            if isinstance(raw_p, list):
                pitch_list = [str(p).strip() for p in raw_p if str(p).strip()]
            elif isinstance(raw_p, str):
                pitch_list = _split_pitch_tokens(raw_p)
            else:
                pitch_list = []
            try:
                freq_rank = max(0, int(item.get("freq_rank") or 0))
            except (TypeError, ValueError):
                freq_rank = 0
            out.append({
                "reading": r_text,
                "kana": kana,
                "pitch": pitch_list,
                "common": bool(item.get("common")),
                "freq_rank": freq_rank,
                "tags": _unique_str_list(item.get("tags")),
                "senses_hint": _unique_str_list(item.get("senses_hint")),
            })

    if not out:
        fb = _clean_text(fallback_reading)
        if fb and lang != "en":
            kana = _normalize_key(fb, lang) if lang else fb
            out.append({
                "reading": fb,
                "kana": kana,
                "pitch": _split_pitch_tokens(fallback_pitch),
                "common": True,
                "freq_rank": 0,
                "tags": [],
                "senses_hint": [],
            })
    return out


def _decode_sections(
    raw: Any,
    fallback_pos: str,
    headword: str = "",
    lang: str = "",
    dict_target_langs: list[str] | None = None,
) -> list[dict[str, Any]]:
    if isinstance(raw, list):
        decoded = raw
    else:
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
        sample_gloss = ""
        for item in section.get("items") or []:
            if isinstance(item, dict):
                gloss = _clean_text(item.get("gloss") or item.get("text"))
                if not gloss:
                    continue
                if not sample_gloss:
                    sample_gloss = gloss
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
                    if not sample_gloss:
                        sample_gloss = text
                    items.append(text)
            elif item is not None:
                text = _clean_text(item)
                if text:
                    if not sample_gloss:
                        sample_gloss = text
                    items.append(text)
        if not items:
            continue
        label = _clean_text(section.get("label") or "")
        pos = _clean_pos(section.get("pos"), headword) or cleaned_fallback
        target_lang = _infer_section_target_lang(
            section,
            source_lang=lang,
            dict_target_langs=dict_target_langs,
            sample_text=sample_gloss,
        )
        sections.append({
            "label": label,
            "pos": pos,
            "target_lang": target_lang,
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


def _filter_sections_by_targets(
    sections: list[dict[str, Any]],
    target_filter: list[str],
) -> list[dict[str, Any]]:
    if not target_filter:
        return sections
    allowed = set(target_filter)
    return [
        sec for sec in sections
        if str(sec.get("target_lang") or "").strip().lower() in allowed
    ]


def _entry_from_row(
    row: sqlite3.Row,
    lang: str = "",
    *,
    pack: dict[str, Any] | None = None,
    target_filter: list[str] | None = None,
) -> dict[str, Any]:
    keys = set(row.keys())
    headword = str(row["headword"] or "")
    pos = _clean_pos(row["pos"], headword)
    is_phrase = bool(row["is_phrase"]) if "is_phrase" in keys else False
    raw_reading = str(row["reading"] or "")
    pitch = str(row["pitch"] or "")
    raw_readings_json = row["readings_json"] if "readings_json" in keys else "[]"
    readings = _normalize_readings_list(
        raw_readings_json,
        fallback_reading=raw_reading,
        fallback_pitch=pitch,
        lang=lang,
    )

    ipa_uk = _clean_text(row["ipa_uk"]) if "ipa_uk" in keys else ""
    ipa_us = _clean_text(row["ipa_us"]) if "ipa_us" in keys else ""
    ipa_same = bool(int(row["ipa_same"] or 0)) if "ipa_same" in keys else False
    if ipa_uk and ipa_us and ipa_uk == ipa_us:
        ipa_same = True
    ipa_generic = ""
    if lang == "en" and not ipa_uk and not ipa_us and raw_reading.strip():
        ipa_generic = raw_reading.strip()

    dict_target_langs = list(pack.get("target_langs") or []) if pack else []
    sections = _decode_sections(
        row["sections_json"],
        pos,
        headword=headword,
        lang=lang,
        dict_target_langs=dict_target_langs,
    )
    if target_filter:
        sections = _filter_sections_by_targets(sections, target_filter)

    return {
        "dict_id": pack["id"] if pack else f"builtin:{lang}",
        "dict_name": pack["name"] if pack else get_language_meta(lang)["label"],
        "origin": pack["origin"] if pack else "builtin",
        "source_lang": pack["source_lang"] if pack and pack.get("source_lang") else lang,
        "headword": headword,
        "reading": raw_reading,
        "readings": readings,
        "pitch": pitch,
        "ipa_uk": ipa_uk,
        "ipa_us": ipa_us,
        "ipa_same": ipa_same,
        "ipa_generic": ipa_generic,
        "pos": pos,
        "source_name": str(row["source_name"] or ""),
        "is_phrase": is_phrase,
        "sections": sections,
        "html_content": "",
    }


def _entries_from_matches(
    matches: Iterable[dict[str, Any]],
    lang: str = "",
    limit: int = _MAX_ENTRIES,
    *,
    pack: dict[str, Any] | None = None,
    target_filter: list[str] | None = None,
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in list(matches):
        entry = _entry_from_row(
            item["row"], lang, pack=pack, target_filter=target_filter
        )
        if target_filter and not entry["sections"]:
            continue
        out.append(entry)
        if len(out) >= limit:
            break
    return out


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


def _query_builtin_conn(
    conn: sqlite3.Connection,
    query: str,
    lang_key: str,
    candidate_values: list[str],
    phrase_window: str,
    phrase_offset: int,
    *,
    pack: dict[str, Any],
    target_filter: list[str],
) -> tuple[str, str, str, list[dict[str, Any]], list[dict[str, Any]]]:
    select_sql = _lookup_select(conn)
    has_phrases = _has_table(conn, "phrases")
    has_forms = _has_table(conn, "forms")

    raw_inputs = [query, *candidate_values]
    clean_inputs = [_strip_trailing_punct(x) or x for x in raw_inputs]
    norm_inputs = [_normalize_key(x, lang_key) for x in clean_inputs]
    primary_raw = raw_inputs[0]
    primary_clean = clean_inputs[0]
    primary_norm = norm_inputs[0]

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
            entries = _entries_from_matches(
                ordered, lang_key, _MAX_ENTRIES, pack=pack, target_filter=target_filter
            )
            _, _, _, fb_entries, _ = _query_builtin_conn(
                conn, query, lang_key, candidate_values, "", -1,
                pack=pack, target_filter=target_filter,
            )
            if entries:
                return headword, headword, headword, entries, fb_entries[:3]

    direct = _lookup_direct_phrase(
        conn, query, lang_key, candidate_values,
        select_sql=select_sql,
        has_phrases=has_phrases,
        has_forms=has_forms,
    )
    if direct is not None:
        headword, ordered, matched_phrase = direct
        entries = _entries_from_matches(
            ordered, lang_key, _MAX_ENTRIES, pack=pack, target_filter=target_filter
        )
        if entries:
            return headword, matched_phrase, headword, entries, []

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
        select_sql=select_sql,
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
        elif lang_key == "ja" and str(row["reading"] or "") in reading_keys:
            priority = 50
        else:
            priority = 51
        _remember_match(matches, row, priority)
    if matches:
        ordered = _sorted_matches(matches)
        best = ordered[0]["row"]
        entries = _entries_from_matches(
            ordered, lang_key, _MAX_ENTRIES, pack=pack, target_filter=target_filter
        )
        if entries:
            hw = str(best["headword"])
            return hw, "", hw, entries, []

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
            select_sql=select_sql,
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
            entries = _entries_from_matches(
                ordered, lang_key, _MAX_ENTRIES, pack=pack, target_filter=target_filter
            )
            if entries:
                hw = str(best["headword"])
                return hw, "", hw, entries, []

    form_priorities: dict[str, int] = {}
    for idx in range(len(raw_inputs)):
        base = 0 if idx == 0 else 10 + idx * 3
        for value, val_off in (
            (raw_inputs[idx], 0),
            (clean_inputs[idx], 1),
            (norm_inputs[idx], 2),
        ):
            if value and (
                value not in form_priorities
                or base + val_off < form_priorities[value]
            ):
                form_priorities[value] = base + val_off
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
                conn, ordered_lemmas, lemma_norms, select_sql=select_sql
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
                entries = _entries_from_matches(
                    ordered, lang_key, _MAX_ENTRIES, pack=pack, target_filter=target_filter
                )
                if entries:
                    hw = str(best["headword"])
                    return hw, "", row_lemma.get(best_id, hw), entries, []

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
            prefix_order = {prefix: idx for idx, prefix in enumerate(prefixes)}
            best_order: int | None = None
            for row in rows:
                order = prefix_order.get(str(row["normalized"] or ""))
                if order is not None and (best_order is None or order < best_order):
                    best_order = order
            if best_order is not None:
                matches = {}
                for row in rows:
                    order = prefix_order.get(str(row["normalized"] or ""))
                    if order == best_order:
                        _remember_match(matches, row, 200 + order)
                if matches:
                    ordered = _sorted_matches(matches)
                    best = ordered[0]["row"]
                    entries = _entries_from_matches(
                        ordered, lang_key, _MAX_ENTRIES, pack=pack, target_filter=target_filter
                    )
                    if entries:
                        hw = str(best["headword"])
                        return hw, "", hw, entries, []

    return "", "", "", [], []


def _lookup_builtin_pack(
    pack: dict[str, Any],
    query: str,
    lang_key: str,
    candidate_values: list[str],
    phrase_window: str,
    phrase_offset: int,
    target_filter: list[str],
) -> tuple[str, str, str, list[dict[str, Any]], list[dict[str, Any]]]:
    pack_key = str(pack["id"]).removeprefix("builtin:")
    path = _dict_path(pack_key)
    if not path.is_file():
        return "", "", "", [], []
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as conn:
            conn.row_factory = sqlite3.Row
            return _query_builtin_conn(
                conn,
                query,
                lang_key,
                candidate_values,
                phrase_window,
                phrase_offset,
                pack=pack,
                target_filter=target_filter,
            )
    except sqlite3.Error:
        return "", "", "", [], []


_REL_SRC_RE = re.compile(
    r"""(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2""",
    re.IGNORECASE,
)


def _rewrite_mdd_html_urls(html_content: str, dict_id: str, has_mdd: bool) -> str:
    if not html_content or not has_mdd:
        return html_content
    encoded_id = quote(dict_id, safe=":-_")

    def repl(match: re.Match[str]) -> str:
        prefix, qchar, raw_src = match.groups()
        src = raw_src.strip()
        low = src.lower()
        if (
            not src
            or low.startswith(("http://", "https://", "data:", "/", "#"))
        ):
            return match.group(0)
        clean_asset = src.replace("\\", "/").lstrip("./")
        encoded_asset = quote(clean_asset, safe="/-._~")
        return f'{prefix}{qchar}/api/reader/dict/mdd/{encoded_id}/{encoded_asset}{qchar}'

    return _REL_SRC_RE.sub(repl, html_content)


def _lookup_imported_pack(
    pack: dict[str, Any],
    query: str,
    lang_key: str,
    candidate_values: list[str],
    target_filter: list[str],
) -> list[dict[str, Any]]:
    dict_id = str(pack["id"])
    raw_entries = dict_importer.lookup_imported_dict(
        Path(config.DATA_DIR),
        dict_id,
        query,
        candidate_values,
        lang_key,
    )
    if not raw_entries:
        return []

    pack_lang = str(pack.get("source_lang") or lang_key).strip().lower()
    pack_targets = list(pack.get("target_langs") or [])
    has_mdd = bool(pack.get("has_mdd"))
    out: list[dict[str, Any]] = []

    for raw in raw_entries[:_MAX_ENTRIES]:
        headword = str(raw.get("headword") or "")
        raw_reading = str(raw.get("reading") or "")
        pitch = str(raw.get("pitch") or "")
        pos = _clean_pos(raw.get("pos"), headword)
        readings = _normalize_readings_list(
            raw.get("readings"),
            fallback_reading=raw_reading,
            fallback_pitch=pitch,
            lang=pack_lang or lang_key,
        )

        raw_sections = raw.get("sections") or []
        if not raw_sections and raw.get("definition_text"):
            raw_sections = [
                {
                    "label": pack["name"],
                    "pos": pos,
                    "items": [
                        {"gloss": str(raw["definition_text"]), "examples": []}
                    ],
                }
            ]
        sections = _decode_sections(
            raw_sections,
            pos,
            headword=headword,
            lang=pack_lang or lang_key,
            dict_target_langs=pack_targets,
        )
        if target_filter:
            sections = _filter_sections_by_targets(sections, target_filter)
            if not sections and not raw.get("html_content"):
                continue

        html_content = _rewrite_mdd_html_urls(
            str(raw.get("html_content") or ""),
            dict_id,
            has_mdd,
        )
        out.append({
            "dict_id": dict_id,
            "dict_name": pack["name"],
            "origin": "imported",
            "source_lang": pack_lang or lang_key,
            "headword": headword,
            "reading": raw_reading,
            "readings": readings,
            "pitch": pitch,
            "ipa_uk": "",
            "ipa_us": "",
            "ipa_same": False,
            "ipa_generic": "",
            "pos": pos,
            "source_name": str(raw.get("source_name") or pack["name"]),
            "is_phrase": False,
            "sections": sections,
            "html_content": html_content,
        })
    return out


def _pack_matches_source_lang(pack: dict[str, Any], resolved_lang: str) -> bool:
    pack_src = str(pack.get("source_lang") or "").strip().lower()
    if pack_src == resolved_lang:
        return True
    if pack.get("origin") == "imported" and pack_src in ("", "auto", "mul"):
        return True
    return False


def _pack_matches_target_langs(
    pack: dict[str, Any], target_filter: list[str]
) -> bool:
    if not target_filter:
        return True
    pack_targets = pack.get("target_langs") or []
    if not pack_targets:
        return True
    return bool(set(pack_targets) & set(target_filter))


def _collect_ja_candidate_readings(entries: list[dict[str, Any]]) -> list[str]:
    if not entries:
        return []
    primary_hw = str(entries[0].get("headword") or "").strip()
    out: list[str] = []
    seen: set[str] = set()

    def add(val: str) -> None:
        norm = ja_disambig.normalize_to_hiragana(val)
        if norm and norm not in seen:
            seen.add(norm)
            out.append(norm)

    for entry in entries:
        if primary_hw and str(entry.get("headword") or "").strip() != primary_hw:
            continue
        for r_item in entry.get("readings") or []:
            if isinstance(r_item, dict):
                add(str(r_item.get("reading") or ""))
                add(str(r_item.get("kana") or ""))
            elif isinstance(r_item, str):
                add(r_item)
        add(str(entry.get("reading") or ""))
    return out


def lookup(
    word: str,
    lang: str = "auto",
    candidates: list[str] | None = None,
    phrase_window: str = "",
    phrase_offset: int = -1,
    *,
    source_lang: str | None = None,
    target_langs: list[str] | None = None,
    sentence: str = "",
    sentence_offset: int = -1,
    ruby_reading: str = "",
) -> dict[str, Any]:
    """Look up words/phrases across enabled builtin and imported dicts by priority."""
    query = str(word or "").strip()
    raw_lang = (
        source_lang
        if (source_lang is not None and str(source_lang).strip())
        else lang
    )
    lang_key = _normalize_lang_code(raw_lang, allow_auto=True)
    resolved_lang = _detect_lang(query) if lang_key == "auto" else lang_key

    target_filter = _unique_lang_list(target_langs or [])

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

    reg = get_registry()
    lang_packs = [
        p for p in reg["dicts"]
        if _pack_matches_source_lang(p, resolved_lang)
    ]
    installed = any(bool(p.get("installed")) for p in lang_packs)
    active_packs = [
        p for p in lang_packs
        if p.get("installed")
        and p.get("enabled")
        and _pack_matches_target_langs(p, target_filter)
    ]
    active_packs.sort(
        key=lambda p: (
            int(p.get("priority", 10)),
            0 if p.get("origin") == "builtin" else 1,
            str(p.get("id") or ""),
        )
    )

    if not query or not active_packs:
        context_reading = None
        if resolved_lang == "ja" and query and (sentence.strip() or ruby_reading.strip()):
            context_reading = ja_disambig.disambiguate_japanese_reading(
                query,
                sentence=sentence,
                sentence_offset=sentence_offset,
                ruby_reading=ruby_reading,
                candidate_readings=[],
            )
        return {
            "ok": True,
            "query": query,
            "lang": resolved_lang,
            "source_lang": resolved_lang,
            "target_langs": target_filter,
            "installed": installed,
            "enabled_dict_count": len(active_packs),
            "matched_word": "",
            "matched_phrase": "",
            "lemma": "",
            "context_reading": context_reading,
            "entries": [],
            "fallback_entries": [],
        }

    aggregated_entries: list[dict[str, Any]] = []
    aggregated_fallback: list[dict[str, Any]] = []
    matched_word = ""
    matched_phrase = ""
    lemma = ""

    for pack in active_packs:
        if len(aggregated_entries) >= _MAX_TOTAL_ENTRIES:
            break
        if pack.get("origin") == "builtin":
            mw, mp, lm, entries, fb_entries = _lookup_builtin_pack(
                pack,
                query,
                resolved_lang,
                candidate_values,
                phrase_window,
                phrase_offset,
                target_filter,
            )
        else:
            entries = _lookup_imported_pack(
                pack,
                query,
                resolved_lang,
                candidate_values,
                target_filter,
            )
            mw = str(entries[0]["headword"]) if entries else ""
            mp = ""
            lm = mw
            fb_entries = []

        if entries:
            if not matched_word and mw:
                matched_word = mw
            if not matched_phrase and mp:
                matched_phrase = mp
            if not lemma and lm:
                lemma = lm
            remaining = _MAX_TOTAL_ENTRIES - len(aggregated_entries)
            aggregated_entries.extend(entries[:remaining])
        if fb_entries and len(aggregated_fallback) < 3:
            aggregated_fallback.extend(fb_entries[: 3 - len(aggregated_fallback)])

    context_reading: dict[str, Any] | None = None
    if resolved_lang == "ja":
        cand_readings = _collect_ja_candidate_readings(aggregated_entries)
        has_multi_or_context = (
            len(cand_readings) > 1
            or bool(str(sentence or "").strip())
            or bool(str(ruby_reading or "").strip())
        )
        if has_multi_or_context and (aggregated_entries or sentence.strip() or ruby_reading.strip()):
            target_word = (
                str(aggregated_entries[0].get("headword") or "").strip()
                if aggregated_entries
                else ""
            ) or query
            context_reading = ja_disambig.disambiguate_japanese_reading(
                target_word,
                sentence=sentence,
                sentence_offset=sentence_offset,
                ruby_reading=ruby_reading,
                candidate_readings=cand_readings,
            )
            if aggregated_entries:
                aggregated_entries[0]["context_reading"] = context_reading

    return {
        "ok": True,
        "query": query,
        "lang": resolved_lang,
        "source_lang": resolved_lang,
        "target_langs": target_filter,
        "installed": installed,
        "enabled_dict_count": len(active_packs),
        "matched_word": matched_word,
        "matched_phrase": matched_phrase,
        "lemma": lemma,
        "context_reading": context_reading,
        "entries": aggregated_entries,
        "fallback_entries": aggregated_fallback[:3],
    }
